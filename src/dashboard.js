// dashboard.js: the trade dashboard, a Telegram Mini App (roadmap step 5, first version). READ-ONLY.
//
//   - Telegram sign-in: the page sends Telegram's signed launch data (initData); checkInitData() verifies its
//     signature with the bot token and lets in only the owner's Telegram ids (TELEGRAM_USER_IDS, a secret).
//     Nothing for the user to type or keep: no token, no password.
//   - What it records, from this PR on: once a second the paper quotes (nearest paper bid and ask, position,
//     paper PnL) and every paper fill (h1q:, per minute), plus one summary row per minute (h1m:) so 7 days
//     can be drawn without reading 7 days of 100 ms rows. Older minutes get their summary built in the
//     background (backfillSummaries, a few minutes of history per engine minute).
//   - readChart(): the prices, paper quotes and fills between two times, thinned to at most ~4,000 points.
//
// Nothing here can place, change or cancel an order: it reads saved rows and the engine's paper book.
import { SNAPSHOT_COLS } from './feed.js';
import { FEEDS } from './health.js';

export const H1_QUOTE_PREFIX = 'h1q:';   // paper quotes, one row a second, and paper fills, saved per minute
export const H1_MIN_PREFIX = 'h1m:';     // one summary row per minute (long ranges)
export const QUOTE_COLS = ['t', 'qBid', 'qAsk', 'position', 'pnl'];
export const FILL_COLS = ['t', 'side', 'price', 'size', 'exit'];   // side +1 = paper buy, -1 = paper sell; exit 1 = a hanging (exit) order
export const MIN_COLS = ['t', 'bid', 'ask', 'fair', 'perp', 'fairHi', 'fairLo', 'qBid', 'qAsk', 'position', 'pnl'];
export const FINE_MAX_MS = 2 * 3_600_000;     // up to 2 h: read the 100 ms rows; beyond: the minute summaries
export const MAX_SPAN_MS = 8 * 24 * 3_600_000;
export const TARGET_POINTS = 4000;
const BACKFILL_CURSOR = 'dash:backfill';
const key = (prefix, t) => `${prefix}${String(t).padStart(15, '0')}`;
const minuteOf = (k, prefix) => Number(k.slice(prefix.length));

// ---------- Telegram sign-in ----------
// initData: the query string Telegram hands the Mini App. Valid when its hash is HMAC-SHA256 of the sorted
// fields with key HMAC-SHA256("WebAppData", bot token) (Telegram's documented check), it is less than maxAgeS
// old, and its user is one of allowedIds. Returns { ok, userId } or { ok: false, why }.
export async function checkInitData(initData, { botToken, allowedIds = [], now = Date.now(), maxAgeS = 24 * 3600 } = {}) {
  if (!botToken) return { ok: false, why: 'bot token not set' };
  if (!initData || typeof initData !== 'string' || initData.length > 4096) return { ok: false, why: 'open the dashboard from the bot in Telegram' };
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, why: 'no Telegram signature' };
  p.delete('hash');
  const fields = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dcs = (list) => list.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = await hmac(new TextEncoder().encode('WebAppData'), botToken);
  // Telegram's newer "signature" field: included in the check by current clients; also tried without it.
  const candidates = [dcs(fields)];
  if (p.has('signature')) candidates.push(dcs(fields.filter(([k]) => k !== 'signature')));
  let good = false;
  for (const c of candidates) if (sameHex(hex(await hmac(secret, c)), hash)) good = true;
  if (!good) return { ok: false, why: 'bad Telegram signature' };
  const authDate = Number(p.get('auth_date'));
  if (!(authDate > 0) || now / 1000 - authDate > maxAgeS || authDate - now / 1000 > 300) return { ok: false, why: 'sign-in expired: close and reopen the dashboard' };
  let user = null;
  try { user = JSON.parse(p.get('user') || 'null'); } catch { /* malformed */ }
  const id = user?.id != null ? String(user.id) : null;
  if (!id || !allowedIds.map(String).includes(id)) return { ok: false, why: 'this Telegram account is not allowed' };
  return { ok: true, userId: id };
}

async function hmac(keyBytes, text) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text)));
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
function sameHex(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------- What the engine records for the dashboard ----------
// One quote row (QUOTE_COLS) from the shadow Maker: nearest paper bid and ask, position, paper PnL.
export function quoteRow(maker, t) {
  let qBid = null, qAsk = null;
  for (const o of maker.oms.resting()) {
    if (o.side === 'BUY' && (qBid == null || o.price > qBid)) qBid = o.price;
    if (o.side === 'SELL' && (qAsk == null || o.price < qAsk)) qAsk = o.price;
  }
  const s = maker.stats, px = s.lastPx;
  const pnl = px ? maker.oms.pnl(px) - (s.pnlStart || 0) : 0;
  return [t, qBid, qAsk, maker.oms.position, Math.round(pnl * 10_000) / 10_000];
}

export const fillRow = (f) => [f.at, f.side === 'BUY' ? 1 : -1, f.price, f.size, f.role === 'hang' ? 1 : 0];

// The minute's summary row (MIN_COLS) and its fills, from its 100 ms rows and its quote rows.
// snap: { cols, rows } (h1s:), quotes: { cols, rows, fills } (h1q:) or null.
export function minuteSummary(m, snap, quotes) {
  const col = (o, c) => (o?.cols || []).indexOf(c);
  const last = (o, c) => {
    const i = col(o, c);
    if (i < 0) return null;
    for (let j = (o.rows || []).length - 1; j >= 0; j--) if (o.rows[j][i] != null) return o.rows[j][i];
    return null;
  };
  let hi = null, lo = null;
  const fi = col(snap, 'fair');
  if (fi >= 0) for (const r of snap.rows || []) { const v = r[fi]; if (v == null) continue; if (hi == null || v > hi) hi = v; if (lo == null || v < lo) lo = v; }
  const perp = last(snap, 'perpUsd') ?? null;
  return {
    row: [m, last(snap, 'bid'), last(snap, 'ask'), last(snap, 'fair'), perp, hi, lo,
      last(quotes, 'qBid'), last(quotes, 'qAsk'), last(quotes, 'position'), last(quotes, 'pnl')],
    fills: quotes?.fills || [],
  };
}

// What the Observer saves for the dashboard at the end of a minute (added to the minute's other keys).
export function dashboardEntries(m, rows, qrows, fills, snapshotMs) {
  const out = {};
  const quotes = qrows.length || fills.length ? { cols: QUOTE_COLS, rows: qrows, fills } : null;
  if (quotes) out[key(H1_QUOTE_PREFIX, m)] = quotes;
  if (rows.length || quotes) out[key(H1_MIN_PREFIX, m)] = minuteSummary(m, { cols: SNAPSHOT_COLS, everyMs: snapshotMs, rows }, quotes);
  return out;
}

// Minutes saved before this PR have 100 ms rows but no summary: build up to `batch` of them per call,
// oldest first, from a cursor. Called from the engine's minute alarm. Reads at most `batch` minutes.
export async function backfillSummaries(st, { snapPrefix, now = Date.now(), keepMs, batch = 20 }) {
  const from = Math.max(Number(await st.get(BACKFILL_CURSOR)) || 0, now - keepMs);
  const end = now - 2 * 60_000;   // the last minutes are saved with their summary by the Observer
  if (from >= end) return 0;
  const snaps = await st.list({ prefix: snapPrefix, start: key(snapPrefix, from), end: key(snapPrefix, end), limit: batch });
  if (!snaps.size) { await st.put(BACKFILL_CURSOR, end); return 0; }
  const mins = [...snaps.keys()].map((k) => minuteOf(k, snapPrefix));
  const lo = mins[0], hi = mins[mins.length - 1] + 1;
  const have = await st.list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, lo), end: key(H1_MIN_PREFIX, hi) });
  const quotes = await st.list({ prefix: H1_QUOTE_PREFIX, start: key(H1_QUOTE_PREFIX, lo), end: key(H1_QUOTE_PREFIX, hi) });
  const out = {};
  for (const [k, snap] of snaps) {
    const m = minuteOf(k, snapPrefix);
    if (!have.has(key(H1_MIN_PREFIX, m))) out[key(H1_MIN_PREFIX, m)] = minuteSummary(m, snap, quotes.get(key(H1_QUOTE_PREFIX, m)) || null);
  }
  out[BACKFILL_CURSOR] = hi;
  await st.put(out);
  return Object.keys(out).length - 1;
}

// ---------- What the page reads ----------
// The step between points: at least 1 s on fine data (2 h or less), 1 min on minute summaries.
export function chartStep(spanMs, askedStepMs = 0) {
  const fine = spanMs <= FINE_MAX_MS, unit = fine ? 1000 : 60_000;
  const need = Math.ceil(spanMs / TARGET_POINTS / unit) * unit;
  return { fine, stepMs: Math.max(unit, need, Math.ceil((Number(askedStepMs) || 0) / unit) * unit) };
}

// Prices, paper quotes and paper fills from `from` to `to` (ms), thinned to one point per step (the last value
// in each step). list(opts): the engine storage's list. live: the Observer's unsaved minute, or null:
// { minute, cols, rows, qrows, fills }. Returns columns (arrays of equal length, null = no data) and fills.
export async function readChart({ list, snapPrefix, from, to, stepMs: asked = 0, live = null }) {
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  const { fine, stepMs } = chartStep(to - from, asked);
  const buckets = new Map();   // bucket time -> [bid, ask, fair, perp, qBid, qAsk]
  const put = (t, i, v) => {
    if (v == null || t < from || t > to) return;
    const b = t - (t % stepMs);
    let r = buckets.get(b);
    if (!r) buckets.set(b, (r = [null, null, null, null, null, null]));
    r[i] = v;
  };
  const fills = [];
  const addFills = (fs) => { for (const f of fs || []) if (f[0] >= from && f[0] <= to) fills.push(f); };
  const m0 = from - (from % 60_000);
  if (fine) {
    const snaps = await list({ prefix: snapPrefix, start: key(snapPrefix, m0), end: key(snapPrefix, to + 1) });
    const quotes = await list({ prefix: H1_QUOTE_PREFIX, start: key(H1_QUOTE_PREFIX, m0), end: key(H1_QUOTE_PREFIX, to + 1) });
    const snapIn = (cols, rows) => {
      const ix = ['bid', 'ask', 'fair', 'perpUsd'].map((c) => (cols || []).indexOf(c));
      for (const r of rows || []) ix.forEach((i, j) => { if (i >= 0) put(r[0], j, r[i]); });
    };
    const quoteIn = (q) => { for (const r of q?.rows || []) { put(r[0], 4, r[1]); put(r[0], 5, r[2]); } addFills(q?.fills); };
    for (const s of snaps.values()) snapIn(s.cols, s.rows);
    for (const q of quotes.values()) quoteIn(q);
    if (live && live.minute != null && live.minute + 60_000 > from) {
      snapIn(live.cols, live.rows);
      quoteIn({ rows: live.qrows, fills: live.fills });
    }
  } else {
    const mins = await list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, m0), end: key(H1_MIN_PREFIX, to + 1) });
    for (const v of mins.values()) {
      const r = v.row;
      [1, 2, 3, 4, 7, 8].forEach((i, j) => put(r[0], j, r[i]));
      addFills(v.fills);
    }
  }
  const ts = [...buckets.keys()].sort((a, b) => a - b);
  const out = { from, to, stepMs, fine, t: ts, bid: [], ask: [], fair: [], perp: [], qBid: [], qAsk: [] };
  const names = ['bid', 'ask', 'fair', 'perp', 'qBid', 'qAsk'];
  for (const t of ts) { const r = buckets.get(t); names.forEach((n, j) => out[n].push(r[j])); }
  fills.sort((a, b) => a[0] - b[0]);
  out.fills = fills.slice(-1000);
  out.fillCols = FILL_COLS;
  return out;
}

// ---------- Bars (PR #65): TradingView-style timeframes ----------
// Candles of the fair price (VAMP) per bar, with the Binance perp, Paradex best bid/ask and the paper quotes at
// each bar's close, and the paper fills. Built from the one-row-per-minute summaries (h1m:) plus the minute not
// saved yet. Bars start on the hour/day in UTC+1 (tzMs), like TradingView set to UTC+1.
// A minute's open is the previous minute's close (the summaries keep high, low and close).
export const TIMEFRAMES = { '1m': 60_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1D': 86_400_000 };
export const TF_WINDOW = { '1m': 12 * 3_600_000, '15m': 7 * 86_400_000, '1h': 7 * 86_400_000, '4h': 7 * 86_400_000, '1D': 8 * 86_400_000 };
export const TZ_MS = 3_600_000;   // UTC+1 (Thierry, Malta)
export const barStart = (t, bar, tzMs = TZ_MS) => Math.floor((t + tzMs) / bar) * bar - tzMs;

export async function readBars({ list, tf, to, from = null, tzMs = TZ_MS, live = null }) {
  const bar = TIMEFRAMES[tf];
  if (!bar) throw new Error(`timeframe must be one of ${Object.keys(TIMEFRAMES).join(', ')}`);
  to = Math.floor(Number(to));
  from = from != null && Number(from) > 0 ? Math.floor(Number(from)) : to - TF_WINDOW[tf];
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  from = barStart(from, bar, tzMs);
  // One minute earlier, for the first open.
  const got = await list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, from - 60_000), end: key(H1_MIN_PREFIX, to + 1) });
  const mins = [...got.values()];
  if (live && live.minute != null && live.minute >= from - 60_000 && !got.has(key(H1_MIN_PREFIX, live.minute))) {
    mins.push(minuteSummary(live.minute, { cols: live.cols, rows: live.rows }, live.qrows?.length || live.fills?.length ? { cols: QUOTE_COLS, rows: live.qrows || [], fills: live.fills || [] } : null));
  }
  mins.sort((a, b) => a.row[0] - b.row[0]);
  const bars = new Map(), fills = [];
  let prev = null;
  for (const m of mins) {
    const r = m.row, t = r[0], close = r[3];
    if (t >= from) {
      const b = barStart(t, bar, tzMs);
      let x = bars.get(b);
      if (!x) bars.set(b, (x = { o: null, h: null, l: null, c: null, bid: null, ask: null, perp: null, qBid: null, qAsk: null }));
      if (close != null) {
        if (x.o == null) x.o = prev ?? close;
        const hi = Math.max(r[5] ?? close, close, x.o), lo = Math.min(r[6] ?? close, close, x.o);
        x.h = x.h == null ? hi : Math.max(x.h, hi);
        x.l = x.l == null ? lo : Math.min(x.l, lo);
        x.c = close;
      }
      [['bid', 1], ['ask', 2], ['perp', 4], ['qBid', 7], ['qAsk', 8]].forEach(([k, i]) => { if (r[i] != null) x[k] = r[i]; });
      for (const f of m.fills || []) if (f[0] >= from && f[0] <= to) fills.push(f);
    }
    if (close != null) prev = close;
  }
  const ts = [...bars.keys()].sort((a, b) => a - b);
  const out = { tf, bar, tzMs, from, to, t: ts };
  for (const k of ['o', 'h', 'l', 'c', 'bid', 'ask', 'perp', 'qBid', 'qAsk']) out[k] = ts.map((t) => bars.get(t)[k]);
  fills.sort((a, b) => a[0] - b[0]);
  out.fills = fills.slice(-1000);
  out.fillCols = FILL_COLS;
  return out;
}

// The side panel: the paper book, the gate and each feed's health, now. Read-only.
export function livePanel(obs, maker, now = Date.now()) {
  const out = { at: now };
  if (obs) {
    const st = obs.status();
    out.feeds = Object.fromEntries(Object.entries(st.health?.feeds || {}).map(([k, f]) => [k, { fresh: Boolean(f.fresh), sinceMs: f.sinceMs ?? null, label: FEEDS[k]?.label || k }]));
    out.gate = st.health?.gate ? { ok: st.health.gate.ok, reasons: st.health.gate.reasons, reference: st.health.gate.reference?.src || null } : null;
    out.paradexState = st.paradexState?.status || null;
    out.bbo = st.bbo ? { bid: st.bbo.bid, ask: st.bbo.ask } : null;
    out.fair = st.fair?.fair ?? null;
    out.perp = st.binancePerpUsd ?? null;
    out.feedUpMs = st.upMs;
  }
  if (maker) {
    const s = maker.status(now), L = s.last;
    out.paper = {
      upMs: s.upMs, position: s.position, pnl: s.pnl, fees: s.fees, fills: s.counts.fills, volume: s.counts.volume,
      quoting: Boolean(L?.quoting), reasons: L?.quoting ? [] : L?.reasons || [], centre: L?.centre?.price ?? null,
      halfBps: L?.width?.halfBps ?? null, params: L?.params ? { src: L.params.src, qstar: L.params.qstar, omega: L.params.omega, kappa: L.params.kappa } : null,
      resting: s.resting.map((o) => ({ side: o.side, price: o.price, size: o.remaining, exit: o.role === 'hang' })),
    };
  }
  return out;
}
