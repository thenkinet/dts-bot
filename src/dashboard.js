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
export const QUOTE_COLS = ['t', 'qBid', 'qAsk', 'position', 'pnl', 'run', 'exit', 'centre', 'entry'];   // run: when the paper book started (a deploy restarts it)
// PR #77 (monitor): exit = the price of the resting exit (size-weighted if several), centre = our centre price,
// entry = the open position's average entry. Rows saved before PR #77 have only the first six.
// side +1 = paper buy, -1 = paper sell; exit 1 = a hanging (exit) order; centre = our fair price at the fill (PR #66),
// fee in USD (PR #66). Fills saved before PR #66 have only the first five.
export const FILL_COLS = ['t', 'side', 'price', 'size', 'exit', 'centre', 'fee'];
// PR #66 (tuning views). One row per paper order once it has left the book: sent, ended, side, price, size,
// filled, exit, how it ended (ORDER_HOW). Orders still resting are sent live with end = null and how = -1.
export const ORDER_COLS = ['placed', 'end', 'side', 'price', 'size', 'filled', 'exit', 'how'];
export const ORDER_HOW = { '-1': 'resting', 0: 'cancelled', 1: 'filled', 2: 'fast cancel', 3: 'pulled (gate closed)' };
// Fill quality: how far our centre price moved 1 s and 10 s after each fill, in bp, + = in our favour.
export const MARK_COLS = ['t', 'side', 'price', 'size', 'm1', 'm10'];
// The minute's activity: 100 ms ticks, ticks quoting, fast cancels, orders placed, cancelled, fills, and the
// sum and count of the nearest half-width (bp) while quoting.
export const ACT_COLS = ['ticks', 'quoting', 'fastCancels', 'placed', 'cancelled', 'fills', 'halfSum', 'halfN'];
export const ORDERS_MAX_SPAN_MS = 2 * 3_600_000;   // the order view reads at most 2 h at a time (about 120 one-minute bars)
export const MIN_COLS = ['t', 'bid', 'ask', 'fair', 'perp', 'fairHi', 'fairLo', 'qBid', 'qAsk', 'position', 'pnl', 'exit', 'centre', 'entry'];   // the last three from PR #77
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
  // PR #77: the exit's price, our centre and the average entry, for the monitor view
  let xs = 0, xv = 0;
  for (const o of maker.oms.resting()) if (o.role === 'hang') { xs += o.remaining; xv += o.remaining * o.price; }
  const exit = xs > 0 ? Math.round((xv / xs) * 100) / 100 : null;
  const c = maker.last?.quoting ? maker.last.centre?.price ?? null : null;
  const e = maker.entry && maker.entry.qty ? maker.entry.px : null;
  return [t, qBid, qAsk, maker.oms.position, Math.round(pnl * 10_000) / 10_000, maker.startedAt ?? null, exit,
    c == null ? null : Math.round(c * 100) / 100, e == null ? null : Math.round(e * 100) / 100];
}

const r6 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e6) / 1e6);
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
export const fillRow = (f, centre = null) => [f.at, f.side === 'BUY' ? 1 : -1, f.price, f.size, f.role === 'hang' ? 1 : 0, centre ?? null, r6(f.fee ?? 0)];
export const orderRow = (o, end, how) => [o.sentAt, end, o.side === 'BUY' ? 1 : -1, o.price, o.size, Math.round((o.size - o.remaining) * 1e8) / 1e8, o.role === 'hang' ? 1 : 0, how];
// f: { at, side, price, size }; c1, c10: the centre price 1 s and 10 s later (null when unknown).
export function markRow(f, c1, c10) {
  const sg = f.side === 'BUY' ? 1 : -1, bp = (c) => (c > 0 && f.price > 0 ? r2((sg * (c - f.price) / f.price) * 10_000) : null);
  return [f.at, sg, f.price, f.size, bp(c1), bp(c10)];
}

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
  // The value in the minute's last row, even when null (no exit resting = no exit line).
  const lastRow = (o, c) => { const i = col(o, c), rs = o?.rows || []; return i < 0 || !rs.length ? null : rs[rs.length - 1][i] ?? null; };
  let hi = null, lo = null;
  const fi = col(snap, 'fair');
  if (fi >= 0) for (const r of snap.rows || []) { const v = r[fi]; if (v == null) continue; if (hi == null || v > hi) hi = v; if (lo == null || v < lo) lo = v; }
  const perp = last(snap, 'perpUsd') ?? null;
  const out = {
    row: [m, last(snap, 'bid'), last(snap, 'ask'), last(snap, 'fair'), perp, hi, lo,
      last(quotes, 'qBid'), last(quotes, 'qAsk'), last(quotes, 'position'), last(quotes, 'pnl'),
      lastRow(quotes, 'exit'), last(quotes, 'centre'), lastRow(quotes, 'entry')],
    fills: quotes?.fills || [],
  };
  // PR #66: what the tuning screen needs, per minute.
  const run = last(quotes, 'run');
  if (run != null) out.run = run;
  const pi = col(quotes, 'position');
  if (pi >= 0 && quotes.rows?.length) {
    let a = null, b = null;
    for (const r of quotes.rows) { const v = r[pi]; if (v == null) continue; if (a == null || v < a) a = v; if (b == null || v > b) b = v; }
    if (a != null) out.pos = [a, b];
  }
  if (quotes?.act) out.act = quotes.act;
  if (quotes?.marks?.length) out.marks = quotes.marks;
  return out;
}

// What the Observer saves for the dashboard at the end of a minute (added to the minute's other keys).
// extra (PR #66): { orders, marks, act } for the tuning views.
export function dashboardEntries(m, rows, qrows, fills, snapshotMs, { orders = [], marks = [], act = null } = {}) {
  const out = {};
  const busy = act && act.some((v) => v);
  const quotes = qrows.length || fills.length || orders.length || marks.length || busy ? { cols: QUOTE_COLS, rows: qrows, fills } : null;
  if (quotes && orders.length) quotes.orders = orders;
  if (quotes && marks.length) quotes.marks = marks;
  if (quotes && act) quotes.act = act;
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

// ---------- Tuning views (PR #66) ----------
// Every paper order on the chart: the orders alive at any time between from and to (at most 2 h), with
// the paper fills. Saved orders come from h1q:, the minute not saved yet from live, the ones still
// resting from resting (the paper book now). Returns { from, to, cols, orders, fills, fillCols, truncated }.
export async function readOrders({ list, from, to, live = null, resting = [], now = Date.now(), maxRows = 30_000 }) {
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > ORDERS_MAX_SPAN_MS) from = to - ORDERS_MAX_SPAN_MS;
  const orders = [], fills = [];
  const take = (os, fs) => {
    for (const o of os || []) if (o[1] != null && o[1] >= from && o[0] <= to) orders.push(o);
    for (const f of fs || []) if (f[0] >= from && f[0] <= to) fills.push(f);
  };
  // An order ends in the minute it is saved with; one placed before `from` can end after it, so read from `from`.
  const m0 = from - (from % 60_000);
  const got = await list({ prefix: H1_QUOTE_PREFIX, start: key(H1_QUOTE_PREFIX, m0), end: key(H1_QUOTE_PREFIX, to + 60_000) });
  for (const q of got.values()) take(q.orders, q.fills);
  if (live && live.minute != null) take(live.orders, live.fills);
  for (const o of resting || []) if (o.sentAt <= to) orders.push([o.sentAt, null, o.side === 'BUY' ? 1 : -1, o.price, o.size, Math.round((o.size - o.remaining) * 1e8) / 1e8, o.role === 'hang' ? 1 : 0, -1]);
  orders.sort((a, b) => a[0] - b[0]);
  fills.sort((a, b) => a[0] - b[0]);
  const truncated = orders.length > maxRows;
  return { from, to, now, cols: ORDER_COLS, how: ORDER_HOW, orders: truncated ? orders.slice(-maxRows) : orders, fills: fills.slice(-2000), fillCols: FILL_COLS, truncated };
}

// ---------- Monitor (PR #77, Thierry): price, exit price and position on the same time axis ----------
// One point per step (the last value in it): bid, ask = Paradex's Pro (API) best bid and ask (Thierry: the DEX
// price; with a ~15 bp spread, the two lines show whether the exit is in reach), centre = our centre price,
// exit = the resting exit's price (null = none), entry = average entry (null = flat), position in BTC; the fills.
// Up to 2 h from the per-second rows, beyond from the minute summaries. Rows before PR #77 have no exit.
export async function readMonitor({ list, snapPrefix, from, to, live = null }) {
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  const { fine, stepMs } = chartStep(to - from);
  const B = new Map();   // bucket -> [centre, bid, ask, exit, entry, position, hasQuote]
  const at = (t) => { if (t < from || t > to) return null; const b = t - (t % stepMs); let r = B.get(b); if (!r) B.set(b, (r = [null, null, null, null, null, null, false])); return r; };
  const fills = [];
  const addFills = (fs) => { for (const f of fs || []) if (f[0] >= from && f[0] <= to) fills.push(f); };
  const m0 = from - (from % 60_000);
  const quoteIn = (cols, rows) => {
    const ix = ['centre', 'exit', 'entry', 'position'].map((c) => (cols || QUOTE_COLS).indexOf(c));
    for (const r of rows || []) {
      const x = at(r[0]); if (!x) continue;
      if (ix[0] >= 0 && r[ix[0]] != null) x[0] = r[ix[0]];
      x[3] = ix[1] >= 0 ? r[ix[1]] ?? null : null; x[4] = ix[2] >= 0 ? r[ix[2]] ?? null : null;
      if (ix[3] >= 0 && r[ix[3]] != null) x[5] = r[ix[3]];
      x[6] = true;
    }
  };
  if (fine) {
    const snaps = await list({ prefix: snapPrefix, start: key(snapPrefix, m0), end: key(snapPrefix, to + 1) });
    const quotes = await list({ prefix: H1_QUOTE_PREFIX, start: key(H1_QUOTE_PREFIX, m0), end: key(H1_QUOTE_PREFIX, to + 1) });
    const snapIn = (cols, rows) => {
      const b = (cols || []).indexOf('bid'), a = (cols || []).indexOf('ask');
      for (const r of rows || []) { const x = at(r[0]); if (!x) continue; if (b >= 0 && r[b] != null) x[1] = r[b]; if (a >= 0 && r[a] != null) x[2] = r[a]; }
    };
    for (const v of snaps.values()) snapIn(v.cols, v.rows);
    for (const q of quotes.values()) { quoteIn(q.cols, q.rows); addFills(q.fills); }
    if (live && live.minute != null && live.minute + 60_000 > from) { snapIn(live.cols, live.rows); quoteIn(QUOTE_COLS, live.qrows); addFills(live.fills); }
  } else {
    const mins = await list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, m0), end: key(H1_MIN_PREFIX, to + 1) });
    const rows = [...mins.values()];
    if (live && live.minute != null && !mins.has(key(H1_MIN_PREFIX, live.minute))) rows.push(minuteSummary(live.minute, { cols: live.cols, rows: live.rows }, live.qrows?.length ? { cols: QUOTE_COLS, rows: live.qrows, fills: live.fills || [] } : null));
    for (const v of rows) {
      const r = v.row, x = at(r[0]); if (!x) continue;
      if (r[12] != null) x[0] = r[12];
      if (r[1] != null) x[1] = r[1];
      if (r[2] != null) x[2] = r[2];
      if (r[9] != null) { x[5] = r[9]; x[6] = true; x[3] = r[11] ?? null; x[4] = r[13] ?? null; }
      addFills(v.fills);
    }
  }
  const ts = [...B.keys()].sort((a, b) => a - b);
  const out = { from, to, stepMs, fine, t: ts, bid: [], ask: [], centre: [], exit: [], entry: [], position: [] };
  for (const t of ts) {
    const r = B.get(t);
    out.bid.push(r[1]); out.ask.push(r[2]); out.centre.push(r[0]);
    out.exit.push(r[6] ? r[3] : null); out.entry.push(r[6] ? r[4] : null); out.position.push(r[5]);
  }
  fills.sort((a, b) => a[0] - b[0]);
  out.fills = fills.slice(-2000);
  out.fillCols = FILL_COLS;
  return out;
}

// The tuning screen, from the one-row-per-minute summaries (h1m:) plus the minute not saved yet:
//   - PnL per minute split in three: spread captured (each fill's distance to our centre price x size),
//     fees, and inventory (the rest: what holding the position won or lost). Total = spread + inventory - fees.
//     Counted from `from` (0 at the start of the window), across engine restarts. Only minutes recorded from
//     PR #66 on carry what the split needs (earlier minutes are left out of it).
//   - position (low and high in each minute) against the limit;
//   - fill quality: each fill's centre move 1 s and 10 s later (bp, + = in our favour);
//   - activity per hour (UTC+1): fills, fast cancels, % of the time quoting, quoted spread (2 x the nearest half-width).
export async function readPerf({ list, from, to, live = null, tzMs = TZ_MS, cfg = null }) {
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  const got = await list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, from - (from % 60_000)), end: key(H1_MIN_PREFIX, to + 1) });
  const mins = [...got.values()];
  if (live && live.minute != null && live.minute >= from - 60_000 && !got.has(key(H1_MIN_PREFIX, live.minute))) {
    const q = { cols: QUOTE_COLS, rows: live.qrows || [], fills: live.fills || [], marks: live.marks || [], act: live.act || null };
    mins.push(minuteSummary(live.minute, { cols: live.cols, rows: live.rows }, q));
  }
  mins.sort((a, b) => a.row[0] - b.row[0]);
  const A = ACT_COLS.length;
  const pnl = { t: [], total: [], spread: [], inventory: [], fees: [] };
  const pos = { t: [], position: [], lo: [], hi: [] };
  const marks = [], hours = new Map();
  let run, prevP = null, total = 0, spread = 0, fees = 0, started = false, volume = 0, maxAbs = 0;
  const hour = (t) => {
    const h = barStart(t, 3_600_000, tzMs);
    let x = hours.get(h);
    if (!x) hours.set(h, (x = { t: h, act: new Array(A).fill(0), fills: 0, volume: 0, pnl: 0, m10: [], maxAbs: 0 }));
    return x;
  };
  for (const v of mins) {
    const r = v.row, t = r[0];
    if (t < from - 60_000 || t > to) continue;
    const p = r[10], q = r[9];
    if (q != null) {
      pos.t.push(t); pos.position.push(q); pos.lo.push(v.pos ? v.pos[0] : q); pos.hi.push(v.pos ? v.pos[1] : q);
      const a = Math.max(Math.abs(q), v.pos ? Math.max(Math.abs(v.pos[0]), Math.abs(v.pos[1])) : 0);
      if (a > maxAbs) maxAbs = a;
      const h = hour(t); if (a > h.maxAbs) h.maxAbs = a;
    }
    if (v.act) { const h = hour(t); for (let i = 0; i < A; i++) h.act[i] += v.act[i] || 0; }
    for (const m of v.marks || []) if (m[0] >= from && m[0] <= to) { marks.push(m); if (m[5] != null) hour(m[0]).m10.push(m[5]); }
    if (v.run == null || p == null) continue;   // before PR #66: no split
    let dTotal;
    if (!started) { started = true; dTotal = 0; } else dTotal = v.run === run ? p - prevP : p;
    run = v.run; prevP = p;
    let dSpread = 0, dFees = 0;
    for (const f of v.fills || []) {
      if (f[0] < from) continue;
      if (f[5] != null) dSpread += f[1] * (f[5] - f[2]) * f[3];
      dFees += f[6] || 0;
      volume += f[2] * f[3];
      const h = hour(f[0]); h.fills++; h.volume += f[2] * f[3];
    }
    if (dTotal === 0 && !pnl.t.length) { dSpread = 0; dFees = 0; }   // the window starts here
    total += dTotal; spread += dSpread; fees += dFees;
    hour(t).pnl += dTotal;
    pnl.t.push(t); pnl.total.push(r6(total)); pnl.spread.push(r6(spread)); pnl.fees.push(r6(0 - fees) || 0); pnl.inventory.push(r6(total - spread + fees));
  }
  const avg = (xs) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const share = (xs) => (xs.length ? Math.round((100 * xs.filter((x) => x > 0).length) / xs.length) : null);
  const activity = [...hours.values()].sort((a, b) => a.t - b.t).map((h) => {
    const [ticks, quoting, fast, placed, cancelled, nFills, halfSum, halfN] = h.act;
    return { t: h.t, fills: nFills || h.fills, fastCancels: fast, placed, cancelled, quotingPct: ticks ? Math.round((100 * quoting) / ticks) : null,
      spreadBps: halfN ? r2((2 * halfSum) / halfN) : null, pnl: r6(h.pnl), volume: r2(h.volume), m10: avg(h.m10), maxAbs: h.maxAbs };
  });
  const sum = (k) => activity.reduce((a, h) => a + (h[k] || 0), 0);
  const act = ACT_COLS.map((_, i) => [...hours.values()].reduce((a, h) => a + h.act[i], 0));
  const hoursSeen = Math.max(1, activity.filter((h) => h.quotingPct != null).length);
  const m1s = marks.map((m) => m[4]).filter((x) => x != null), m10s = marks.map((m) => m[5]).filter((x) => x != null);
  return {
    from, to, tzMs, pnl, pos, marks: marks.slice(-5000), markCols: MARK_COLS, activity,
    limit: cfg?.maxPosition ?? null, lot: cfg?.lot ?? null,
    totals: {
      pnl: r6(total), spread: r6(spread), inventory: r6(total - spread + fees), fees: r6(fees), volume: r2(volume), maxAbs,
      fills: sum('fills'), fastCancels: sum('fastCancels'), fillsPerHour: r2(sum('fills') / hoursSeen), fastPerHour: r2(sum('fastCancels') / hoursSeen),
      quotingPct: act[0] ? Math.round((100 * act[1]) / act[0]) : null, spreadBps: act[7] ? r2((2 * act[6]) / act[7]) : null,
      m1: avg(m1s), m10: avg(m10s), m1Good: share(m1s), m10Good: share(m10s), marked: marks.length,
    },
  };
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
      resting: s.resting.map((o) => ({ side: o.side, price: o.price, size: o.remaining, exit: o.role === 'hang', avg: o.role === 'avg' })),
      track: s.track || null, drawdown: s.maxDrawdown ?? null,   // PR #75
      // PR #75: the settings as they act now (live)
      now: L?.quoting ? {
        width: L.width?.side ? { BUY: L.width.side.BUY, SELL: L.width.side.SELL } : null, kappas: L.kappas || null, lean: L.lean ?? null,
        fillsPerH: s.fillsPerH ?? null, fillTarget: s.cfg?.fillTargetPerH ?? null, fillMult: s.fillMult ?? null, adapt: s.cfg?.adapt ?? null,
      } : null,
      limit: s.cfg?.maxPosition ?? null,
      marti: s.cfg ? { levels: s.cfg.martiLevels, used: s.entry?.marti ?? 0, resting: s.resting.some((o) => o.role === 'avg'), placed: s.stats.martiPlaced, filled: s.stats.martiFilled } : null,
    };
  }
  return out;
}
