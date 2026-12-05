// archive/source-paradex-history.js: Paradex's own history, fetched later (PR #115).
//
// Paradex's public REST API (no key) gives, by date range: every trade (GET /trades), 1-minute candles of the last,
// mark and underlying (index) price (GET /markets/klines), and funding (GET /funding/data). Its order books, best
// prices, Retail/RPI quotes and VAMP have no history anywhere: only our own recording (source-dts.js) has those.
//
// One day per period, newest first, 2 days per run (PR #126, was 10: a busy day is hundreds of pages, and 10 of them
// can make one run too long for Cloudflare's limits). It goes back to
// ARCHIVE_PARADEX_FROM (default 2023-09-01); days before the market existed come back empty and are marked done.
// The response shapes below follow Paradex's docs (read 4 Dec 2026); not yet checked against live answers.
import { TRADES, CANDLES, FUNDING } from './schemas.js';
import { BASES } from '../paradex-client.js';

const DAY = 86_400_000;
const KLINE_SPLIT = 6 * 3_600_000;
const TRADE_SPLIT = 3_600_000;     // trades asked (and written) one hour at a time (PR #135)   // klines asked 6 h at a time (360 rows), in case Paradex caps a reply
const MAX_PAGES = 400;               // safety: at most 400 pages (400,000 trades an hour, or funding a day)
const cell = (v) => (v == null || v === '' || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));
const sideOf = (s) => (String(s).toUpperCase() === 'BUY' ? 1 : String(s).toUpperCase() === 'SELL' ? -1 : '');

// PR #132: gentler on Paradex. A short pause between pages, and a "too many requests" (429) or server error (5xx)
// is retried after a wait instead of failing the whole day at once. Tests set the waits to 0.
export const HISTORY_TIMING = { pageMs: 100, retryMs: 3000, retries: 3 };
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : null);
export class ParadexRefused extends Error {}   // a 4xx other than 429: Paradex will not give this, retrying won't help

async function getJson(fetchFn, url) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetchFn(url, { headers: { 'User-Agent': 'dts-bot archive (Cloudflare Workers)' } });
    const body = await r.text();
    if (r.ok) return JSON.parse(body);
    const what = `Paradex ${url.split('/v1')[1]?.split('?')[0]} HTTP ${r.status}: ${body.replace(/\s+/g, ' ').slice(0, 160)}`;
    const retryable = r.status === 429 || r.status >= 500;
    if (!retryable) throw new ParadexRefused(what);
    if (attempt >= HISTORY_TIMING.retries) throw new Error(what);
    const after = Number(r.headers?.get?.('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 30_000) : HISTORY_TIMING.retryMs * (attempt + 1));
  }
}
// All pages of a cursor-paged list (results + next).
async function pages(fetchFn, base) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    if (i) await sleep(HISTORY_TIMING.pageMs);
    const j = await getJson(fetchFn, cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base);
    for (const x of j.results || []) out.push(x);
    cursor = j.next || null;
    if (!cursor || !(j.results || []).length) break;
  }
  return out;
}

// One kline as [t, open, high, low, close, volume], whether Paradex sends arrays or objects.
export function klineRow(k) {
  if (Array.isArray(k)) return k.slice(0, 6).map(Number);
  const n = (...names) => { for (const x of names) if (k?.[x] != null) return Number(k[x]); return null; };
  return [n('t', 'time', 'timestamp', 'open_time', 'start_at'), n('o', 'open'), n('h', 'high'), n('l', 'low'), n('c', 'close'), n('v', 'volume')];
}

export const paradexHistorySource = {
  id: 'paradex-history',
  kind: 'history',
  stepHours: 24,
  newestFirst: true,
  perRun: 2,
  enabled: (env) => env.ARCHIVE_PARADEX_HISTORY !== 'off',
  range(env, now) {
    const first = Math.floor(Date.parse(env.ARCHIVE_PARADEX_FROM || '2023-09-01') / DAY) * DAY;
    const last = Math.floor((now - 30 * 60_000) / DAY) * DAY - DAY;   // yesterday, once today is 30 min old
    return { first, last };
  },
  async collect(day, { market, env, fetch: fetchFn }) {
    const base = BASES[env.PARADEX_ENV] || BASES.prod;
    const from = day, to = day + DAY - 1;
    const m = encodeURIComponent(market);
    const out = {};

    // PR #135: the day's trades are fetched one hour at a time and written to the file hour by hour (archive.js
    // stream), so only one hour of trades sits in memory. A whole busy day at once (hundreds of thousands of trades)
    // passed the Worker's 128 MB and Cloudflare stopped the run with no message: the day was never saved.
    // PR #132: if Paradex refuses the trades for good (a 4xx such as "too far back"), the hours already written are
    // kept, the day is still saved with its candles and funding, and the progress file says why trades are missing.
    out['trades-history'] = { venue: 'paradex', dataset: 'trades-history', cols: TRADES, minutes: null,
      async stream(write) {
        let lines = 0;
        for (let a = from; a < day + DAY; a += TRADE_SPLIT) {
          let got;
          try {
            got = await pages(fetchFn, `${base}/trades?market=${m}&start_at=${a}&end_at=${a + TRADE_SPLIT - 1}&page_size=1000`);
          } catch (e) {
            if (!(e instanceof ParadexRefused)) throw e;   // busy or down: the whole day is retried next run
            out.refused = { trades: e.message };
            break;
          }
          const rows = got.filter((x) => Number(x.created_at) >= a && Number(x.created_at) < a + TRADE_SPLIT)
            .sort((x, y) => Number(x.created_at) - Number(y.created_at))
            .map((x) => ['paradex', market, cell(Number(x.created_at)), '', cell(x.price), cell(x.size), sideOf(x.side), x.trade_type === 'RPI' ? 1 : '', cell(x.id)].join(','));
          got = null;
          if (rows.length) await write(`${rows.join('\n')}\n`);
          lines += rows.length;
        }
        return { lines };
      } };

    const candles = [];
    for (const kind of ['last', 'mark', 'underlying']) {
      for (let a = from; a < day + DAY; a += KLINE_SPLIT) {
        const j = await getJson(fetchFn, `${base}/markets/klines?symbol=${m}&resolution=1&start_at=${a}&end_at=${a + KLINE_SPLIT - 1}&price_kind=${kind}`);
        for (const k of j.results || []) {
          const [t, o, h, l, c, v] = klineRow(k);
          if (Number.isFinite(t) && t >= from && t <= to) candles.push(['paradex', market, kind === 'underlying' ? 'index' : kind, t, cell(o), cell(h), cell(l), cell(c), cell(v)]);
        }
      }
    }
    if (candles.length) {
      const seen = new Set();
      const lines = candles.sort((a, b) => (a[2] === b[2] ? a[3] - b[3] : a[2] < b[2] ? -1 : 1)).map((r) => r.join(',')).filter((l) => !seen.has(l) && seen.add(l));
      out['candles-1m'] = { venue: 'paradex', dataset: 'candles-1m', cols: CANDLES, minutes: null, lines };
    }

    const funding = await pages(fetchFn, `${base}/funding/data?market=${m}&start_at=${from}&end_at=${to}&page_size=5000`);
    funding.sort((a, b) => Number(a.created_at) - Number(b.created_at));
    if (funding.length) out.funding = { venue: 'paradex', dataset: 'funding', cols: FUNDING, minutes: null,
      lines: funding.map((x) => ['paradex', market, cell(Number(x.created_at)), cell(x.funding_rate), cell(x.funding_rate_8h), cell(x.funding_premium), cell(x.funding_index)].join(',')) };
    return out;
  },
  quality(out) {
    return { trades: out['trades-history']?.count || 0, candles: out['candles-1m']?.lines.length || 0, funding: out.funding?.lines.length || 0,
      ...(out.refused ? { refused: out.refused } : {}) };
  },
};
