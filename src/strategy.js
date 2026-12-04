// strategy.js: H1, the read-only observer. The one file to read to see what the engine does in H1.
//
//   1. Listen to Paradex (book, best bid/ask, trades, mark; our own orders and fills when logged in)
//      and to Binance spot. Every message is stamped to the ms on arrival and kept in memory.
//   2. Compute the fair price (VAMP, our own orders left out) on every book update.
//   3. Every SNAPSHOT_MS (100 ms by default), take one snapshot row. Once a minute, save that
//      minute's rows and every Paradex trade of the minute.
//   4. On demand (/feed), measure who leads, Binance spot or Paradex, and by how many ms.
//
// H1 NEVER TRADES. Nothing here can place, change or cancel an order.
import { SIGN_MS_OFFLINE } from './latency-test.js';
import { Feed, SNAPSHOT_COLS, BIN_TRADE_COLS, bookSummary, lobFromRest } from './feed.js';
import { paradexSocket, RETAIL_BOOK } from './paradex-ws.js';
import { binanceSockets, binancePerpSocket } from './binance-ws.js';
import { leadLag, describeLag, followThrough, describeFollow } from './leadlag.js';
import { FeedHealth, describeHealth } from './health.js';
import { ParadexState, describeState, inReleaseWindow } from './paradex-state.js';
import { dashboardEntries, bookPrefixes } from './dashboard.js';
import { TRADE_COLS, tradeLine } from './trades.js';
import { describeRace } from './race.js';

export const H1_SNAP_PREFIX = 'h1s:';    // one row per SNAPSHOT_MS, saved per minute
export const H1_TRADE_PREFIX = 'h1t:';   // every Paradex trade, saved per minute
// PR #115 (Thierry): every Binance trade of binanceSymbol, spot and perp, saved per minute (H1_BINANCE_TRADES = "on").
// A busy minute is split over several keys: h1bs:<minute>, h1bs:<minute>:1, :2 ... (all sort inside the minute).
export const H1_BIN_SPOT_PREFIX = 'h1bs:';
export const H1_BIN_PERP_PREFIX = 'h1bp:';
export const BIN_TRADES_PER_KEY = 2000;   // ~110 kB a key
export const H1_KEEP_MS = 7 * 24 * 3_600_000;   // default; H1_KEEP_DAYS in wrangler.toml
export const h1Key = (prefix, t) => `${prefix}${String(t).padStart(15, '0')}`;

export function h1Config(env) {
  return {
    on: env.H1_FEED === 'on',
    env: env.PARADEX_ENV || 'prod',
    market: env.MARKET || 'BTC-USD-PERP',
    binanceSymbol: env.BINANCE_SYMBOL || `${String(env.MARKET || 'BTC').split('-')[0]}USDT`,
    snapshotMs: Math.max(10, Number(env.SNAPSHOT_MS || 100)),
    depthUsd: Number(env.VAMP_DEPTH_USD || 25_000),
    book: env.PARADEX_BOOK_FEED || 'snapshot@15@50ms',
    keepMs: Math.max(1, Number(env.H1_KEEP_DAYS || 7)) * 24 * 3_600_000,   // how long saved rows and trades are kept
    // PR #115: Binance trades (spot + perp) recorded for the archive, kept a shorter time (the archive copies them hourly).
    binanceTrades: env.H1_BINANCE_TRADES === 'on',
    binanceKeepMs: Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS || 48)) * 3_600_000,
    // Paradex's Retail book (the app's, with RPI orders), on its own connection. "off" to drop it.
    retailBook: env.PARADEX_RETAIL_BOOK_FEED === 'off' ? null : env.PARADEX_RETAIL_BOOK_FEED || RETAIL_BOOK,
    // Binance perp through the dts-probe relay (PR #52): which container slot; "off" = not read.
    perpSlot: !env.PERP_RELAY_SLOT || env.PERP_RELAY_SLOT === 'off' ? null : env.PERP_RELAY_SLOT,
  };
}

// One minute of Binance trades as storage entries, BIN_TRADES_PER_KEY rows a key.
export function binanceTradeEntries(prefix, minute, rows) {
  const out = {};
  for (let i = 0, n = 0; i < rows.length; i += BIN_TRADES_PER_KEY, n++) {
    out[n ? `${h1Key(prefix, minute)}:${n}` : h1Key(prefix, minute)] = { cols: BIN_TRADE_COLS, rows: rows.slice(i, i + BIN_TRADES_PER_KEY) };
  }
  return out;
}

export class Observer {
  // save(entries): writes { key: value } to storage. getJwt: login token for our own orders, or null.
  // Timers are wrapped, never stored bare: Cloudflare refuses them called as methods (see socket.js).
  // onAlert(text, level): one alert when a feed goes stale or comes back (health.js, PR #59; level PR #108).
  // readState(): Paradex's system state ("ok", "cancel_only"...), read every 5 s (paradex-state.js, PR #61).
  constructor(cfg, { save, getJwt, fetchFn, relayFetch = null, onAlert = null, readState = null, now = () => Date.now(), setTimer, every = (f, ms) => setInterval(f, ms), stopEvery = (id) => clearInterval(id) } = {}) {
    Object.assign(this, { cfg, save, now, every, stopEvery });
    this.feed = new Feed({ market: cfg.market, binanceSymbol: cfg.binanceSymbol, depthUsd: cfg.depthUsd });
    if (cfg.binanceTrades) this.feed.recordBinanceTrades();
    this.rows = [];
    this.minute = null;
    // Dashboard (PR #63): the paper quotes once a second and the paper fills of the minute, saved with it.
    // quoteRow(t) and the fills are fed by attachMaker (maker.js) when step 2 runs in shadow.
    this.qrows = [];
    this.fills = [];
    this.orders = [];   // PR #66: paper orders that ended this minute (dashboard.js ORDER_COLS)
    this.marks = [];    // PR #66: fills with their 1 s and 10 s prices (MARK_COLS)
    this.actRow = null; // PR #66: the minute's activity counts (ACT_COLS), set by attachMaker
    this.quoteRow = null;
    this.lastQuoteSec = null;
    this.books = new Map();   // PR #94: extra paper books (name -> BookRecorder), saved under their own keys
    this.startedAt = now();
    this.sockets = [
      paradexSocket({ env: cfg.env, market: cfg.market, book: cfg.book, getJwt, fetchFn, now, setTimer,
        onData: (fam, data, at) => this.feed.onParadex(fam, data, at) }),
      // Public data only (no login): the Retail book, kept apart from the API one.
      ...(cfg.retailBook ? [paradexSocket({ env: cfg.env, market: cfg.market, fetchFn, now, setTimer, name: 'paradex retail book',
        // trades here too: on the main connection Paradex accepts the subscription but sent none
        // (2026-11-29, 5 min). Duplicates are dropped by id.
        // PR #61: the market summary too, as a heartbeat (about 1 a second): a still Retail book no longer
        // looks like a dead connection. Its data is left to the main connection.
        only: [`order_book.${cfg.market}.${cfg.retailBook}`, `trades.${cfg.market}`, `markets_summary.${cfg.market}`],
        onData: (fam, data, at) => { if (fam !== 'markets_summary') this.feed.onParadex(fam === 'order_book' ? 'order_book_retail' : fam, data, at); } })] : []),
      ...binanceSockets({ symbol: cfg.binanceSymbol, fetchFn, now, setTimer, onEvent: (e) => this.feed.onBinance(e) }),
      // Binance perp, through the relay (needs the PERP_RELAY link and a slot).
      ...(relayFetch && cfg.perpSlot ? [binancePerpSocket({ relayFetch, slot: cfg.perpSlot, symbol: cfg.binanceSymbol, now, setTimer, onEvent: (e) => this.feed.onBinance(e) })] : []),
    ];
    // PR #59: which feeds run, so health.js watches exactly those.
    const hasPerp = Boolean(relayFetch && cfg.perpSlot);
    // PR #61: Paradex's own state (releases every weekday ~04:30 UTC), when a way to read it is given.
    this.paradexState = readState ? new ParadexState({ read: readState, now, onAlert }) : null;
    const paradexSock = this.sockets[0], retailSock = cfg.retailBook ? this.sockets[1] : null;
    this.health = new FeedHealth({
      keys: ['paradex', ...(hasPerp ? ['perp'] : []), 'spot', ...(cfg.retailBook ? ['retail'] : [])],   // PR #64: no USDC/USDT feed
      lastAt: (k) => this.lastAt(k, paradexSock, retailSock), reference: (t) => this.feed.reference(t), onAlert, startedAt: this.startedAt,
      blockers: (t) => [this.paradexState?.blocking(t)],
      quiet: (t) => Boolean(this.paradexState?.inRelease(t)),
      inWindow: inReleaseWindow,
    });
  }

  // May the engine quote right now? (health.js) Step 2 asks this before every quote and pulls its quotes
  // when it says no. It can only stop quoting, never start a trade.
  quoteGate(t = this.now()) { return this.health.gate(t); }

  // When a feed last spoke, for health.js. Paradex (PR #61): any message on its connection once a book
  // has arrived, so a book that does not change on a live connection still counts as fresh.
  lastAt(k, paradexSock, retailSock) {
    const f = this.feed, max = (...a) => { const v = Math.max(...a.map((x) => x ?? -Infinity)); return Number.isFinite(v) ? v : null; };
    if (k === 'paradex') return f.lastAt('paradex') == null ? null : max(f.lastAt('paradex'), paradexSock?.stats.lastAt);
    if (k === 'retail') return f.lastAt('retail') == null ? null : max(f.lastAt('retail'), retailSock?.stats.lastAt);
    return f.lastAt(k);
  }

  start() {
    for (const s of this.sockets) s.start();
    this.timer = this.every(() => this.tick(), this.cfg.snapshotMs);
    return this;
  }

  // Every snapshotMs: one row. When the minute changes, the finished minute is saved.
  tick(t = this.now()) {
    // PR #59: drop any silent connection so it reconnects, then follow each feed's health.
    for (const s of this.sockets) { try { s.watch?.(t); } catch { /* a check never breaks the tick */ } }
    try { this.paradexState?.maybePoll(t); } catch { /* a read never breaks the tick */ }
    try { this.health.evaluate(t); } catch (e) { console.log(JSON.stringify({ event: 'h1.health_failed', error: String(e.message || e) })); }
    const t0 = t - (t % this.cfg.snapshotMs);
    const m = t0 - (t0 % 60_000);
    if (this.minute != null && m !== this.minute) this.flush();
    this.minute = m;
    if (this.feed.bbo || this.feed.binance) this.rows.push(this.feed.snapshot(t0));
    // Step 2 (PR #60): the shadow quoting loop (maker.js), when QUOTING = "shadow". Paper orders only.
    if (this.onTick) { try { this.onTick(t); } catch (e) { console.log(JSON.stringify({ event: 'maker.tick_failed', error: String(e.message || e) })); } }
    // Dashboard (PR #63): one paper-quote row a second.
    const sec = t0 - (t0 % 1000);
    if (this.quoteRow && sec !== this.lastQuoteSec) {
      this.lastQuoteSec = sec;
      try { this.qrows.push(this.quoteRow(sec)); } catch { /* the record never breaks the tick */ }
    }
    for (const b of this.books.values()) b.tick(t, sec);   // PR #94: the other paper books, same tick
  }

  // PR #94: one more paper book (e.g. 'rpi' = Pro + RPI), recorded beside the main one under its own keys.
  addBook(name) {
    let b = this.books.get(name);
    if (!b) this.books.set(name, (b = new BookRecorder(this, name)));
    return b;
  }
  book(name) { return !name || name === 'pro' ? this : this.books.get(name) || null; }

  // Dashboard (PR #63): one paper fill, [t, side, price, size, exit] (dashboard.js FILL_COLS).
  recordFill(row) { this.fills.push(row); this.live('fill', row); }
  recordOrder(row) { if (this.orders.length < 5000) this.orders.push(row); this.live('order', row); }
  // PR #66: the dashboard's live push (live-push.js) hears each fill and ended order at once.
  live(kind, row) { try { this.onRecord?.(kind, row); } catch { /* the push never breaks the record */ } }
  recordMark(row) { this.marks.push(row); }

  // The minute not saved yet, for the dashboard's live view.
  unsaved() {
    let act = null;
    try { act = this.actRow ? this.actRow(true) : null; } catch { /* the live view never breaks the engine */ }
    return { minute: this.minute, cols: SNAPSHOT_COLS, rows: this.rows, qrows: this.qrows, fills: this.fills, orders: this.orders, marks: this.marks, act };
  }

  flush() {
    const bin = this.feed.drainBinanceTrades();
    const rows = this.rows, trades = this.feed.trades.drain(), m = this.minute, qrows = this.qrows, fills = this.fills, orders = this.orders, marks = this.marks;
    let act = null;
    try { act = this.actRow ? this.actRow(false) : null; } catch { /* the record never breaks the save */ }
    this.rows = []; this.qrows = []; this.fills = []; this.orders = []; this.marks = [];
    const extra = [...this.books.values()].map((b) => b.drain());
    if (!this.save || m == null || (!rows.length && !trades.length && !qrows.length && !fills.length && !orders.length && !marks.length && !bin?.spot.length && !bin?.perp.length)) return null;
    const out = {};
    for (const x of extra) {
      try { Object.assign(out, dashboardEntries(m, rows, x.qrows, x.fills, this.cfg.snapshotMs, { orders: x.orders, marks: x.marks, act: x.act, prefixes: bookPrefixes(x.name) })); } catch (e) { console.log(JSON.stringify({ event: 'h1.book_save_failed', book: x.name, error: String(e.message || e) })); }
    }
    // Dashboard (PR #63): the minute's paper quotes and fills (h1q:) and its one-row summary (h1m:).
    try { Object.assign(out, dashboardEntries(m, rows, qrows, fills, this.cfg.snapshotMs, { orders, marks, act })); } catch (e) { console.log(JSON.stringify({ event: 'h1.dashboard_save_failed', error: String(e.message || e) })); }
    if (rows.length) out[h1Key(H1_SNAP_PREFIX, m)] = { cols: SNAPSHOT_COLS, everyMs: this.cfg.snapshotMs, rows };
    if (trades.length) out[h1Key(H1_TRADE_PREFIX, m)] = { cols: TRADE_COLS, rows: trades };
    if (bin) {
      Object.assign(out, binanceTradeEntries(H1_BIN_SPOT_PREFIX, m, bin.spot), binanceTradeEntries(H1_BIN_PERP_PREFIX, m, bin.perp));
      if (bin.dropped) console.log(JSON.stringify({ event: 'h1.binance_trades_dropped', minute: m, dropped: bin.dropped }));
    }
    return Promise.resolve()
      .then(() => this.save(out))
      .catch((e) => console.log(JSON.stringify({ event: 'h1.save_failed', error: String(e.message || e) })));
  }

  running() { return this.sockets.some((s) => s.state !== 'stopped'); }

  stop() { this.stopEvery(this.timer); for (const s of this.sockets) s.stop(); }

  // Who leads, over the last windowMs of recorded prices (default 10 minutes). The slow lead-lag and the
  // follow-through are also given over the last hour (hour: ...), for a steadier answer.
  leadLag({ windowMs = 10 * 60_000, stepMs = 5, maxLagMs = 300 } = {}) {
    const to = this.now(), from = to - windowMs, s = this.feed.series, h = to - 3_600_000;
    return {
      hour: {
        spanMs: Math.min(3_600_000, to - (s.binance.firstT() ?? to)),
        binanceVsRetail: leadLag(s.binance, s.paradexRetail, { from: h, to, stepMs: 100, maxLagMs: 3000 }),
        followRetail: followThrough(s.binance, s.paradexRetail, { from: h, to }),
        followFair: followThrough(s.binance, s.paradexFair, { from: h, to }),
      },
      binanceVsBbo: leadLag(s.binance, s.paradexBbo, { from, to, stepMs, maxLagMs }),
      binanceVsFair: leadLag(s.binance, s.paradexFair, { from, to, stepMs, maxLagMs }),
      binanceVsRetail: leadLag(s.binance, s.paradexRetail, { from, to, stepMs, maxLagMs }),
      // Coarser: 100 ms steps within ±3 s, for a Paradex that reacts a second or two later.
      slow: {
        binanceVsRetail: leadLag(s.binance, s.paradexRetail, { from, to, stepMs: 100, maxLagMs: 3000 }),
        binanceVsFair: leadLag(s.binance, s.paradexFair, { from, to, stepMs: 100, maxLagMs: 3000 }),
      },
      // How much of a Binance move Paradex makes at once, within 1, 2 and 5 s.
      follow: {
        retail: followThrough(s.binance, s.paradexRetail, { from, to }),
        fair: followThrough(s.binance, s.paradexFair, { from, to }),
      },
      bboVsFair: leadLag(s.paradexBbo, s.paradexFair, { from, to, stepMs, maxLagMs }),
      // Binance perp (through the relay) against spot and Paradex.
      perp: s.binancePerp.length ? {
        vsSpot: leadLag(s.binancePerp, s.binance, { from, to, stepMs, maxLagMs }),
        vsBbo: leadLag(s.binancePerp, s.paradexBbo, { from, to, stepMs, maxLagMs }),
        vsFair: leadLag(s.binancePerp, s.paradexFair, { from, to, stepMs, maxLagMs }),
        vsRetail: leadLag(s.binancePerp, s.paradexRetail, { from, to, stepMs, maxLagMs }),
      } : null,
    };
  }

  status() {
    const now = this.now();
    return {
      upMs: now - this.startedAt, snapshotMs: this.cfg.snapshotMs, depthUsd: this.cfg.depthUsd, rowsThisMinute: this.rows.length,
      sockets: this.sockets.map((s) => ({ name: s.name, state: s.state, ...s.stats })),
      ...this.feed.status(now),
      health: this.health.status(now),
      paradexState: this.paradexState?.view(now) || null,
    };
  }
}

// The API (Pro) and Retail spreads in bp: now, and p50/p99/max over the last hour and 24 h.
// API is the book our orders can trade against; Retail is the app's book, which can include RPI orders.
export function describeSpreads(sp) {
  if (!sp?.now && !sp?.hour?.api && !sp?.hour?.retail) return [];
  const f = (x) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(1));
  const row = (label, a, b, c, d) => `${label.padEnd(9)}${[a, b, c, d].map((x) => String(x).padStart(6)).join('')}`;
  const span = (ms) => (ms >= 3_600_000 - 60_000 ? `${(ms / 3_600_000).toFixed(ms < 36_000_000 ? 1 : 0)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);
  const lines = ['', row('Spread bp', 'now', 'p50', 'p99', 'max')];
  for (const [label, w] of [['1 h', sp.hour], ['24 h', sp.day]]) {
    if (!w || (!w.api && !w.retail)) continue;
    if (label === '24 h' && sp.hour && w.coveredMs <= sp.hour.coveredMs + 60_000) continue;   // same data as 1 h: skip
    lines.push(row(`API ${label}`, label === '1 h' ? f(sp.now?.api) : '', f(w.api?.p50), f(w.api?.p99), f(w.api?.max)));
    lines.push(row(`Ret ${label}`, label === '1 h' ? f(sp.now?.retail) : '', f(w.retail?.p50), f(w.retail?.p99), f(w.retail?.max)));
  }
  const h = sp.hour;
  if (h?.coveredMs > 0) {
    lines.push(`Data: last ${span(h.coveredMs)}${sp.day && sp.day.coveredMs > h.coveredMs + 60_000 ? ` (24 h table: ${span(sp.day.coveredMs)})` : ''}, 1 sample/s`);
  }
  if (h?.retailTighterPct != null) lines.push(`Retail tighter than API ${Math.round(h.retailTighterPct)}% of the time (1 h)`);
  lines.push('API = what our orders can trade. Ret = Retail, the app\'s book (can include RPI orders).');
  return lines;
}

// The REST check for /feed: both books read once over REST (GET /orderbook/{market}, and its
// /interactive view for Retail), so the live binary feed can be compared with an independent source.
// base: Paradex's REST address, e.g. https://api.prod.paradex.trade/v1. Each side: a summary or { error }.
export async function restBooks({ base, market, depthUsd, fetchFn = (u, i) => fetch(u, i), timeoutMs = 3000 }) {
  const one = async (path, read = (j) => bookSummary(lobFromRest(market, j), depthUsd)) => {
    try {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
      const res = await fetchFn(`${base}${path}`, { signal: ctl.signal, headers: { 'User-Agent': 'dts-bot (Cloudflare Workers)' } }).finally(() => clearTimeout(timer));
      const body = await res.text();
      if (!res.ok) return { error: `HTTP ${res.status}: ${body.slice(0, 80)}` };
      return read(JSON.parse(body));
    } catch (e) { return { error: String(e.message || e).slice(0, 80) }; }
  };
  const [api, retail, trades] = await Promise.all([one(`/orderbook/${market}?depth=15`), one(`/orderbook/${market}/interactive?depth=15`),
    one(`/trades?market=${market}&page_size=100`, restTrades)]);
  return { api, retail, trades };
}

// The last trades over REST (GET /trades, newest first): how many, over how long, the last one how long ago.
export function restTrades(j, now = Date.now()) {
  const t = (j?.results || []).map((x) => Number(x.created_at)).filter((x) => x > 0);
  if (!t.length) return { n: 0, spanMs: 0, lastAgoMs: null, error: 'none returned' };
  return { n: t.length, spanMs: now - Math.min(...t), lastAgoMs: now - Math.max(...t) };
}

// Saved rows as CSV, for offline analysis: one header line, then one line per 100 ms row.
// minutes: [{ cols, rows }] as saved under h1s:, oldest first. Columns may differ between minutes (an
// older minute has fewer): each minute's own columns are mapped onto the newest set, missing ones empty.
export function snapshotsCsv(minutes) {
  const cols = minutes.reduce((best, m) => ((m?.cols?.length || 0) > best.length ? m.cols : best), SNAPSHOT_COLS);
  const out = [cols.join(',')];
  for (const m of minutes) {
    const idx = cols.map((c) => (m.cols || []).indexOf(c));
    for (const r of m.rows || []) out.push(idx.map((i) => (i < 0 || r[i] == null ? '' : r[i])).join(','));
  }
  return out.join('\n') + '\n';
}

// Saved trades as CSV.
export function tradesCsv(minutes) {
  const out = [TRADE_COLS.join(',')];
  for (const m of minutes) for (const r of m.rows || []) out.push(tradeLine(r));
  return out.join('\n') + '\n';
}

// Our own work per book message (decode, book, fair price, spreads), measured offline with
// test/bench-feed.mjs: a Worker's clock does not move during pure computation, so it can't be timed live.
export const COMPUTE_US_PER_BOOK = 15;   // Node 22, 15 levels a side, 2026-11-29

// The latency budget for the market-making loop: how soon after a big player's move on Paradex we could
// have a cancel acknowledged, against the 300 ms delay on Retail orders. ping: pingParadex() (REST round
// trips to /system/time and Paradex's clock minus ours). One way Paradex -> us = age on arrival + clock
// offset, since the age is measured with Paradex's stamp against our clock. Read-only.
// "colo=ICN loc=KR" (from Cloudflare's trace page) -> "ICN (KR)": the data centre's airport code and country.
export function placeLabel(s) {
  const colo = /colo=([A-Z]{3})/.exec(String(s || ''))?.[1], loc = /loc=([A-Z]{2})/.exec(String(s || ''))?.[1];
  return colo ? `${colo}${loc ? ` (${loc})` : ''}` : null;
}

// /placeprobe's answer: one line per probe object, the best slots first. Read-only.
export function describePlaceProbe(rows, { region, engineSlot, controlSlot } = {}) {
  const ms = (x) => (x == null ? '?' : String(Math.round(x)));
  const line = (r) => `${r.kind.padEnd(11)}${`${r.hint} ~${r.slot}`.padEnd(11)}${(r.where || (r.error ? 'error' : '?')).padEnd(10)}${r.kind === 'engine' ? `${ms(r.rttMin)} ms to Paradex` : ''}`;
  const engines = rows.filter((r) => r.kind === 'engine').sort((a, b) => (a.rttMin ?? 1e9) - (b.rttMin ?? 1e9));
  const flags = rows.filter((r) => r.kind !== 'engine');
  const bestE = engines.find((r) => r.where);
  const sameColo = bestE ? flags.find((f) => f.where && f.where.slice(0, 3) === bestE.where.slice(0, 3)) : null;
  return [
    `Where would a new engine land? (read-only; now: ENGINE_REGION ${region || '-'}, slot ${engineSlot || '-'}, pause-flag slot ${controlSlot || '-'})`,
    'kind       hint/slot  place     round trip (best of 5)',
    ...engines.map(line),
    ...flags.map(line),
    bestE ? `Best engine: ${bestE.hint} slot ${bestE.slot}, ${bestE.where}, ${ms(bestE.rttMin)} ms.${sameColo ? ` Pause flag in the same place: ${sameColo.hint} slot ${sameColo.slot}.` : ' No pause flag landed there.'}` : 'No probe answered.',
    'Moving there is a separate PR, done while flat (the new pause flag starts paused).',
  ].join('\n');
}

// ctrl: Engine.controlPing() (reads of the pause flag, and where the engine and the Control object live).
export function describeLatency(st, ping, ctrl) {
  if (!ping) return [];
  const ms = (x) => (x == null || !Number.isFinite(x) ? '?' : `${Math.round(x)}`);
  const off = ping.clockOffset;
  const oneWay = (age) => (age != null && off != null ? Math.max(0, age + off) : null);
  const book = oneWay(st.ageMs?.book), bbo = oneWay(st.ageMs?.bbo);
  const rtt = ping.n ? ping.rttMedian : null;
  const row = (label, v, note = '') => `${label.padEnd(30)}${String(v).padStart(5)}${note ? `  ${note}` : ''}`;
  const total = book != null && rtt != null ? book + COMPUTE_US_PER_BOOK / 1000 + rtt : null;
  return [
    '',
    'Latency budget, ms (a cancel after a big player moves):',
    row('Paradex -> us, book (one way)', ms(book), `age ${ms(st.ageMs?.book)}, Paradex clock ${off >= 0 ? '+' : ''}${ms(off)}${ping.clockOffsetErr != null ? ` ±${ms(ping.clockOffsetErr)}` : ''}`),
    row('Paradex -> us, best bid/ask', ms(bbo)),
    row('our work per book update', (COMPUTE_US_PER_BOOK / 1000).toFixed(2), 'measured offline'),
    row('us -> Paradex -> us (REST)', ms(rtt), ping.n ? `best ${ms(ping.rttMin)}, ${ping.n} tries` : 'no answer'),
    row('= cancel answered after a move', ms(total), 'if a cancel takes one round trip'),
    row('Retail orders are delayed by', '300'),
    ...(ping.clockOffsetRange ? [`Paradex clock vs ours: ${ms(off)} ms from the fastest try (±${ms(ping.clockOffsetErr)}); all tries ${ms(ping.clockOffsetRange[0])} to ${ms(ping.clockOffsetRange[1])}. One-way figures move with it.`] : []),
    ...(ctrl ? [
      row('pause-flag check (Control)', ms(ctrl.n ? ctrl.median : null), ctrl.n ? `best ${ms(ctrl.min)}, ${ctrl.n} tries; before each new order, not a cancel` : 'no answer'),
      `Where: engine ${ctrl.engineWhere || '?'}, pause flag ${ctrl.controlWhere || '?'}, Paradex AWS Tokyo (Cloudflare airport codes; NRT/KIX = Japan).`,
    ] : []),
    `Placing a new order adds our signing, ~${SIGN_MS_OFFLINE} ms (measured offline); a cancel needs none.`,
    'Real order and cancel times: /latencytest.',
  ];
}

// Two lines for one book: levels, dollars and best price per side; the average price for depthUsd.
export function bookLines(label, b, depthUsd) {
  if (!b) return [];
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const k = (x) => (x == null || !Number.isFinite(x) ? '?' : x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1000)}k`);
  return [
    `${label}: ${b.bid.levels} bids ($${k(b.bid.usd)}) best ${n(b.bid.best)} · ${b.ask.levels} asks ($${k(b.ask.usd)}) best ${n(b.ask.best)}`,
    `  average price for $${k(depthUsd)}: selling ${n(b.bidVwap, 2)} · buying ${n(b.askVwap, 2)}`,
  ];
}

// The /feed answer in plain words. rest: the REST check ({ api, retail }: book summaries or { error }).
export function describeFeed(st, lags, rest, ping, ctrl) {
  if (!st) return 'H1 feed is off (H1_FEED is not "on" in wrangler.toml).';
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const bp = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${x.toFixed(1)} bp`);
  const ms = (x) => (x == null ? '?' : `${Math.round(x)} ms`);
  const k = (x) => (x == null || !Number.isFinite(x) ? '?' : x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1000)}k`);
  const sock = st.sockets.map((s) => `${s.state === 'open' ? '✅' : '❌'} ${s.name}: ${s.messages} msgs`
    + (s.drops ? `, reconnected ${s.drops}× (last: ${s.lastDrop || '?'})` : '')
    + (s.gaps ? `, longest quiet ${(s.gaps.maxMs / 1000).toFixed(1)} s (>1 s ${s.gaps.over1s}×, >3 s ${s.gaps.over3s}×, >15 s ${s.gaps.over15s}×)` : '')
    + (s.binary ? ` (${s.binary} binary: ${s.sbeDecoded || 0} read${s.sbeVersion != null ? `, format 1:${s.sbeVersion}` : ''}${s.sbeSkipped ? `, ${s.sbeSkipped} skipped` : ''}${s.sbeErrors ? `, ${s.sbeErrors} unreadable: ${s.sbeLastError}` : ''})` : '')
    // Frames per channel, so a channel that sends nothing shows as 0.
    + (s.subs ? `\n   · ${Object.keys(s.subs).map((ch) => `${ch.split('.')[0]} ${s.frames?.[ch.split('.')[0]] || 0}`).join(', ')}` : '')
    + Object.entries(s.subs || {}).filter(([, r]) => r !== 'ok').map(([ch, r]) => `\n   · ${ch}: ${r}`).join('')
    + (s.state !== 'open' && s.lastError ? `, ${s.lastError}` : '')
    + (s.errors?.length ? `, refused: ${s.errors.join('; ')}` : '')
    // Every address tried and its answer, when there was more than one or it was refused.
    + Object.entries(s.tried || {}).filter(([, r]) => r !== 'connected' || Object.keys(s.tried).length > 1)
      .map(([u, r]) => `\n   · ${u.replace(/^https:\/\//, '')} → ${r}`).join(''));
  const p = st.sockets[0] || {};
  const own = p.private ? `on (${st.ownOrders} resting, ${st.fills.length} recent fills)` : `off${p.authError ? ` (${p.authError})` : ' (no login)'}`;
  return [
    `H1 live feed (read-only), up ${Math.round(st.upMs / 60_000)} min, snapshot every ${st.snapshotMs} ms`,
    ...sock,
    `Own orders/fills: ${own}`,
    '',
    ...describeState(st.paradexState),
    ...describeHealth(st.health),
    ...(st.reference ? [`Reference price ${n(st.reference.price)} USD from ${st.reference.src === 'perp' ? 'Binance perp' : `Binance spot${st.reference.basisBps != null ? ` ${bp(st.reference.basisBps)} (last perp gap)` : ''}`}`] : []),
    '',
    `Paradex best ${n(st.bbo?.bid)} / ${n(st.bbo?.ask)}`,
    `Fair (VAMP, $${Math.round((st.depthUsd || 0) / 1000)}k a side) ${n(st.fair?.fair, 2)}${st.fair && !st.fair.filled ? ' (book thinner than the depth)' : ''}`,
    `Mark ${n(st.mark)} · Binance spot ${n(st.binanceUsd)} USD`,
    `Fair vs Binance ${bp(st.gapBps.fairVsBinance)} · fair vs mark ${bp(st.gapBps.fairVsMark)}`,
    ...(st.binancePerpUsd != null ? [`Binance perp ${n(st.binancePerpUsd)} USD · perp vs spot ${bp(st.gapBps.perpVsSpot)} · fair vs perp ${bp(st.gapBps.fairVsPerp)}`] : []),
    // The book behind the fair price, so a wide spread or a fair price outside it can be checked by eye.
    // Each book behind the prices, so a wide spread or a fair price outside it can be checked by eye.
    // API = what our Pro orders can trade. Retail = the app's book, which can include RPI orders.
    ...bookLines('API book', st.book, st.depthUsd),
    ...bookLines('Retail book', st.bookRetail, st.depthUsd),
    // The same books read over REST, independent of the binary decoder.
    ...(rest ? ['', 'REST check (same moment, not the live feed):',
      ...(rest.api?.error ? [`API book: ${rest.api.error}`] : bookLines('API book', rest.api, st.depthUsd)),
      ...(rest.retail?.error ? [`Retail book: ${rest.retail.error}`] : bookLines('Retail book', rest.retail, st.depthUsd)),
      ...(rest.trades ? [rest.trades.error ? `Trades: ${rest.trades.error}` : `Trades: ${rest.trades.n} in the last ${Math.round(rest.trades.spanMs / 1000)} s, last ${Math.round(rest.trades.lastAgoMs / 1000)} s ago`] : [])] : []),
    ...describeSpreads(st.spreads),
    ...(st.trades ? [`Paradex trades: ${st.trades.count}${st.trades.lastAgoMs != null ? `, last ${Math.round(st.trades.lastAgoMs / 1000)} s ago` : ''}`] : []),
    '',
    `Age on arrival: Paradex best ${ms(st.ageMs.bbo)}, book ${ms(st.ageMs.book)}, trades ${ms(st.ageMs.trades)}; Binance trades ${ms(st.ageMs.binanceTrades)}${st.ageMs.binancePerp != null ? `, Binance perp best ${ms(st.ageMs.binancePerp)}, trades ${ms(st.ageMs.binancePerpTrades)} (via relay${st.perpRelay ? ` ${st.perpRelay.slot}, ${st.perpRelay.where}` : ''})` : ''}`,
    // PR #72: on Binance, does a trade reach us before the best-price change that goes with it?
    ...(st.race ? ['', 'Trade vs best price on Binance (last hour, our arrival times):', describeRace('Spot', st.race.spot), describeRace('Perp (via relay)', st.race.perp)] : []),
    '',
    'Who leads (last 10 min, 5 ms steps):',
    describeLag('Binance spot', 'Paradex best', lags?.binanceVsBbo),
    describeLag('Binance spot', 'Paradex fair', lags?.binanceVsFair),
    describeLag('Binance spot', 'Paradex Retail mid', lags?.binanceVsRetail),
    describeLag('Paradex best', 'Paradex fair', lags?.bboVsFair),
    ...(lags?.perp ? [
      describeLag('Binance perp', 'Binance spot', lags.perp.vsSpot),
      describeLag('Binance perp', 'Paradex best', lags.perp.vsBbo),
      describeLag('Binance perp', 'Paradex fair', lags.perp.vsFair),
      describeLag('Binance perp', 'Paradex Retail mid', lags.perp.vsRetail)] : []),
    '',
    'Who leads (last 10 min, 100 ms steps, up to 3 s):',
    describeLag('Binance spot', 'Paradex Retail mid', lags?.slow?.binanceVsRetail),
    describeLag('Binance spot', 'Paradex fair', lags?.slow?.binanceVsFair),
    '',
    'Does Paradex follow Binance? (share of each Binance move, 100 ms steps)',
    describeFollow('Binance', 'Retail mid', lags?.follow?.retail),
    describeFollow('Binance', 'fair', lags?.follow?.fair),
    // The same over the last hour (once there is more than 10 minutes of data).
    ...(lags?.hour?.spanMs > 11 * 60_000 ? ['', `Last ${Math.round(lags.hour.spanMs / 60_000)} min (100 ms steps):`,
      describeLag('Binance spot', 'Paradex Retail mid', lags.hour.binanceVsRetail),
      describeFollow('Binance', 'Retail mid', lags.hour.followRetail),
      describeFollow('Binance', 'fair', lags.hour.followFair)] : []),
    '',
    ...describeLatency(st, ping, ctrl),
    '',
    'Ages include any clock difference between the exchanges and us. Lead-lag uses our clock only.',
  ].join('\n');
}

// PR #94: an extra paper book's record (the same fields attachMaker fills on the Observer for the main book).
// Its quotes, fills, ended orders and markouts are kept per minute and saved with the Observer's minute under the
// book's own keys (dashboard.js bookPrefixes), so the dashboard can show either book.
export class BookRecorder {
  constructor(obs, name) {
    Object.assign(this, { obs, name });
    this.qrows = []; this.fills = []; this.orders = []; this.marks = [];
    this.quoteRow = null; this.actRow = null; this.onTick = null; this.onRecord = null; this.lastQuoteSec = null;
  }
  tick(t, sec) {
    if (this.onTick) { try { this.onTick(t); } catch (e) { console.log(JSON.stringify({ event: 'maker.tick_failed', book: this.name, error: String(e.message || e) })); } }
    if (this.quoteRow && sec !== this.lastQuoteSec) {
      this.lastQuoteSec = sec;
      try { this.qrows.push(this.quoteRow(sec)); } catch { /* the record never breaks the tick */ }
    }
  }
  recordFill(row) { this.fills.push(row); this.live('fill', row); }
  recordOrder(row) { if (this.orders.length < 5000) this.orders.push(row); this.live('order', row); }
  live(kind, row) { try { this.onRecord?.(kind, row); } catch { /* the push never breaks the record */ } }
  recordMark(row) { this.marks.push(row); }
  get rows() { return this.obs.rows; }
  unsaved() {
    let act = null;
    try { act = this.actRow ? this.actRow(true) : null; } catch { /* the live view never breaks the engine */ }
    return { minute: this.obs.minute, cols: SNAPSHOT_COLS, rows: this.obs.rows, qrows: this.qrows, fills: this.fills, orders: this.orders, marks: this.marks, act };
  }
  drain() {
    let act = null;
    try { act = this.actRow ? this.actRow(false) : null; } catch { /* the record never breaks the save */ }
    const out = { name: this.name, qrows: this.qrows, fills: this.fills, orders: this.orders, marks: this.marks, act };
    this.qrows = []; this.fills = []; this.orders = []; this.marks = [];
    return out;
  }
}
