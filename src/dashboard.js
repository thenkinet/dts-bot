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
// PR #94: the "Pro + RPI" paper book is saved beside the main ("Pro only") one, under its own keys.
export const H1_QUOTE_RPI_PREFIX = 'h1qr:';
export const H1_MIN_RPI_PREFIX = 'h1mr:';
// PR #100 (Thierry): a third paper book, "No hanging exit" (Pro only quoting, positions close only through the
// skewed ladder, QUOTE_EXIT_MODE none), under its own keys too.
export const H1_QUOTE_NOHANG_PREFIX = 'h1qn:';
export const H1_MIN_NOHANG_PREFIX = 'h1mn:';
// PR #107 (Thierry): a fourth, "Pro + RPI, no hanging exit" (the Pro + RPI book with QUOTE_EXIT_MODE none).
export const H1_QUOTE_RPI_NOHANG_PREFIX = 'h1qrn:';
export const H1_MIN_RPI_NOHANG_PREFIX = 'h1mrn:';
export const BOOKS = ['pro', 'rpi', 'nohang', 'rpinohang'];
export const BOOK_LABEL = { pro: 'Pro only', rpi: 'Pro + RPI', nohang: 'No hanging exit', rpinohang: 'Pro + RPI, no hanging exit' };
// Any ?book= value -> one of BOOKS ('pro' when unknown).
export const parseBook = (b) => (BOOKS.includes(b) ? b : 'pro');
const PREFIXES = { pro: { q: H1_QUOTE_PREFIX, m: H1_MIN_PREFIX }, rpi: { q: H1_QUOTE_RPI_PREFIX, m: H1_MIN_RPI_PREFIX }, nohang: { q: H1_QUOTE_NOHANG_PREFIX, m: H1_MIN_NOHANG_PREFIX },
  rpinohang: { q: H1_QUOTE_RPI_NOHANG_PREFIX, m: H1_MIN_RPI_NOHANG_PREFIX } };
// PR #157 (Thierry: "Can I follow the qmm strategy on my dashboard"): the strategy slots (slots.js SLOT_IDS; a test
// checks they match) can be picked like a book. Their quotes, fills, orders and markouts are saved by the same rules
// (slot-view.js) under h1qs:<slot>: and h1ms:<slot>:, from this PR on.
export const SLOT_VIEWS = ['fsq', 'pfa', 'pfb', 'trd', 'ptf', 'tkr', 'twp', 'qmm'];
export const isSlotView = (v) => SLOT_VIEWS.includes(v);
// Any ?book= value -> a book or a slot ('pro' when unknown). The dashboard's views use this; /quotes keeps parseBook.
export const parseView = (b) => (BOOKS.includes(b) || isSlotView(b) ? b : 'pro');
export const slotPrefixes = (id) => ({ q: `h1qs:${id}:`, m: `h1ms:${id}:` });
export const bookPrefixes = (book) => PREFIXES[book] || (isSlotView(book) ? slotPrefixes(book) : PREFIXES.pro);
// PR #103 (Thierry): "Same start". The books started at different times (Pro only from the start, Pro + RPI with PR #94,
// No hanging exit with PR #100), so their totals were not comparable. bookStarts() = when each book's first paper row was
// saved (its oldest h1q* key; the 7-day clean-up moves it forward), sameStart() = the youngest of them. With "same start"
// on, every view of every book is cut to start there, so switching books compares the same time range.
export async function bookStarts({ list, books = BOOKS }) {
  const out = {};
  for (const b of books) {
    const p = bookPrefixes(b).q;
    const k = [...(await list({ prefix: p, limit: 1 })).keys()][0];
    out[b] = k ? Number(k.slice(p.length)) : null;
  }
  return out;
}
export const sameStart = (starts) => {
  const ts = Object.values(starts || {}).filter((t) => Number.isFinite(t));
  return ts.length ? Math.max(...ts) : null;
};
// A window [from, to] cut to start at `since` (when given and inside the window; a window that ends before it is left
// as it is, so the history buttons still work): { from, cut } where cut = the time actually applied, or null.
export function cutFrom(from, to, since) {
  if (since == null || !Number.isFinite(Number(since)) || !(Number(since) < to - 60_000)) return { from, cut: null };
  return { from: Math.max(from, Math.floor(Number(since))), cut: Math.floor(Number(since)) };
}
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
// PR #99: the markout curve (markout.js). m1 ... m300 = fill price vs the fair price that many seconds later (fair = our
// centre at the fill moved with the Binance perp), edge = the spread captured at the fill, rpi 1 = an RPI order's fill.
// Rows saved before PR #99 have only the first six (m1, m10 then measured on our centre price).
export const MARK_COLS = ['t', 'side', 'price', 'size', 'm1', 'm10', 'edge', 'm5', 'm30', 'm60', 'm300', 'rpi', 'kind'];
const MARK_COLS_OLD = 12;   // rows saved before PR #204 have no 'kind' (what made the fill): still counted, just not split
export const LIVE_HORIZONS_S = [1, 5, 10, 30, 60, 300];
export const CURVE_S = [0, 1, 5, 10, 30, 60, 300];   // the dashboard's markout curve (0 = the edge, at the fill)
const CURVE_COL = { 0: 6, 1: 4, 5: 7, 10: 5, 30: 8, 60: 9, 300: 10 };
// The minute's activity: 100 ms ticks, ticks quoting, fast cancels, orders placed, cancelled, fills, and the
// sum and count of the nearest half-width (bp) while quoting. PR #104: orders cancelled by reason (paper-oms.js
// cancelBy): new cycle, toxic flow (fast cancel, flow alarm), gate. Minutes saved before PR #104 have only the first eight.
export const ACT_COLS = ['ticks', 'quoting', 'fastCancels', 'placed', 'cancelled', 'fills', 'halfSum', 'halfN', 'cxCycle', 'cxToxic', 'cxPull'];
export const ORDERS_MAX_SPAN_MS = 2 * 3_600_000;   // the order view reads at most 2 h at a time (about 120 one-minute bars)
// PR #81 (risk block): the real Paradex account, read once a minute (GET /account, read-only), one row per minute:
// account value (equity), initial and maintenance margin in use, free collateral. USD (1 USD = 1 USDC).
export const H1_ACCT_PREFIX = 'h1a:';
export const ACCT_COLS = ['t', 'value', 'imr', 'mmr', 'free'];
export function acctRow(info, t) {
  const n = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
  return [t, n(info?.account_value), n(info?.initial_margin_requirement), n(info?.maintenance_margin_requirement), n(info?.free_collateral)];
}
export const MIN_COLS = ['t', 'bid', 'ask', 'fair', 'perp', 'fairHi', 'fairLo', 'qBid', 'qAsk', 'position', 'pnl', 'exit', 'centre', 'entry', 'last', 'lastHi', 'lastLo'];   // exit, centre, entry from PR #77; last* from PR #82
export const FINE_MAX_MS = 2 * 3_600_000;     // up to 2 h: read the 100 ms rows; beyond: the minute summaries
// PR #82: last, lastHi, lastLo = the Paradex last trade price (close, high, low in the minute), for the Monitor's candles.
export const MAX_SPAN_MS = 8 * 24 * 3_600_000;
export const TARGET_POINTS = 4000;
const BACKFILL_CURSOR = 'dash:backfill:82';   // PR #82: a new cursor, so the kept days are rebuilt once with the last trade columns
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
// PR #99: rec = a MarkoutBook fill (markout.js) once measured; horizons = the book's (LIVE_HORIZONS_S).
export function markRow(rec, horizons = LIVE_HORIZONS_S) {
  const q = (h) => { const k = horizons.indexOf(h); return k < 0 || rec.mv[k] == null || rec.edge == null ? null : r2(rec.edge + rec.mv[k]); };
  return [rec.at, rec.sg, rec.price, rec.size, q(1), q(10), r2(rec.edge), q(5), q(30), q(60), q(300), rec.rpi ? 1 : 0, rec.kind ?? null];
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
  let lh = null, ll = null;   // PR #82: the Paradex last trade price's high and low in the minute
  const li = col(snap, 'lastTrade');
  if (li >= 0) for (const r of snap.rows || []) { const v = r[li]; if (v == null) continue; if (lh == null || v > lh) lh = v; if (ll == null || v < ll) ll = v; }
  const out = {
    row: [m, last(snap, 'bid'), last(snap, 'ask'), last(snap, 'fair'), perp, hi, lo,
      last(quotes, 'qBid'), last(quotes, 'qAsk'), last(quotes, 'position'), last(quotes, 'pnl'),
      lastRow(quotes, 'exit'), last(quotes, 'centre'), lastRow(quotes, 'entry'), last(snap, 'lastTrade'), lh, ll],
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
export function dashboardEntries(m, rows, qrows, fills, snapshotMs, { orders = [], marks = [], act = null, prefixes = bookPrefixes('pro') } = {}) {
  const out = {};
  const busy = act && act.some((v) => v);
  const quotes = qrows.length || fills.length || orders.length || marks.length || busy ? { cols: QUOTE_COLS, rows: qrows, fills } : null;
  if (quotes && orders.length) quotes.orders = orders;
  if (quotes && marks.length) quotes.marks = marks;
  if (quotes && act) quotes.act = act;
  if (quotes) out[key(prefixes.q, m)] = quotes;
  if (rows.length || quotes) out[key(prefixes.m, m)] = minuteSummary(m, { cols: SNAPSHOT_COLS, everyMs: snapshotMs, rows }, quotes);
  return out;
}

// Minutes saved before this PR have 100 ms rows but no summary: build up to `batch` of them per call,
// oldest first, from a cursor. Called from the engine's minute alarm. Reads at most `batch` minutes.
// PR #82: also rebuilds a summary saved before the last trade columns existed (shorter row).
// PR #83: that rebuild runs NEWEST first (the 12 h the 1m view shows are done in ~12 minutes, not last),
// then the oldest-first pass takes over from now on.
const BACKFILL_DOWN = 'dash:backfill:83:down';
async function rebuild(st, snapPrefix, snaps) {
  const mins = [...snaps.keys()].map((k) => minuteOf(k, snapPrefix));
  const lo = Math.min(...mins), hi = Math.max(...mins) + 1;
  const have = await st.list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, lo), end: key(H1_MIN_PREFIX, hi) });
  const quotes = await st.list({ prefix: H1_QUOTE_PREFIX, start: key(H1_QUOTE_PREFIX, lo), end: key(H1_QUOTE_PREFIX, hi) });
  const out = {};
  for (const [k, snap] of snaps) {
    const m = minuteOf(k, snapPrefix);
    const old = have.get(key(H1_MIN_PREFIX, m));
    if (!old || !old.row || old.row.length < MIN_COLS.length) out[key(H1_MIN_PREFIX, m)] = minuteSummary(m, snap, quotes.get(key(H1_QUOTE_PREFIX, m)) || null);
  }
  return { out, lo, hi };
}
export async function backfillSummaries(st, { snapPrefix, now = Date.now(), keepMs, batch = 60 }) {
  const end = now - 2 * 60_000;   // the last minutes are saved with their summary by the Observer
  const down = await st.get(BACKFILL_DOWN);
  if (down !== 'done') {
    const top = down == null ? end : Number(down), bottom = now - keepMs;
    const snaps = top > bottom ? await st.list({ prefix: snapPrefix, start: key(snapPrefix, bottom), end: key(snapPrefix, top), reverse: true, limit: batch }) : new Map();
    if (!snaps.size) { await st.put({ [BACKFILL_DOWN]: 'done', [BACKFILL_CURSOR]: top }); return 0; }
    const { out, lo } = await rebuild(st, snapPrefix, snaps);
    out[BACKFILL_DOWN] = lo;
    await st.put(out);
    return Object.keys(out).length - 1;
  }
  const from = Math.max(Number(await st.get(BACKFILL_CURSOR)) || 0, now - keepMs);
  if (from >= end) return 0;
  const snaps = await st.list({ prefix: snapPrefix, start: key(snapPrefix, from), end: key(snapPrefix, end), limit: batch });
  if (!snaps.size) { await st.put(BACKFILL_CURSOR, end); return 0; }
  const { out, hi } = await rebuild(st, snapPrefix, snaps);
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
export async function readChart({ list, snapPrefix, from, to, stepMs: asked = 0, live = null, book = 'pro', since = null }) {
  const P = bookPrefixes(book);
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  ({ from } = cutFrom(from, to, since));   // PR #103: same start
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
    const quotes = await list({ prefix: P.q, start: key(P.q, m0), end: key(P.q, to + 1) });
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
    const mins = await list({ prefix: P.m, start: key(P.m, m0), end: key(P.m, to + 1) });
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
export const TIMEFRAMES = { '100ms': 100, '1s': 1_000, '1m': 60_000, '15m': 900_000, '1h': 3_600_000, '4h': 14_400_000, '1D': 86_400_000 };
// PR #153 (Thierry): 100ms and 1s bars, built from the 100 ms rows (h1s:) and the paper quote rows (h1q*, one a second).
// Their windows are short on purpose (15 min = 9,000 bars, 1 h = 3,600 bars): a longer window would read and send
// too many rows. Both are longer than DESK_MIN_SPAN_MS, so the page's full read is done by the desk, not the engine.
export const TF_WINDOW = { '100ms': 15 * 60_000, '1s': 3_600_000, '1m': 12 * 3_600_000, '15m': 7 * 86_400_000, '1h': 7 * 86_400_000, '4h': 7 * 86_400_000, '1D': 8 * 86_400_000 };
export const FINE_TF = (tf) => TIMEFRAMES[tf] != null && TIMEFRAMES[tf] < 60_000;
export const TZ_MS = 3_600_000;   // UTC+1 (Thierry, Malta)
export const barStart = (t, bar, tzMs = TZ_MS) => Math.floor((t + tzMs) / bar) * bar - tzMs;

// The minute not saved yet, summed up the way readBars and readPerf use it (PR #128: the engine sends only this
// small row to the desk instead of the minute's 600 rows).
export const barsLiveSummary = (live) => minuteSummary(live.minute, { cols: live.cols, rows: live.rows }, live.qrows?.length || live.fills?.length ? { cols: QUOTE_COLS, rows: live.qrows || [], fills: live.fills || [] } : null);
export const perfLiveSummary = (live) => minuteSummary(live.minute, { cols: live.cols, rows: live.rows }, { cols: QUOTE_COLS, rows: live.qrows || [], fills: live.fills || [], marks: live.marks || [], act: live.act || null });

export async function readBars({ list, tf, to, from = null, tzMs = TZ_MS, live = null, book = 'pro', since = null }) {
  const P = bookPrefixes(book);
  const bar = TIMEFRAMES[tf];
  if (!bar) throw new Error(`timeframe must be one of ${Object.keys(TIMEFRAMES).join(', ')}`);
  to = Math.floor(Number(to));
  from = from != null && Number(from) > 0 ? Math.floor(Number(from)) : to - TF_WINDOW[tf];
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  if (FINE_TF(tf)) return readFineBars({ list, tf, bar, to, from: Math.max(from, to - TF_WINDOW[tf]), tzMs, live, P, since });
  // PR #103: same start. The first bar still starts on its round time, but the minutes before the cut are left out
  // (prices, quotes, position and fills), so a 15m/1h/4h/1D first bar holds only the time after the cut.
  const { cut } = cutFrom(from, to, since);
  if (cut != null) from = Math.max(from, cut);
  const first = cut != null ? Math.max(from, cut) : -Infinity;
  from = barStart(from, bar, tzMs);
  // One minute earlier, for the first open.
  const got = await list({ prefix: P.m, start: key(P.m, from - 60_000), end: key(P.m, to + 1) });
  const mins = [...got.values()];
  // PR #94: a book saved for less time than the window (Pro + RPI, from PR #94 on) takes its prices from the main
  // book's minutes, so the candles go back as far as for Pro only (no quotes, position or fills before it started).
  if (P.m !== H1_MIN_PREFIX) {
    const main = await list({ prefix: H1_MIN_PREFIX, start: key(H1_MIN_PREFIX, from - 60_000), end: key(H1_MIN_PREFIX, to + 1) });
    for (const [k, v] of main) if (!got.has(P.m + k.slice(H1_MIN_PREFIX.length))) mins.push({ row: v.row.map((x, i) => (i >= 7 && i <= 13 ? null : x)), fills: [] });
  }
  if (live && live.minute != null && live.minute >= from - 60_000 && !got.has(key(P.m, live.minute))) {
    mins.push(live.summary ?? barsLiveSummary(live));   // PR #128: summary already made by the engine (desk read)
  }
  mins.sort((a, b) => a.row[0] - b.row[0]);
  const bars = new Map(), fills = [];
  let prev = null, prevLast = null;
  for (const m of mins) {
    const r = m.row, t = r[0], close = r[3];
    if (t >= from && t >= first) {
      const b = barStart(t, bar, tzMs);
      let x = bars.get(b);
      if (!x) bars.set(b, (x = { lo: null, lh: null, ll: null, lc: null, o: null, h: null, l: null, c: null, bid: null, ask: null, perp: null, qBid: null, qAsk: null, pos: null, exit: null, entry: null, xpos: null, xpx: null }));
      if (close != null) {
        if (x.o == null) x.o = prev ?? close;
        const hi = Math.max(r[5] ?? close, close, x.o), lo = Math.min(r[6] ?? close, close, x.o);
        x.h = x.h == null ? hi : Math.max(x.h, hi);
        x.l = x.l == null ? lo : Math.min(x.l, lo);
        x.c = close;
      }
      // PR #82: candles of the Paradex last trade price (the Monitor)
      const lc = r[14] ?? null;
      if (lc != null) {
        if (x.lo == null) x.lo = prevLast ?? lc;
        const hi = Math.max(r[15] ?? lc, lc, x.lo), lo = Math.min(r[16] ?? lc, lc, x.lo);
        x.lh = x.lh == null ? hi : Math.max(x.lh, hi);
        x.ll = x.ll == null ? lo : Math.min(x.ll, lo);
        x.lc = lc;
      }
      [['bid', 1], ['ask', 2], ['perp', 4], ['qBid', 7], ['qAsk', 8]].forEach(([k, i]) => { if (r[i] != null) x[k] = r[i]; });
      // PR #78 (Monitor): position, exit price and average entry at the bar's close (exit null = none resting)
      if (r[9] != null) x.pos = r[9];
      // PR #85: exit, entry, position and price at the bar's LAST MINUTE WITH AN EXIT, not only at its close, so a
      // position opened and closed inside a 15m/1h bar still shows (it used to vanish when flat at the close).
      if (r[11] != null) { x.exit = r[11]; x.entry = r[13] ?? null; x.xpos = r[9]; x.xpx = r[14] ?? r[3] ?? null; }
      // PR #106 (Thierry): a position with no exit order (the "No hanging exit" book) keeps its entry and position too,
      // unless a minute of the bar had an exit (that one wins, as above).
      else if (r[9] && r[13] != null && x.exit == null) { x.entry = r[13]; x.xpos = r[9]; x.xpx = r[14] ?? r[3] ?? null; }
      for (const f of m.fills || []) if (f[0] >= from && f[0] >= first && f[0] <= to) fills.push(f);
    }
    if (close != null) prev = close;
    if (r[14] != null) prevLast = r[14];
  }
  const ts = [...bars.keys()].sort((a, b) => a - b);
  const out = { tf, bar, tzMs, from, to, t: ts, cut };
  for (const k of ['o', 'h', 'l', 'c', 'bid', 'ask', 'perp', 'qBid', 'qAsk', 'pos', 'exit', 'entry', 'lo', 'lh', 'll', 'lc', 'xpos', 'xpx']) out[k] = ts.map((t) => bars.get(t)[k]);
  fills.sort((a, b) => a[0] - b[0]);
  out.fills = fills.slice(-1000);
  out.fillCols = FILL_COLS;
  return out;
}

// PR #153 (Thierry): 100ms and 1s bars, the same columns as readBars, from the 100 ms rows and the quote rows.
// Fair-price candles from the rows' fair price, last-trade candles from lastTrade; bid, ask, perp at the bar's close.
// The paper quotes, position, exit and entry come once a second: a bar takes the newest quote row at or before its
// close if it is at most 1.5 s old (so the 100 ms bars between two quote rows keep the quotes instead of blinking).
const QUOTE_HOLD_MS = 1_500;
async function readFineBars({ list, tf, bar, to, from, tzMs, live, P, since }) {
  const { cut } = cutFrom(from, to, since);
  if (cut != null) from = Math.max(from, cut);
  from = barStart(from, bar, tzMs);
  const m0 = from - (from % 60_000);
  const snaps = [...(await list({ prefix: SNAP_PREFIX, start: key(SNAP_PREFIX, m0), end: key(SNAP_PREFIX, to + 1) })).values()];
  const quotes = [...(await list({ prefix: P.q, start: key(P.q, m0), end: key(P.q, to + 1) })).values()];
  if (live && live.minute != null && live.minute + 60_000 > from) {
    if (live.rows?.length) snaps.push({ cols: live.cols || SNAPSHOT_COLS, rows: live.rows });
    if (live.qrows?.length || live.fills?.length) quotes.push({ cols: QUOTE_COLS, rows: live.qrows || [], fills: live.fills || [] });
  }
  // The rows in time order (a minute's rows are in order; the minutes may come in any order).
  const rows = [];
  for (const s of snaps) {
    const ix = ['fair', 'lastTrade', 'bid', 'ask', 'perpUsd'].map((c) => (s.cols || SNAPSHOT_COLS).indexOf(c));
    for (const r of s.rows || []) if (r[0] >= from && r[0] <= to) rows.push([r[0], ...ix.map((i) => (i >= 0 ? r[i] ?? null : null))]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  const qrows = [], fills = [];
  for (const q of quotes) {
    const c = q.cols || QUOTE_COLS, ix = ['qBid', 'qAsk', 'position', 'exit', 'entry'].map((n) => c.indexOf(n));
    for (const r of q.rows || []) if (r[0] <= to) qrows.push([r[0], ...ix.map((i) => (i >= 0 ? r[i] ?? null : null))]);
    for (const f of q.fills || []) if (f[0] >= from && f[0] <= to) fills.push(f);
  }
  qrows.sort((a, b) => a[0] - b[0]);
  const bars = new Map();
  let prevFair = null, prevLast = null;
  for (const [t, fair, last, bid, ask, perp] of rows) {
    const b = barStart(t, bar, tzMs);
    let x = bars.get(b);
    if (!x) bars.set(b, (x = { o: null, h: null, l: null, c: null, lo: null, lh: null, ll: null, lc: null, bid: null, ask: null, perp: null }));
    if (fair != null) {
      if (x.o == null) x.o = prevFair ?? fair;
      x.h = Math.max(x.h ?? fair, fair, x.o); x.l = Math.min(x.l ?? fair, fair, x.o); x.c = fair; prevFair = fair;
    }
    if (last != null) {
      if (x.lo == null) x.lo = prevLast ?? last;
      x.lh = Math.max(x.lh ?? last, last, x.lo); x.ll = Math.min(x.ll ?? last, last, x.lo); x.lc = last; prevLast = last;
    }
    if (bid != null) x.bid = bid;
    if (ask != null) x.ask = ask;
    if (perp != null) x.perp = perp;
  }
  const ts = [...bars.keys()].sort((a, b) => a - b);
  const out = { tf, bar, tzMs, from, to, t: ts, cut };
  for (const k of ['o', 'h', 'l', 'c', 'bid', 'ask', 'perp', 'lo', 'lh', 'll', 'lc']) out[k] = ts.map((t) => bars.get(t)[k]);
  for (const k of ['qBid', 'qAsk', 'pos', 'exit', 'entry', 'xpos', 'xpx']) out[k] = new Array(ts.length).fill(null);
  let j = -1;
  ts.forEach((t, i) => {
    const close = t + bar - 1;
    while (j + 1 < qrows.length && qrows[j + 1][0] <= close) j++;
    const q = j >= 0 && close - qrows[j][0] <= QUOTE_HOLD_MS + bar ? qrows[j] : null;
    if (!q) return;
    const [, qBid, qAsk, pos, exit, entry] = q;
    out.qBid[i] = qBid; out.qAsk[i] = qAsk; out.pos[i] = pos;
    const px = out.lc[i] ?? out.c[i];
    if (exit != null) { out.exit[i] = exit; out.entry[i] = entry; out.xpos[i] = pos; out.xpx[i] = px; }
    else if (pos && entry != null) { out.entry[i] = entry; out.xpos[i] = pos; out.xpx[i] = px; }
  });
  fills.sort((a, b) => a[0] - b[0]);
  out.fills = fills.slice(-1000);
  out.fillCols = FILL_COLS;
  return out;
}

// ---------- Tuning views (PR #66) ----------
// Every paper order on the chart: the orders alive at any time between from and to (at most 2 h), with
// the paper fills. Saved orders come from h1q:, the minute not saved yet from live, the ones still
// resting from resting (the paper book now). Returns { from, to, cols, orders, fills, fillCols, truncated }.
export async function readOrders({ list, from, to, live = null, resting = [], now = Date.now(), maxRows = 30_000, book = 'pro', since = null }) {
  const P = bookPrefixes(book);
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > ORDERS_MAX_SPAN_MS) from = to - ORDERS_MAX_SPAN_MS;
  ({ from } = cutFrom(from, to, since));   // PR #103: same start
  const orders = [], fills = [];
  const take = (os, fs) => {
    for (const o of os || []) if (o[1] != null && o[1] >= from && o[0] <= to) orders.push(o);
    for (const f of fs || []) if (f[0] >= from && f[0] <= to) fills.push(f);
  };
  // An order ends in the minute it is saved with; one placed before `from` can end after it, so read from `from`.
  const m0 = from - (from % 60_000);
  const got = await list({ prefix: P.q, start: key(P.q, m0), end: key(P.q, to + 60_000) });
  for (const q of got.values()) take(q.orders, q.fills);
  if (live && live.minute != null) take(live.orders, live.fills);
  for (const o of resting || []) if (o.sentAt <= to) orders.push([o.sentAt, null, o.side === 'BUY' ? 1 : -1, o.price, o.size, Math.round((o.size - o.remaining) * 1e8) / 1e8, o.role === 'hang' ? 1 : 0, -1]);
  orders.sort((a, b) => a[0] - b[0]);
  fills.sort((a, b) => a[0] - b[0]);
  const truncated = orders.length > maxRows;
  return { from, to, now, cols: ORDER_COLS, how: ORDER_HOW, orders: truncated ? orders.slice(-maxRows) : orders, fills: fills.slice(-2000), fillCols: FILL_COLS, truncated };
}

// The tuning screen, from the one-row-per-minute summaries (h1m:) plus the minute not saved yet:
//   - PnL per minute split in three: spread captured (each fill's distance to our centre price x size),
//     fees, and inventory (the rest: what holding the position won or lost). Total = spread + inventory - fees.
//     Counted from `from` (0 at the start of the window), across engine restarts. Only minutes recorded from
//     PR #66 on carry what the split needs (earlier minutes are left out of it).
//   - position (low and high in each minute) against the limit;
//   - fill quality: each fill's centre move 1 s and 10 s later (bp, + = in our favour);
//   - activity per hour (UTC+1): fills, fast cancels, % of the time quoting, quoted spread (2 x the nearest half-width).
export async function readPerf({ list, from, to, live = null, tzMs = TZ_MS, cfg = null, book = 'pro', since = null }) {
  const P = bookPrefixes(book);
  to = Math.floor(Number(to)); from = Math.floor(Number(from));
  if (!(to > from)) throw new Error('bad range');
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  const { from: cutAt, cut } = cutFrom(from, to, since);   // PR #103: same start (PnL, fills, markouts, risk from there)
  from = cutAt;
  // PR #99: a fill's markout row is saved 5 min after the fill: read 6 more minutes for the fills near the end.
  const got = await list({ prefix: P.m, start: key(P.m, from - (from % 60_000)), end: key(P.m, to + MARK_LAG_MS + 1) });
  const all = [...got.values()];
  if (live && live.minute != null && live.minute >= from - 60_000 && !got.has(key(P.m, live.minute))) {
    all.push(live.summary ?? perfLiveSummary(live));   // PR #128: summary already made by the engine (desk read)
  }
  all.sort((a, b) => a.row[0] - b.row[0]);
  const mins = all.filter((v) => v.row[0] <= to);
  const marks = [];
  for (const v of all) for (const m of v.marks || []) if (m[0] >= from && m[0] <= to) marks.push(m);
  marks.sort((a, b) => a[0] - b[0]);
  const A = ACT_COLS.length;
  const pnl = { t: [], total: [], spread: [], inventory: [], fees: [] };
  const pos = { t: [], position: [], lo: [], hi: [] };
  const hours = new Map();
  let run, prevP = null, total = 0, spread = 0, fees = 0, started = false, volume = 0, maxAbs = 0;
  const hour = (t) => {
    const h = barStart(t, 3_600_000, tzMs);
    let x = hours.get(h);
    if (!x) hours.set(h, (x = { t: h, act: new Array(A).fill(0), fills: 0, volume: 0, pnl: 0, m60: [], maxAbs: 0 }));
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
  for (const m of marks) if (m[9] != null) hour(m[0]).m60.push(m[9]);   // PR #99: the 1 min fill quality per hour
  const avg = (xs) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const share = (xs) => (xs.length ? Math.round((100 * xs.filter((x) => x > 0).length) / xs.length) : null);
  const activity = [...hours.values()].sort((a, b) => a.t - b.t).map((h) => {
    const [ticks, quoting, fast, placed, cancelled, nFills, halfSum, halfN] = h.act;
    return { t: h.t, fills: nFills || h.fills, fastCancels: fast, placed, cancelled, quotingPct: ticks ? Math.round((100 * quoting) / ticks) : null,
      spreadBps: halfN ? r2((2 * halfSum) / halfN) : null, pnl: r6(h.pnl), volume: r2(h.volume), m60: avg(h.m60), maxAbs: h.maxAbs };
  });
  const sum = (k) => activity.reduce((a, h) => a + (h[k] || 0), 0);
  const act = ACT_COLS.map((_, i) => [...hours.values()].reduce((a, h) => a + h.act[i], 0));
  const hoursSeen = Math.max(1, activity.filter((h) => h.quotingPct != null).length);
  const m1s = marks.map((m) => m[4]).filter((x) => x != null), m10s = marks.map((m) => m[5]).filter((x) => x != null);
  const risk = await readRisk({ list, from, to, mins, pnl, cfg });
  const fq = fillQuality(marks);
  return {
    from, to, cut, tzMs, pnl, pos, marks: marks.slice(-5000), markCols: MARK_COLS, activity, risk, quality: fq.line, curve: fq.curve,
    limit: cfg?.maxPosition ?? null, lot: cfg?.lot ?? null,
    totals: {
      pnl: r6(total), spread: r6(spread), inventory: r6(total - spread + fees), fees: r6(fees), volume: r2(volume), maxAbs,
      fills: sum('fills'), fastCancels: sum('fastCancels'), fillsPerHour: r2(sum('fills') / hoursSeen), fastPerHour: r2(sum('fastCancels') / hoursSeen),
      quotingPct: act[0] ? Math.round((100 * act[1]) / act[0]) : null, spreadBps: act[7] ? r2((2 * act[6]) / act[7]) : null,
      m1: avg(m1s), m10: avg(m10s), m1Good: share(m1s), m10Good: share(m10s), marked: marks.length,
    },
    // PR #104 (Thierry): orders in the window and why they were cancelled (minutes saved from PR #104 on;
    // byReason counts only those minutes, so it can be below 'cancelled' in a window that starts earlier).
    orders: { placed: act[3], filled: act[5], cancelled: act[4], cycle: act[8], toxic: act[9], pull: act[10], byReason: act[8] + act[9] + act[10] },
  };
}

// PR #99: fill quality from the window's markout rows (MARK_COLS; rows from PR #99 on).
//   line: the 1 min quality over time, each point the average of the last QUALITY_AVG_N fills (like PnL, but per fill:
//         it falls when fills get worse even while PnL rises);
//   curve: the markout curve (CURVE_S: at the fill, 1 s ... 5 min), average bp and number of fills, for all fills,
//          buys, sells, and the Pro and RPI orders' fills (the Pro + RPI book).
export const MARK_LAG_MS = 6 * 60_000;
export const QUALITY_AVG_N = 20;
export const QUALITY_MIN_N = 10;   // PR #102: the line starts once 10 fills are in its average (the first few made spikes)
export function fillQuality(marks) {
  const rows = marks.filter((m) => m.length >= MARK_COLS_OLD);
  const with60 = rows.filter((m) => m[9] != null);
  const minN = Math.min(QUALITY_MIN_N, with60.length);
  const line = { t: [], q: [], n: QUALITY_AVG_N, horizon: 60, avg: null, nAll: with60.length, range: null };
  const win = [];
  let sum = 0;
  for (const m of with60) {
    win.push(m[9]); sum += m[9];
    if (win.length > QUALITY_AVG_N) sum -= win.shift();
    if (win.length < minN) continue;
    line.t.push(m[0]); line.q.push(r2(sum / win.length));
  }
  // PR #102: the reference = every fill in the window (the table's "All" row), and a vertical range that fits the
  // line without one early outlier flattening it: 5th to 95th percentile of the line, 0 and the reference, padded.
  if (with60.length) line.avg = r2(with60.reduce((a, m) => a + m[9], 0) / with60.length);
  if (line.q.length) {
    const xs = [...line.q].sort((a, b) => a - b), pct = (p) => xs[Math.min(xs.length - 1, Math.max(0, Math.round(p * (xs.length - 1))))];
    let lo = Math.min(pct(0.05), 0, line.avg ?? 0), hi = Math.max(pct(0.95), 0, line.avg ?? 0);
    const pad = Math.max(0.5, (hi - lo) * 0.15);
    line.range = [r2(lo - pad), r2(hi + pad)];
  }
  const group = (xs) => {
    const at = CURVE_S.map((h) => { const v = xs.map((m) => m[CURVE_COL[h]]).filter((x) => x != null); return v.length ? r2(v.reduce((a, b) => a + b, 0) / v.length) : null; });
    const good = CURVE_S.map((h) => { const v = xs.map((m) => m[CURVE_COL[h]]).filter((x) => x != null); return v.length ? Math.round((100 * v.filter((x) => x > 0).length) / v.length) : null; });
    return { n: xs.length, bp: at, good };
  };
  const by = (keep) => group(rows.filter(keep));
  // PR #102: "last": the same fills as the line's last point, so the table and the line can be read side by side.
  return { line, curve: { s: CURVE_S, all: by(() => true), last: group(with60.slice(-QUALITY_AVG_N)), BUY: by((m) => m[1] > 0), SELL: by((m) => m[1] < 0), pro: by((m) => !m[11]), rpi: by((m) => m[11] === 1),
    // PR #204: trade-backed fills vs fills only a book move explains (and those while our cancel was on its way)
    trade: by((m) => m[12] === 0), book: by((m) => m[12] === 1 || m[12] === 2), bookCxl: by((m) => m[12] === 2) } };
}

// PR #81: what is at risk against the performance, over the same window.
//   - the real account (h1a: rows): equity and margin in use at the start of the window and now;
//   - leverage = the paper position's value (largest |position| in each minute x fair price) / the account's
//     equity at that minute: average and maximum over the window;
//   - drawdown of the paper PnL per UTC day (the same days as MAX_DAILY_LOSS): the worst full day, once a
//     full day is in the window, and today so far.
async function readRisk({ list, from, to, mins, pnl, cfg }) {
  const got = list ? await list({ prefix: H1_ACCT_PREFIX, start: key(H1_ACCT_PREFIX, from - (from % 60_000) - 600_000), end: key(H1_ACCT_PREFIX, to + 1) }) : new Map();
  const acct = [...got.values()].filter((r) => Array.isArray(r) && r[1] != null).sort((a, b) => a[0] - b[0]);
  const inWin = acct.filter((r) => r[0] >= from - 60_000);
  const at = (r) => (r ? { t: r[0], value: r[1], imr: r[2], mmr: r[3], free: r[4] } : null);
  // leverage per minute, with the latest equity known at that minute (or the first one after)
  const levs = [];
  let j = 0;
  for (const v of mins) {
    const r = v.row, t = r[0];
    if (t < from - 60_000 || t > to || r[9] == null || r[3] == null) continue;
    while (j + 1 < acct.length && acct[j + 1][0] <= t) j++;
    const eq = acct.length ? acct[j][1] : null;
    if (!(eq > 0)) continue;
    const q = Math.max(Math.abs(r[9]), v.pos ? Math.max(Math.abs(v.pos[0]), Math.abs(v.pos[1])) : 0);
    levs.push((q * r[3]) / eq);
  }
  // PR #154 (Thierry): the largest position used in the window, in $: max |position| (inside each minute too) × price,
  // shown beside Max leverage. (Daily profit % and volume × are measured on the account's value, risk.start/now.)
  let peakUsd = null;
  for (const v of mins) {
    const r = v.row, t = r[0];
    if (t < from - 60_000 || t > to || r[9] == null || r[3] == null) continue;
    const q = Math.max(Math.abs(r[9]), v.pos ? Math.max(Math.abs(v.pos[0]), Math.abs(v.pos[1])) : 0);
    if (q > 0 && (peakUsd == null || q * r[3] > peakUsd)) peakUsd = q * r[3];
  }
  // paper PnL drawdown per UTC day
  const DAY = 86_400_000, days = new Map();
  for (let i = 0; i < pnl.t.length; i++) {
    const d = pnl.t[i] - (pnl.t[i] % DAY), x = pnl.total[i];
    let s = days.get(d);
    if (!s) days.set(d, (s = { d, first: pnl.t[i], last: pnl.t[i], peak: i ? pnl.total[i - 1] : x, dd: 0 }));
    s.last = pnl.t[i];
    if (x > s.peak) s.peak = x;
    if (s.peak - x > s.dd) s.dd = s.peak - x;
  }
  const list_ = [...days.values()];
  const full = list_.filter((s) => s.first - s.d <= 5 * 60_000 && s.d + DAY - s.last <= 5 * 60_000);
  const today = list_.at(-1);
  const lastMin = mins.length ? mins[mins.length - 1].row : null;
  const price = lastMin ? lastMin[3] : null;
  const limitUsd = cfg?.maxPosition != null && price ? cfg.maxPosition * price : null;
  const eqNow = acct.length ? acct.at(-1)[1] : null;
  return {
    cols: ACCT_COLS, start: at(inWin[0] || null), now: at(acct.at(-1) || null),
    leverage: { avg: levs.length ? r2(levs.reduce((a, b) => a + b, 0) / levs.length) : null, max: levs.length ? r2(Math.max(...levs)) : null, minutes: levs.length },
    marginMax: r2(peakUsd),
    atLimit: { usd: r2(limitUsd), leverage: limitUsd != null && eqNow > 0 ? r2(limitUsd / eqNow) : null },
    daily: { fullDays: full.length, worst: full.length ? r6(Math.max(...full.map((s) => s.dd))) : null, today: today ? r6(today.dd) : null, todayHours: today ? r2((today.last - today.d) / 3_600_000) : null },
  };
}

// The side panel: the paper book, the gate and each feed's health, now. Read-only.
export function livePanel(obs, maker, now = Date.now(), risk = null) {
  const out = { at: now };
  // PR #81: the real account and the risk limits in force (read-only). risk = { acct: acctRow, day, maxDailyLoss, maxDrawdown }
  if (risk) {
    const a = risk.acct;
    out.risk = {
      account: a ? { at: a[0], value: a[1], imr: a[2], mmr: a[3], free: a[4] } : null,
      maxDailyLoss: Number(risk.maxDailyLoss) > 0 ? Number(risk.maxDailyLoss) : null,
      maxDrawdown: Number(risk.maxDrawdown) > 0 ? Number(risk.maxDrawdown) : null,   // no such limit in the engine yet: null = "not set"
      today: risk.day ? { date: risk.day.date, start: risk.day.start, loss: a && a[1] != null ? r2(risk.day.start - a[1]) : null, breached: Boolean(risk.day.breached) } : null,
    };
  }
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
      marti: s.cfg && s.cfg.martiLevels != null ? { levels: s.cfg.martiLevels, used: s.entry?.marti ?? 0, resting: s.resting.some((o) => o.role === 'avg'), placed: s.stats.martiPlaced, filled: s.stats.martiFilled,
        stepBps: s.cfg.martiStepBps ?? null, timeMs: s.cfg.martiTimeMs ?? null, since: s.entry?.since ?? null } : null,   // PR #91: the triggers, for the Monitor
    };
  }
  return out;
}

// ---------- PR #128: one entry for every dashboard view, used by the engine and by the desk Worker ----------
// q: the page's ask { view, tf, from, to, step, book } (strings as in the URL). live: the minute not saved yet (or
// liveForView's small form). cfg: the paper book's limits (perf). resting: the paper orders resting now (orders).
// since: "same start" cut, or null. Returns the view's JSON without the side panel (the engine adds it).
export async function chartData({ list, q = {}, now = Date.now(), live = null, cfg = null, resting = [], since = null }) {
  const book = parseView(q.book);   // PR #157: a book or a strategy slot
  const to = Math.min(now, Number(q.to) || now);
  const from = Number(q.from) || to - 3_600_000;
  if (q.view === 'orders') return readOrders({ list, from, to, live, resting, now, book, since });
  if (q.view === 'perf') return readPerf({ list, from, to, live, cfg, book, since });
  if (q.tf) return readBars({ list, tf: q.tf, to, from: q.from ?? null, live, book, since });
  return readChart({ list, snapPrefix: SNAP_PREFIX, from, to, stepMs: q.step, live, book, since });
}
const SNAP_PREFIX = 'h1s:';   // recorder.js H1_SNAP_PREFIX (a test checks they match)

// The earliest saved minute a view may read (a little early on purpose), and the prefixes it reads: the desk
// answers only when its copy holds all of them from there.
export function chartReads(q = {}, now = Date.now()) {
  const P = bookPrefixes(parseView(q.book));
  const to = Math.min(now, Number(q.to) || now);
  let from = Number(q.from) || to - 3_600_000;
  if (q.tf && TIMEFRAMES[q.tf]) {
    from = q.from != null && Number(q.from) > 0 ? Number(q.from) : to - TF_WINDOW[q.tf];
    from = Math.max(from, to - (FINE_TF(q.tf) ? TF_WINDOW[q.tf] : MAX_SPAN_MS));
    from = barStart(from, TIMEFRAMES[q.tf]);
  } else from = Math.max(from, to - (q.view === 'orders' ? ORDERS_MAX_SPAN_MS : MAX_SPAN_MS));
  return { from: from - (from % 60_000) - 60_000, to, prefixes: [SNAP_PREFIX, P.q, P.m, H1_MIN_PREFIX] };
}

// What the engine sends with a desk read: the 100 ms rows only where the view draws them (the fine chart, the
// order view); for candles and the tuning screen one summary row (a few hundred bytes instead of ~100 KB).
export function liveForView(q = {}, live) {
  if (!live || live.minute == null) return null;
  if (q.view === 'perf') return { minute: live.minute, summary: perfLiveSummary(live) };
  // PR #153: 100ms and 1s bars need the minute's 100 ms rows and quote rows (sent once when the page opens a view).
  if (q.tf && FINE_TF(q.tf)) return { minute: live.minute, cols: live.cols, rows: live.rows, qrows: live.qrows, fills: live.fills };
  if (q.tf) return { minute: live.minute, summary: barsLiveSummary(live) };
  if (q.view === 'orders') return { minute: live.minute, orders: live.orders, fills: live.fills };
  return live;
}
