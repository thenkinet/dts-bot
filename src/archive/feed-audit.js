// archive/feed-audit.js: the daily feed audit (PR #194). Our own live recording, as saved in the archive, checked
// against each venue's own record of the same day. Read-only: it reads R2 and public market data, never trades.
//
// Thierry (9 Dec 2026): "Can we compare the two feeds once in a while?" A first check by hand found real holes
// (7 Dec: 69 of 898 Paradex trades and 64% of the Binance perp volume missing in the 15h hour, the engine freeze).
// Design: Claude Doc "Historical data sources and feed checks".
//
// Yesterday (UTC), one part per cron run (so no run does too much work), from 06:10 UTC (07:10 Malta) on:
//   paradex       our live trades vs Paradex's own trade history (already in the archive, source-paradex-history.js),
//                 matched trade by trade (time, price, size, side). Trades we missed are copied, flagged, to a separate
//                 dataset "trades-filled" (never into our own recording).
//   binance-perp  our live aggregate trades: Binance numbers them one by one, so a gap in the numbers is a trade we
//   binance-spot  missed (exact, nothing to download); volume per hour vs Binance's 1-min candles (public REST: perp
//                 through our relay, spot direct). Not Binance's free daily files (research only, licence).
//   hyperliquid   our live trades vs Hyperliquid's 1-min candles (public API: trade count and volume per minute).
// Then one summary: an INFO in the app (WARNING when an hour has a hole), saved next to the parts:
//   v1/venue=dts/market=all/dataset=feed-audit/date=YYYY-MM-DD/feed-audit_YYYY-MM-DD_<part>.json
// It runs in the Worker's cron, never in the engine, so the trading thread is untouched.
import { filePath, gzip, DAY } from './archive.js';
import { TRADES, csvCell } from './schemas.js';
import { relayRest } from '../binance-rest.js';

const HOUR = 3_600_000;
export const AUDIT_FROM_UTC_HOUR = 6;     // 06:10 UTC = 07:10 Malta: yesterday's Paradex history is saved by then
export const GIVE_UP_UTC_HOUR = 12;    // a part that keeps failing is given up (and said so) after 12:00 UTC
export const HOLE_PCT = 99;               // an hour with less than 99% of the venue's volume counts as a hole
export const OVER_PCT = 101;              // ...and more than 101% as "more than the venue" (duplicates?)
export const PARTS = ['paradex', 'binance-perp', 'binance-spot', 'hyperliquid'];

const dayStr = (t) => new Date(t).toISOString().slice(0, 10);
export const auditKey = (day, part) => `v1/venue=dts/market=all/dataset=feed-audit/date=${dayStr(day)}/feed-audit_${dayStr(day)}_${part}.json`;
const pct = (a, b) => (b > 0 ? Math.round((1000 * a) / b) / 10 : a > 0 ? null : 100);
const round = (x, n = 6) => (Number.isFinite(x) ? Number(x.toFixed(n)) : null);

// A gzip CSV file from the bucket as text (null = not there).
async function readGz(bucket, key) {
  const o = await bucket.get(key);
  if (!o) return null;
  const ds = new DecompressionStream('gzip');
  const out = new Response(ds.readable).text();
  const w = ds.writable.getWriter();
  await w.write(new Uint8Array(await o.arrayBuffer()));
  await w.close();
  return out;
}

// Each data line of a CSV text as an array of cells (header read for the column positions). Simple split: our
// archive's trade files hold no quoted cells.
function* rows(text) {
  let i = text.indexOf('\n');
  if (i < 0) return;
  for (;;) {
    const j = text.indexOf('\n', i + 1);
    const line = text.slice(i + 1, j < 0 ? undefined : j);
    if (line) yield line.split(',');
    if (j < 0) return;
    i = j;
  }
}
const colsOf = (text) => text.slice(0, Math.max(0, text.indexOf('\n'))).split(',');

// ---------- Paradex: trade by trade ----------
const tradeKey = (c, ix) => `${Number(c[ix.t])}|${Number(c[ix.price])}|${Number(c[ix.size])}|${Number(c[ix.side])}`;
const ixOf = (cols) => ({ t: cols.indexOf('t'), at: cols.indexOf('at'), price: cols.indexOf('price'), size: cols.indexOf('size'), side: cols.indexOf('side') });

export async function auditParadex({ bucket, day, market }) {
  const histText = await readGz(bucket, filePath({ venue: 'paradex', market, dataset: 'trades-history', hour: day, step: DAY }));
  if (histText == null) return { ready: false, why: 'Paradex history for this day not saved yet' };
  const hcols = colsOf(histText), hix = { ...ixOf(hcols), rpi: hcols.indexOf('rpi'), id: hcols.indexOf('id') };
  const want = new Map();       // trade key -> [count, a history row]
  const refByHour = Array.from({ length: 24 }, () => ({ n: 0, vol: 0 }));
  for (const c of rows(histText)) {
    const k = tradeKey(c, hix), w = want.get(k);
    if (w) w[0]++; else want.set(k, [1, c]);
    const h = new Date(Number(c[hix.t])).getUTCHours();
    refByHour[h].n++; refByHour[h].vol += Number(c[hix.size]) || 0;
  }
  const hours = [], delays = [];
  let extra = 0;
  const liveByHour = Array.from({ length: 24 }, () => ({ n: 0, vol: 0, file: false }));
  for (let h = 0; h < 24; h++) {
    const text = await readGz(bucket, filePath({ venue: 'paradex', market, dataset: 'trades', hour: day + h * HOUR }));
    if (text == null) continue;
    liveByHour[h].file = true;
    const ix = ixOf(colsOf(text));
    for (const c of rows(text)) {
      const k = tradeKey(c, ix), w = want.get(k);
      if (w && w[0] > 0) w[0]--; else extra++;
      liveByHour[h].n++; liveByHour[h].vol += Number(c[ix.size]) || 0;
      const at = Number(c[ix.at]), t = Number(c[ix.t]);
      if (c[ix.at] !== '' && Number.isFinite(at) && Number.isFinite(t)) delays.push(at - t);
    }
  }
  const missing = [];
  for (const [, [n, c]] of want) for (let i = 0; i < n; i++) missing.push(c);
  missing.sort((a, b) => Number(a[hix.t]) - Number(b[hix.t]));
  const missByHour = new Array(24).fill(0);
  for (const c of missing) missByHour[new Date(Number(c[hix.t])).getUTCHours()]++;
  for (let h = 0; h < 24; h++) {
    const r = refByHour[h], l = liveByHour[h];
    hours.push({ h, venue: r.n, ours: l.n, missing: missByHour[h], volumePct: pct(l.vol, r.vol), file: l.file });
  }
  delays.sort((a, b) => a - b);
  const q = (p) => (delays.length ? delays[Math.min(delays.length - 1, Math.floor(p * delays.length))] : null);
  return {
    ready: true, venue: 'paradex', market, unit: 'trades',
    venueCount: refByHour.reduce((s, x) => s + x.n, 0), ourCount: liveByHour.reduce((s, x) => s + x.n, 0),
    missing: missing.length, extra, volumePct: pct(liveByHour.reduce((s, x) => s + x.vol, 0), refByHour.reduce((s, x) => s + x.vol, 0)),
    arrivalMs: { p50: q(0.5), p95: q(0.95) }, hours,
    filled: missing.map((c) => ['paradex', market, c[hix.t], '', c[hix.price], c[hix.size], c[hix.side], c[hix.rpi] ?? '', c[hix.id] ?? '']),
  };
}

// ---------- Binance: aggregate trade numbers + volume vs candles ----------
// One hour of our live file -> { n, vol, ids: sorted Float64Array }. A busy Binance hour is ~300,000 lines, so the
// two cells needed (size, id) are found by scanning for commas instead of splitting every line.
export function binanceHour(text) {
  const cols = colsOf(text), iSize = cols.indexOf('size'), iId = cols.indexOf('id');
  const ids = [];
  let vol = 0, n = 0, pos = text.indexOf('\n') + 1;
  const cellAt = (from, end, k) => {   // the k-th cell of the line [from, end)
    let a = from;
    for (let c = 0; c < k; c++) { a = text.indexOf(',', a) + 1; if (a <= 0 || a > end) return ''; }
    let b = text.indexOf(',', a);
    if (b < 0 || b > end) b = end;
    return text.slice(a, b);
  };
  while (pos > 0 && pos < text.length) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    if (end > pos) {
      n++;
      vol += Number(cellAt(pos, end, iSize)) || 0;
      const idc = cellAt(pos, end, iId);
      if (idc !== '') { const id = Number(idc); if (Number.isFinite(id)) ids.push(id); }
    }
    pos = end + 1;
  }
  return { n, vol, ids: Float64Array.from(ids).sort() };
}

// Missing numbers inside one sorted list, and duplicates.
export function idGaps(ids) {
  let missing = 0, dup = 0;
  for (let i = 1; i < ids.length; i++) { const d = ids[i] - ids[i - 1]; if (d > 1) missing += d - 1; else if (d === 0) dup++; }
  return { missing, dup };
}

// 1-minute candles -> volume per UTC hour of the day (index 0..23). A Binance kline: [openTime, o, h, l, c, volume, ...].
export function klineVolumeByHour(klines, day) {
  const out = new Array(24).fill(0);
  for (const k of klines || []) { const t = Number(k[0]); if (t >= day && t < day + DAY) out[new Date(t).getUTCHours()] += Number(k[5]) || 0; }
  return out;
}

export async function fetchBinanceKlines({ perp, symbol, day, fetchFn, relayFetch, slot }) {
  const all = [];
  for (let a = day; a < day + DAY; ) {
    const q = { symbol, interval: '1m', startTime: String(a), endTime: String(day + DAY - 1), limit: perp ? '1500' : '1000' };
    let got;
    if (perp) {
      if (!relayFetch) throw new Error('no relay for Binance perp REST');
      const r = await relayRest(relayFetch, '/fapi/v1/klines', { ...q, ...(slot && slot !== 'auto' ? { slot } : {}) });
      if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`Binance perp klines HTTP ${r.status}`);
      got = r.json;
    } else {
      const r = await fetchFn(`https://api-gcp.binance.com/api/v3/klines?${new URLSearchParams(q)}`);
      if (!r.ok) throw new Error(`Binance spot klines HTTP ${r.status}`);
      got = await r.json();
    }
    if (!got.length) break;
    all.push(...got);
    a = Number(got[got.length - 1][0]) + 60_000;
  }
  return all;
}

export async function auditBinance({ bucket, day, market, klines }) {
  const refVol = klineVolumeByHour(klines, day);
  const hours = [];
  let prevMax = null, missing = 0, dup = 0, ourCount = 0, ourVol = 0;
  for (let h = 0; h < 24; h++) {
    const text = await readGz(bucket, filePath({ venue: 'binance', market, dataset: 'trades', hour: day + h * HOUR }));
    if (text == null) { hours.push({ h, ours: 0, missing: null, volumePct: pct(0, refVol[h]), file: false }); prevMax = null; continue; }
    const b = binanceHour(text);
    const g = idGaps(b.ids);
    // Numbers missing between the previous hour's last trade and this hour's first count for this hour.
    const between = prevMax != null && b.ids.length ? Math.max(0, b.ids[0] - prevMax - 1) : 0;
    const m = g.missing + between;
    hours.push({ h, ours: b.n, missing: m, duplicates: g.dup, volumePct: pct(b.vol, refVol[h]), file: true });
    missing += m; dup += g.dup; ourCount += b.n; ourVol += b.vol;
    prevMax = b.ids.length ? b.ids[b.ids.length - 1] : prevMax;
  }
  const venueVol = refVol.reduce((s, x) => s + x, 0);
  return { ready: true, venue: 'binance', market, unit: 'aggregate trades', ourCount, missing, duplicates: dup,
    volumePct: pct(ourVol, venueVol), venueVolume: round(venueVol, 3), hours,
    note: 'missing = gaps in Binance\'s aggregate trade numbers (hours with no file are not counted there)' };
}

// ---------- Hyperliquid: trades and volume vs 1-min candles ----------
export async function fetchHlCandles({ coin, day, fetchFn }) {
  const r = await fetchFn('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1m', startTime: day, endTime: day + DAY - 1 } }) });
  if (!r.ok) throw new Error(`Hyperliquid candles HTTP ${r.status}`);
  return r.json();   // [{ t, T, s, i, o, c, h, l, v, n }]
}

export async function auditHyperliquid({ bucket, day, market, candles }) {
  const ref = Array.from({ length: 24 }, () => ({ n: 0, vol: 0 }));
  let minutes = 0;
  for (const k of candles || []) { const t = Number(k.t); if (t >= day && t < day + DAY) { minutes++; const h = new Date(t).getUTCHours(); ref[h].n += Number(k.n) || 0; ref[h].vol += Number(k.v) || 0; } }
  if (minutes < 1380) return { ready: true, venue: 'hyperliquid', market, skipped: `Hyperliquid gave ${minutes} of 1,440 candles (it keeps only the last ~3.5 days)` };
  const hours = [];
  let ourCount = 0, ourVol = 0;
  for (let h = 0; h < 24; h++) {
    const text = await readGz(bucket, filePath({ venue: 'hyperliquid', market, dataset: 'trades', hour: day + h * HOUR }));
    let n = 0, vol = 0;
    if (text != null) { const iSize = colsOf(text).indexOf('size'); for (const c of rows(text)) { n++; vol += Number(c[iSize]) || 0; } }
    hours.push({ h, venue: ref[h].n, ours: n, countPct: pct(n, ref[h].n), volumePct: pct(vol, ref[h].vol), file: text != null });
    ourCount += n; ourVol += vol;
  }
  const venueCount = ref.reduce((s, x) => s + x.n, 0), venueVol = ref.reduce((s, x) => s + x.vol, 0);
  return { ready: true, venue: 'hyperliquid', market, unit: 'trades', venueCount, ourCount, countPct: pct(ourCount, venueCount), volumePct: pct(ourVol, venueVol), hours };
}

// ---------- summary ----------
const NAMES = { paradex: 'Paradex trades', 'binance-perp': 'Binance perp', 'binance-spot': 'Binance spot', hyperliquid: 'Hyperliquid' };
export function holesOf(part) {
  return (part?.hours || []).filter((x) => x.volumePct != null && (x.volumePct < HOLE_PCT || x.volumePct > OVER_PCT));
}

// The phone text and its level ('info', or 'warning' when any hour has a hole).
export function summaryText(day, parts) {
  const lines = [`Feed audit ${dayStr(day)} (UTC): our recording vs the venues' own data`];
  let holes = 0;
  for (const p of PARTS) {
    const r = parts[p];
    if (!r) { lines.push(`${NAMES[p]}: not checked`); continue; }
    if (r.error) { lines.push(`${NAMES[p]}: could not check (${r.error})`); continue; }
    if (r.skipped) { lines.push(`${NAMES[p]}: skipped, ${r.skipped}`); continue; }
    const hs = holesOf(r);
    holes += hs.length;
    let s;
    if (p === 'paradex') s = `${r.ourCount} of ${r.venueCount} trades (${pct(r.venueCount - r.missing, r.venueCount)}%), ${r.missing} missing${r.extra ? `, ${r.extra} extra` : ''}`;
    else if (p === 'hyperliquid') s = `${r.countPct}% of trades, ${r.volumePct}% of volume`;
    else s = `${r.volumePct}% of volume, ${r.missing} missing trade numbers`;
    lines.push(`${NAMES[p]}: ${s}`);
    if (hs.length) lines.push(`  holes: ${hs.slice(0, 6).map((x) => `${String(x.h).padStart(2, '0')}h ${x.file ? `${x.volumePct}%` : 'not saved'}`).join(', ')}${hs.length > 6 ? ` +${hs.length - 6} more` : ''}`);
  }
  lines.push(holes ? `${holes} hour(s) with a hole (under ${HOLE_PCT}% or over ${OVER_PCT}% of the venue's volume).` : 'No holes.');
  return { level: holes ? 'warning' : 'info', text: lines.join('\n'), holes };
}

// ---------- the cron step ----------
// One step: the next part of yesterday's audit not saved yet, or (all parts saved) the summary and its alert.
// Returns what it did. deps: bucket (ARCHIVE), env, fetchFn, relayFetch, alert(level, text), now.
export async function feedAuditStep({ bucket, env = {}, fetchFn = (u, i) => fetch(u, i), relayFetch = null, alert = async () => {}, now = Date.now() }) {
  if (env.FEED_AUDIT === 'off') return { did: 'off' };
  if (new Date(now).getUTCHours() < AUDIT_FROM_UTC_HOUR) return { did: 'wait' };
  const day = Math.floor(now / DAY) * DAY - DAY;
  if (await bucket.get(auditKey(day, 'summary'))) return { did: 'done', day: dayStr(day) };
  const paradexMarket = env.MARKET || 'BTC-USD-PERP';
  const binSym = env.BINANCE_SYMBOL || `${paradexMarket.split('-')[0]}USDT`;
  const coin = env.HL_COIN || paradexMarket.split('-')[0];
  const parts = {};
  for (const p of PARTS) {
    const o = await bucket.get(auditKey(day, p));
    if (o) { parts[p] = await o.json(); continue; }
    let r;
    try {
      if (p === 'paradex') r = await auditParadex({ bucket, day, market: paradexMarket });
      else if (p === 'binance-perp' || p === 'binance-spot') {
        const perp = p === 'binance-perp';
        if ((env.H1_BINANCE_TRADES || 'on') !== 'on') r = { ready: true, skipped: 'Binance trades are not recorded (H1_BINANCE_TRADES off)' };
        else {
          const klines = await fetchBinanceKlines({ perp, symbol: binSym, day, fetchFn, relayFetch, slot: env.PERP_RELAY_SLOT });
          r = await auditBinance({ bucket, day, market: perp ? `${binSym}-PERP` : binSym, klines });
        }
      } else if (p === 'hyperliquid') {
        if ((env.H1_HYPERLIQUID || 'on') !== 'on') r = { ready: true, skipped: 'Hyperliquid is not recorded (H1_HYPERLIQUID off)' };
        else r = await auditHyperliquid({ bucket, day, market: `${coin}-PERP`, candles: await fetchHlCandles({ coin, day, fetchFn }) });
      }
    } catch (e) {
      // A venue or the relay not answering: tried again next run; after 12:00 UTC the part is saved as "could not check".
      if (new Date(now).getUTCHours() < GIVE_UP_UTC_HOUR) return { did: 'retry', part: p, error: String(e?.message || e).slice(0, 200), day: dayStr(day) };
      r = { ready: true, error: String(e?.message || e).slice(0, 200) };
    }
    if (!r.ready) return { did: 'wait', part: p, why: r.why, day: dayStr(day) };
    // Paradex trades we missed: copied, flagged, to their own dataset (never into our recording).
    if (p === 'paradex' && r.filled?.length) {
      const body = await gzip(`${TRADES.join(',')}\n${r.filled.map((c) => c.map(csvCell).join(',')).join('\n')}\n`);
      await bucket.put(filePath({ venue: 'paradex', market: paradexMarket, dataset: 'trades-filled', hour: day, step: DAY }), body,
        { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { lines: String(r.filled.length), from: 'paradex-history', note: 'trades our live feed missed' } });
    }
    if (r.filled) r = { ...r, filled: r.filled.length };
    const rec = { part: p, day: dayStr(day), at: now, ...r };
    await bucket.put(auditKey(day, p), JSON.stringify(rec), { httpMetadata: { contentType: 'application/json' } });
    return { did: 'part', part: p, day: dayStr(day) };   // one part per run
  }
  const s = summaryText(day, parts);
  await bucket.put(auditKey(day, 'summary'), JSON.stringify({ day: dayStr(day), at: now, level: s.level, holes: s.holes, text: s.text }), { httpMetadata: { contentType: 'application/json' } });
  await bucket.put('lookups/feedaudit/latest.txt', s.text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
  await alert(s.level, s.text);
  return { did: 'summary', day: dayStr(day), level: s.level, holes: s.holes };
}
