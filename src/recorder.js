// recorder.js: H1, the read-only recorder (was strategy.js; renamed in PR #118: the strategy is maker.js).
//
//   1. Listen to Paradex (book, best bid/ask, trades, mark; our own orders and fills when logged in)
//      and to Binance spot. Every message is stamped to the ms on arrival and kept in memory.
//   2. Compute the fair price (VAMP, our own orders left out) on every book update.
//   3. Every SNAPSHOT_MS (100 ms by default), take one snapshot row. Once a minute, save that
//      minute's rows and every Paradex trade of the minute.
//   4. On demand (/feed), measure who leads, Binance spot or Paradex, and by how many ms.
//
// It NEVER TRADES. Nothing here can place, change or cancel an order. The /feed text is in reports/feed.js.
import { MsgRates } from './msg-rates.js';
import { RelayWatch } from './relay-watch.js';
import { Feed, SNAPSHOT_COLS, BIN_TRADE_COLS, HL_BBO_COLS, CTX_COLS, bookSummary, lobFromRest } from './feed.js';
import { paradexSocket, RETAIL_BOOK } from './paradex-ws.js';
import { LoginWatch } from './login-watch.js';
import { binanceSockets, binancePerpSocket } from './binance-ws.js';
import { hyperliquidSocket } from './hyperliquid-ws.js';
import { binanceContext, relayRest } from './binance-rest.js';
import { leadLag, followThrough } from './leadlag.js';
import { FeedHealth, bookProblem } from './health.js';
import { ParadexState, inReleaseWindow } from './paradex-state.js';
import { dashboardEntries, bookPrefixes } from './dashboard.js';
import { TRADE_COLS, tradeLine } from './trades.js';
import { Ledger, ledgerPrefix, paradexOrderEvent, paradexFillEvent } from './ledger.js';
import { LOGS, LOG_PREFIX, LOG_COLS } from './logbook.js';
import { DepthRecorder } from './depth-rec.js';
import { ClockWatch, CLOCK_COLS } from './clock-watch.js';
import { BASES } from './paradex-client.js';
export const H1_SNAP_PREFIX = 'h1s:';    // one row per SNAPSHOT_MS, saved per minute
export const H1_TRADE_PREFIX = 'h1t:';   // every Paradex trade, saved per minute
// PR #116 (Thierry): every Binance trade of binanceSymbol, spot and perp, saved per minute (H1_BINANCE_TRADES = "on").
// A busy minute is split over several keys: h1bs:<minute>, h1bs:<minute>:1, :2 ... (all sort inside the minute).
export const H1_BIN_SPOT_PREFIX = 'h1bs:';
export const H1_BIN_PERP_PREFIX = 'h1bp:';
// PR #190 (Thierry): the Binance perp's best bid/ask, every one the relay delivers (HL_BBO_COLS), kept like the trades.
export const H1_BIN_PERP_BBO_PREFIX = 'h1pb:';
// Up to ~100 rows a second (~0.35 MB a minute): kept only 6 h here and on the desk (the archive copies each hour within
// ~20 minutes), not 48 h, so the two Durable Objects' storage grows by ~0.25 GB instead of ~2 GB. A code constant (the
// 128-setting limit); desk/src/recorder.js has the same number (tested).
export const PERP_BBO_KEEP_MS = 6 * 3_600_000;
// PR #167 (Thierry): Hyperliquid recorded like the Binance perp, and every perp venue's open interest and funding.
export const H1_HL_BBO_PREFIX = 'h1hb:';    // Hyperliquid best bid/ask at each change (HL_BBO_COLS)
export const H1_HL_TRADE_PREFIX = 'h1ht:';  // every Hyperliquid trade (BIN_TRADE_COLS)
export const H1_CTX_PREFIX = 'h1x:';        // open interest + funding, Binance perp, Hyperliquid, Paradex (CTX_COLS)
export const H1_CLOCK_PREFIX = 'h1k:';      // PR #195: each venue's clock vs ours, once a minute (clock-watch.js CLOCK_COLS)
export const VENUE_PREFIXES = [H1_HL_BBO_PREFIX, H1_HL_TRADE_PREFIX, H1_CTX_PREFIX, H1_CLOCK_PREFIX];   // kept like the Binance trades (48 h)
export const BIN_TRADES_PER_KEY = 2000;   // ~110 kB a key
export const LOG_ROWS_PER_KEY = 500;      // PR #122: technical log lines a key (at most ~1 MB)
// PR #195: the venue clock readers (clock-watch.js). Binance: through the relay's REST allow-list (/fapi/v1/time is on it); named slot only.
export function clockReaders({ relayFetch = null, slot = null, fetchFn = fetch, env = 'prod' } = {}) {
  const r = {};
  if (relayFetch && slot && slot !== 'auto') {
    r.binance = async () => { const x = await relayRest(relayFetch, '/fapi/v1/time', { slot }); return x.status === 200 ? x.json?.serverTime : null; };
  }
  r.paradex = async () => { const x = await fetchFn(`${BASES[env] || BASES.prod}/system/time`); return x.ok ? (await x.json())?.server_time : null; };
  return r;
}

export const CLOCK_WATCH = true;   // PR #195: false = the clock rows are not measured (rollback without a setting)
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
    // PR #116: Binance trades (spot + perp) recorded for the archive, kept a shorter time (the archive copies them hourly).
    binanceTrades: env.H1_BINANCE_TRADES === 'on',
    binanceKeepMs: Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS || 48)) * 3_600_000,
    // PR #124: Paradex's top 15 levels (Pro and Retail books) at each change, kept a shorter time (the archive copies them hourly).
    depth: env.H1_DEPTH === 'on',
    depthKeepMs: Math.max(2, Number(env.H1_DEPTH_KEEP_HOURS || 48)) * 3_600_000,
    // Paradex's Retail book (the app's, with RPI orders), on its own connection. "off" to drop it.
    retailBook: env.PARADEX_RETAIL_BOOK_FEED === 'off' ? null : env.PARADEX_RETAIL_BOOK_FEED || RETAIL_BOOK,
    // Binance perp through the dts-probe relay (PR #52): which container slot; "off" = not read.
    perpSlot: !env.PERP_RELAY_SLOT || env.PERP_RELAY_SLOT === 'off' ? null : env.PERP_RELAY_SLOT,
    // PR #167: Hyperliquid BTC perp straight from Cloudflare (best bid/ask, trades, open interest, funding): recorded for
    // the archive and the backup price when the Binance perp is silent. "off" = not connected.
    hyperliquid: env.H1_HYPERLIQUID === 'on',
    spotBook: env.SPOT_BOOK === 'light' ? 'light' : 'live',   // PR #182 (wrangler.toml sets light; unset = every change)
    hlCoin: env.HL_COIN || String(env.MARKET || 'BTC').split('-')[0],
    // PR #167: the Binance perp's open interest and funding, read through the relay every N s (0 = never). Binance has
    // no WebSocket for open interest. Only with the relay (its slot is named, so no other container is woken).
    binanceCtxMs: Math.max(0, Number(env.BINANCE_CONTEXT_S ?? 10)) * 1000,
  };
}

// One minute of Binance trades as storage entries, BIN_TRADES_PER_KEY rows a key.
export function binanceTradeEntries(prefix, minute, rows, cols = BIN_TRADE_COLS) {
  const out = {};
  for (let i = 0, n = 0; i < rows.length; i += BIN_TRADES_PER_KEY, n++) {
    out[n ? `${h1Key(prefix, minute)}:${n}` : h1Key(prefix, minute)] = { cols, rows: rows.slice(i, i + BIN_TRADES_PER_KEY) };
  }
  return out;
}

// PR #167: one minute of Hyperliquid rows and venue context rows as storage entries (same split as the Binance trades).
export function venueEntries(minute, v) {
  if (!v) return {};
  return { ...binanceTradeEntries(H1_HL_BBO_PREFIX, minute, v.hlBbo, HL_BBO_COLS), ...binanceTradeEntries(H1_HL_TRADE_PREFIX, minute, v.hlTrades),
    ...binanceTradeEntries(H1_CTX_PREFIX, minute, v.ctx, CTX_COLS), ...binanceTradeEntries(H1_CLOCK_PREFIX, minute, v.clock || [], CLOCK_COLS) };
}

export class Observer {
  // save(entries): writes { key: value } to storage. getJwt: login token for our own orders, or null.
  // Timers are wrapped, never stored bare: Cloudflare refuses them called as methods (see socket.js).
  // onAlert(text, level): one alert when a feed goes stale or comes back (health.js, PR #59; level PR #108).
  // readState(): Paradex's system state ("ok", "cancel_only"...), read every 5 s (paradex-state.js, PR #61).
  constructor(cfg, { save, getJwt, fetchFn, relayFetch = null, onAlert = null, readState = null, onIncident = null, onPlace = null, now = () => Date.now(), setTimer, every = (f, ms) => setInterval(f, ms), stopEvery = (id) => clearInterval(id) } = {}) {
    Object.assign(this, { cfg, save, now, every, stopEvery });
    this.feed = new Feed({ market: cfg.market, binanceSymbol: cfg.binanceSymbol, depthUsd: cfg.depthUsd });
    if (cfg.binanceTrades) this.feed.recordBinanceTrades();
    if (cfg.depth) this.feed.depthRec = new DepthRecorder();   // PR #124
    if (cfg.hyperliquid || (relayFetch && cfg.perpSlot && cfg.binanceCtxMs)) this.feed.recordVenues();   // PR #167
    this.relayFetch = relayFetch; this.ctxNextAt = 0; this.ctxBusy = false;
    // PR #195: each venue's clock vs ours, once a minute in the background (clock-watch.js), recorded with the venues.
    // CLOCK_WATCH is a code switch (the 128-setting limit): false = never measured.
    this.clock = CLOCK_WATCH && this.feed.venueRec ? new ClockWatch({
      readers: clockReaders({ relayFetch, slot: cfg.perpSlot, fetchFn, env: cfg.env }), stamps: this.feed.stamps, now,
      ages: () => ({ binance: this.feed.age.binancePerp.median, paradex: this.feed.age.bbo.median, hyperliquid: this.feed.age.hl.median }),
      keep: (row) => this.feed.keepClock(row) }) : null;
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
    // PR #122: exchange-style records per account (ledger.js): 'paradex' (our real account, from its private
    // channels) and one per paper book (plugged in by the engine). Saved with the minute under h1r:<name>:.
    this.ledgers = new Map();
    this.books = new Map();   // PR #94: extra paper books (name -> BookRecorder), saved under their own keys
    this.runners = new Set(); // PR #130: strategy slots (runner.js attachRunner), each a tick function; paper only
    this.startedAt = now();
    this.msgRates = new MsgRates();   // PR #172: messages a second per feed (cost)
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
      ...binanceSockets({ symbol: cfg.binanceSymbol, spotBook: cfg.spotBook, fetchFn, now, setTimer, onEvent: (e) => this.feed.onBinance(e) }),
      // Binance perp, through the relay (needs the PERP_RELAY link and a slot).
      // PR #161: the relay's health note (every 30 s) goes to the relay watch, not to the market feed.
      ...(relayFetch && cfg.perpSlot ? [binancePerpSocket({ relayFetch, slot: cfg.perpSlot, symbol: cfg.binanceSymbol, now, setTimer,
        // PR #176: the relay's city (hello + health note) also goes to the place watch (place-watch.js).
        onEvent: (e) => {
          if (e.kind === 'perpRelay' || e.kind === 'perpRelayHealth') onPlace?.('relay', e);
          if (e.kind === 'perpRelayHealth') this.relayWatch.see(e); else this.feed.onBinance(e);
        } })] : []),
      // PR #167: Hyperliquid, public data straight from Cloudflare (no relay), on its own connection.
      ...(cfg.hyperliquid ? [hyperliquidSocket({ coin: cfg.hlCoin, fetchFn, now, setTimer, onEvent: (e) => (e.kind === 'hlPong' ? onPlace?.('hyperliquid', e) : this.feed.onHyperliquid(e)) })] : []),   // PR #176: pong = round trip
    ];
    // PR #153 (black box, blackbox.js): each connection reports drops, failed connects, reconnects and long silences,
    // with how old the first message was by the exchange's own clock. Off the trading path (after each message).
    if (onIncident) for (const s of this.sockets) s.report = (kind, d) => onIncident(kind, { feed: s.name, ...d, ...(kind === 'reconnect' || kind === 'quiet' ? { ageMs: this.feed.lastAgeFor(s.name) } : {}) });
    // PR #59: which feeds run, so health.js watches exactly those.
    const hasPerp = Boolean(relayFetch && cfg.perpSlot);
    // PR #61: Paradex's own state (releases every weekday ~04:30 UTC), when a way to read it is given.
    this.paradexState = readState ? new ParadexState({ read: readState, now, onAlert }) : null;
    // PR #161: the Binance perp relay's own health (relay-watch.js): WARNING when it struggles, INFO when fine again.
    this.relayWatch = new RelayWatch({ alert: onAlert ? (level, text) => onAlert(text, level) : null, note: onIncident });
    const paradexSock = this.sockets[0], retailSock = cfg.retailBook ? this.sockets[1] : null;
    // PR #228: one WARNING if the main Paradex connection runs without its login (slower market summary since 17 Dec).
    this.loginWatch = new LoginWatch({ expected: Boolean(getJwt), alert: onAlert ? (level, text) => onAlert(text, level) : null });
    this.health = new FeedHealth({
      keys: ['paradex', ...(hasPerp ? ['perp'] : []), ...(cfg.hyperliquid ? ['hl'] : []), 'spot', ...(cfg.retailBook ? ['retail'] : [])],   // PR #64: no USDC/USDT feed; PR #167: + Hyperliquid
      lastAt: (k) => this.lastAt(k, paradexSock, retailSock), reference: (t) => this.feed.reference(t), onAlert, startedAt: this.startedAt,
      blockers: (t) => [this.paradexState?.blocking(t), this.bookBlocker(t)],   // PR #205: + a wrong-looking API book
      quiet: (t) => Boolean(this.paradexState?.inRelease(t)),
      inWindow: inReleaseWindow,
    });
  }

  // PR #167: every binanceCtxMs, the Binance perp's open interest and funding through the relay, in the background (never
  // awaited by the tick; one read at a time). Named slot, so the relay already running answers (no other container woken).
  maybeReadBinanceContext(t) {
    const cfg = this.cfg;
    if (!this.relayFetch || !cfg.perpSlot || !cfg.binanceCtxMs || this.ctxBusy || t < this.ctxNextAt) return;
    this.ctxBusy = true; this.ctxNextAt = t + cfg.binanceCtxMs;
    binanceContext(this.relayFetch, cfg.binanceSymbol, { slot: cfg.perpSlot, now: this.now })
      .then((c) => { if (c) this.feed.onBinanceContext(c); })
      .catch(() => { /* the next read tries again; the archive simply has a gap */ })
      .finally(() => { this.ctxBusy = false; });
  }

  // PR #205: the API book's own check (health.js bookProblem), only once Paradex has sent a book: before that the
  // stale rule already holds the gate shut, with its own clearer reason.
  bookBlocker() {
    const lob = this.feed?.lob;
    if (!lob || lob.receivedAt == null) return null;
    const b = lob.best();
    return bookProblem(b.bid, b.ask);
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
    try { this.loginWatch.check(t, this.sockets[0]); } catch { /* a check never breaks the tick */ }
    try { this.msgRates.maybeSample(t, Object.fromEntries(this.sockets.map((s) => [s.name, s.stats?.messages || 0]))); } catch { /* counting never breaks the tick */ }
    this.maybeReadBinanceContext(t);
    try { this.clock?.maybeRun(t); } catch { /* a clock read never breaks the tick */ }   // PR #195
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
    // PR #130: the strategy slots (slots.js), after the books. A failing slot never breaks the tick.
    for (const f of this.runners) { try { f(t); } catch (e) { console.log(JSON.stringify({ event: 'slot.tick_failed', error: String(e.message || e) })); } }
  }

  // PR #94: one more paper book (e.g. 'rpi' = Pro + RPI), recorded beside the main one under its own keys.
  // PR #122: the ledger of one account (created on first use).
  ledger(name) {
    let l = this.ledgers.get(name);
    if (!l) {
      this.ledgers.set(name, (l = new Ledger(name)));
      if (name === 'paradex') {
        this.feed.orderListeners.add((d, at) => { const e = paradexOrderEvent(d, at); if (e) l.order(e); });
        this.feed.fillListeners.add((d, at) => { const e = paradexFillEvent(d, at); if (e) l.fill(e); });
      }
    }
    return l;
  }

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
    const ven = this.feed.drainVenues();   // PR #167
    const rows = this.rows, trades = this.feed.trades.drain(), m = this.minute, qrows = this.qrows, fills = this.fills, orders = this.orders, marks = this.marks;
    let act = null;
    try { act = this.actRow ? this.actRow(false) : null; } catch { /* the record never breaks the save */ }
    this.rows = []; this.qrows = []; this.fills = []; this.orders = []; this.marks = [];
    const extra = [...this.books.values()].map((b) => b.drain());
    // PR #122: the exchange-style records and the technical log of the minute.
    const ledgerOut = {};
    const mark = this.feed.summary?.mark;
    for (const [name, l] of this.ledgers) { try { ledgerOut[name] = l.drain(m == null ? null : m + 60_000 - 1, mark); } catch (e) { console.log(JSON.stringify({ event: 'h1.ledger_failed', book: name, error: String(e.message || e) })); } }
    const logs = LOGS.engineHere ? LOGS.drain() : { rows: [], dropped: 0 };
    const depth = m != null && this.feed.depthRec ? this.feed.depthRec.entries(m, h1Key) : {};   // PR #124
    if (!this.save || m == null || (!rows.length && !trades.length && !qrows.length && !fills.length && !orders.length && !marks.length && !bin?.spot.length && !bin?.perp.length && !bin?.perpBbo?.length && !ven?.hlBbo.length && !ven?.hlTrades.length && !ven?.ctx.length && !ven?.clock?.length)) return null;
    const out = {};
    for (const [name, x] of Object.entries(ledgerOut)) out[h1Key(ledgerPrefix(name), m)] = x;
    Object.assign(out, depth);
    // At most LOG_ROWS_PER_KEY lines a key (h1e:<minute>, then :1, :2 ... like the Binance trades), so a key stays small.
    for (let i = 0, n = 0; i < logs.rows.length; i += LOG_ROWS_PER_KEY, n++) {
      out[n ? `${h1Key(LOG_PREFIX, m)}:${n}` : h1Key(LOG_PREFIX, m)] = { cols: LOG_COLS, rows: logs.rows.slice(i, i + LOG_ROWS_PER_KEY), ...(n === 0 && logs.dropped ? { dropped: logs.dropped } : {}) };
    }
    for (const x of extra) {
      try { Object.assign(out, dashboardEntries(m, rows, x.qrows, x.fills, this.cfg.snapshotMs, { orders: x.orders, marks: x.marks, act: x.act, prefixes: bookPrefixes(x.name) })); } catch (e) { console.log(JSON.stringify({ event: 'h1.book_save_failed', book: x.name, error: String(e.message || e) })); }
    }
    // Dashboard (PR #63): the minute's paper quotes and fills (h1q:) and its one-row summary (h1m:).
    try { Object.assign(out, dashboardEntries(m, rows, qrows, fills, this.cfg.snapshotMs, { orders, marks, act })); } catch (e) { console.log(JSON.stringify({ event: 'h1.dashboard_save_failed', error: String(e.message || e) })); }
    if (rows.length) out[h1Key(H1_SNAP_PREFIX, m)] = { cols: SNAPSHOT_COLS, everyMs: this.cfg.snapshotMs, rows };
    if (trades.length) out[h1Key(H1_TRADE_PREFIX, m)] = { cols: TRADE_COLS, rows: trades };
    if (bin) {
      Object.assign(out, binanceTradeEntries(H1_BIN_SPOT_PREFIX, m, bin.spot), binanceTradeEntries(H1_BIN_PERP_PREFIX, m, bin.perp),
        binanceTradeEntries(H1_BIN_PERP_BBO_PREFIX, m, bin.perpBbo || [], HL_BBO_COLS));   // PR #190
      if (bin.dropped) console.log(JSON.stringify({ event: 'h1.binance_trades_dropped', minute: m, dropped: bin.dropped }));
    }
    if (ven) {
      Object.assign(out, venueEntries(m, ven));
      if (ven.dropped) console.log(JSON.stringify({ event: 'h1.venue_rows_dropped', minute: m, dropped: ven.dropped }));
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
      msgRates: this.msgRates.rates(),
      ...this.feed.status(now),
      health: this.health.status(now),
      paradexState: this.paradexState?.view(now) || null,
    };
  }
}

// The API (Pro) and Retail spreads in bp: now, and p50/p99/max over the last hour and 24 h.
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
