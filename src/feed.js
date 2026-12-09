// feed.js: everything the engine knows about the market right now, in memory.
// Paradex (book, best bid/ask, trades, mark, our own orders and fills) and Binance spot arrive here,
// each stamped with our clock in ms on arrival. From them: the fair price (VAMP, our own orders left
// out) and the price series used to measure who leads. Read-only: no orders.
import { StampCounter } from './clock-watch.js';   // PR #194
import { Lob } from './lob.js';
import { Trades } from './trades.js';
import { ReadOnlyOms } from './oms.js';
import { Series } from './leadlag.js';
import { FEEDS } from './health.js';
import { TradeBookRace } from './race.js';
import { nextBasis, pickReference } from './market-view.js';

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// How old each feed's messages are when they arrive (our clock minus the exchange's own stamp, ms).
// It includes any difference between the two clocks, so read it as "about".
// Spread in bp of one best bid/ask: (ask - bid) / mid. Null when a side is missing.
export const spreadBps = (b) => (b && b.bid > 0 && b.ask > 0 ? ((b.ask - b.bid) / ((b.ask + b.bid) / 2)) * 10_000 : null);

// The API (Pro) and Retail (interactive) spreads Paradex sends in each book message, sampled once a
// second for keepMs (24 h), so their p50/p99/max can be read over the last hour or day.
// API = the book our orders can trade against. Retail = the app's book, which can include RPI orders.
export class SpreadLog {
  constructor({ keepMs = 24 * 3_600_000, everyMs = 1000 } = {}) { Object.assign(this, { keepMs, everyMs }); this.t = []; this.api = []; this.retail = []; this.last = -Infinity; }
  add(t, api, retail) {
    if (t - this.last < this.everyMs || (api == null && retail == null)) return false;
    this.last = t; this.t.push(t); this.api.push(api); this.retail.push(retail);
    if (this.t[0] < t - this.keepMs) {               // drop the old ones in one go
      let i = 0; while (i < this.t.length && this.t[i] < t - this.keepMs) i++;
      for (const a of [this.t, this.api, this.retail]) a.splice(0, i);
    }
    return true;
  }
  // p50/p99/max of each over the last windowMs, how much of it is covered, and how often Retail is tighter.
  stats(now, windowMs) {
    let i = this.t.length; while (i > 0 && this.t[i - 1] >= now - windowMs) i--;
    const pick = (a) => a.slice(i).filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
    const q = (s) => (s.length ? { p50: s[Math.min(s.length - 1, Math.floor(s.length * 0.5))], p99: s[Math.min(s.length - 1, Math.floor(s.length * 0.99))], max: s[s.length - 1], n: s.length } : null);
    let both = 0, tighter = 0;
    for (let k = i; k < this.t.length; k++) if (this.api[k] != null && this.retail[k] != null) { both++; if (this.retail[k] < this.api[k] - 1e-9) tighter++; }
    return { api: q(pick(this.api)), retail: q(pick(this.retail)), coveredMs: i < this.t.length ? now - this.t[i] : 0,
      retailTighterPct: both ? (100 * tighter) / both : null };
  }
}

// One book in a few numbers: levels, dollars and best price per side, and the average price to sell
// or buy depthUsd (each side's VWAP). Used for the live books and for the REST check in /feed.
export function bookSummary(lob, depthUsd, own = []) {
  const side = (k) => {
    const lv = lob.levels(k, own);
    return { levels: lv.length, usd: lv.reduce((a, [p, q]) => a + p * q, 0), best: lv[0]?.[0] ?? null };
  };
  const v = lob.vamp({ depthUsd, own });
  return { bid: side('BUY'), ask: side('SELL'), bidVwap: v?.bidVwap ?? null, askVwap: v?.askVwap ?? null };
}

// A REST order book ({ bids: [[price, size], ...], asks: [...] }) as a Lob.
export function lobFromRest(market, ob, at = 0) {
  const lob = new Lob(market);
  const lv = (rows, side) => (rows || []).map(([price, size]) => ({ side, price: Number(price), size: Number(size) }));
  lob.apply({ update_type: 's', inserts: [...lv(ob?.bids, 'BUY'), ...lv(ob?.asks, 'SELL')], last_updated_at: ob?.last_updated_at }, at);
  return lob;
}

// PR #129: the perp-spot gap and the reference rule live in market-view.js, shared with /replay.

class Age {
  constructor(n = 500) { this.a = []; this.n = n; }
  add(ms) { if (Number.isFinite(ms)) { this.a.push(ms); if (this.a.length > this.n) this.a.shift(); } }
  get median() { return median(this.a); }
  get last() { return this.a.length ? this.a[this.a.length - 1] : null; }
}

// Binance trades kept per minute and market at most (a calm minute has ~1,000; beyond this they are counted, not kept).
export const BIN_TRADES_MAX_PER_MIN = 100_000;
export const BIN_TRADE_COLS = ['t', 'at', 'price', 'size', 'side', 'id'];   // t = Binance trade time, at = our arrival; side +1 buy / -1 sell (taker)
// PR #167 (Thierry): Hyperliquid recorded like the Binance perp. Its trades use BIN_TRADE_COLS (t = Hyperliquid's time,
// id = its tid). Its best bid/ask is kept at every change (Hyperliquid sends it at most once a block).
export const HL_BBO_COLS = ['t', 'at', 'bid', 'ask', 'bidSize', 'askSize'];
// PR #167: open interest and funding of every perp venue we hear (venue = binance, hyperliquid, paradex), one row when
// something changed, at most one a second per venue. t = the venue's own time (our arrival when it gives none);
// openInterest in BTC; funding = the venue's rate per its own period (Hyperliquid 1 h, Binance and Paradex 8 h);
// funding8h = scaled to 8 h so venues compare; mark and index (Hyperliquid: its oracle); premium = mark / index - 1
// (Hyperliquid's own premium when it sends one).
export const CTX_COLS = ['venue', 't', 'at', 'openInterest', 'funding', 'funding8h', 'mark', 'index', 'premium'];
export const CTX_EVERY_MS = 1000;
export const HL_ROWS_MAX_PER_MIN = 50_000;   // per list; beyond, counted, not kept (a busy Hyperliquid minute has ~1,000)

export class Feed {
  constructor({ market, binanceSymbol = 'BTCUSDT', depthUsd = 25_000, seriesCap = 200_000 }) {
    Object.assign(this, { market, binanceSymbol, depthUsd });
    this.lob = new Lob(market);           // the API book: what our Pro orders can trade against
    this.lobRetail = new Lob(market);     // the Retail (interactive) book: the app's, with RPI orders
    this.trades = new Trades();
    this.oms = new ReadOnlyOms();
    this.bbo = null;        // Paradex best bid/ask, from the bbo channel
    this.summary = null;    // Paradex mark, index, funding
    this.binance = null;    // Binance spot BTCUSDT best bid/ask
    this.perpRelay = null;     // which relay slot and city the perp comes through (PR #58)
    this.binancePerp = null;   // Binance perp (USDT-M) BTCUSDT best bid/ask, through the relay (PR #52)
    // PR #67: Binance perp market buys and market sells (BTC) since the last 100 ms row, saved in each row
    // (perpBuy, perpSell) so order flow over any window (1 s, 1 min) can be computed afterwards (flow.js).
    this.perpFlow = { buy: 0, sell: 0 };
    // PR #167: Hyperliquid BTC perp (hyperliquid-ws.js): best bid/ask, the asset context (mark, oracle, funding, open
    // interest), when any of its market messages last arrived, and the smoothed Binance perp / Hyperliquid gap.
    this.hl = null; this.hlCtx = null; this.hlHeardAt = null; this.hlGap = null;
    this.hlTradeListeners = new Set();   // fn(trade) with trade = { t, at, px, sz, side, id } (the Propr paper test)
    this.venueRec = null;   // PR #167: what is kept for the archive (recordVenues), null = nothing
    this.stamps = new StampCounter();   // PR #194: arrival stamps shared by a burst, per venue (clock-watch.js)
    this.usdc = null;       // unused since PR #64 (1 USD = 1 USDT = 1 USDC): kept only if a USDC stream is ever re-added
    this.counts = {};       // messages per feed
    this.fillListeners = new Set();    // PR #122: fn(fill, at) for each of our fills (the real account's ledger)
    this.orderListeners = new Set();   // fn(order, at) for each update on our orders feed (the latency test listens)
    // Step 2 (PR #60): the quoting loop hears each new Paradex trade and each new Binance price at once,
    // instead of waiting for the next 100 ms tick (fast cancels, paper fills).
    this.tradeListeners = new Set();   // fn(trade) with trade = { t, at, px, sz, side, id }
    this.refListeners = new Set();     // fn(at) after each Binance spot or perp best bid/ask
    this.spreads = new SpreadLog();
    this.age = { bbo: new Age(), book: new Age(), trades: new Age(), binanceTrades: new Age(), binancePerp: new Age(), binancePerpTrades: new Age(), hl: new Age(), hlTrades: new Age() };
    // PR #72: on Binance, does a trade or its best-price change reach us first? (race.js)
    this.race = { spot: new TradeBookRace(), perp: new TradeBookRace() };
    // Price series for lead-lag: one point per change, our arrival time.
    this.series = { binance: new Series(seriesCap), binancePerp: new Series(seriesCap), paradexBbo: new Series(seriesCap), paradexFair: new Series(seriesCap), paradexRetail: new Series(seriesCap), hl: new Series(seriesCap) };
  }

  count(k) { this.counts[k] = (this.counts[k] || 0) + 1; }

  // Listen to our own order updates; returns the function that stops listening.
  listenOrders(fn) { this.orderListeners.add(fn); return () => this.orderListeners.delete(fn); }

  // PR #153 (black box): how old the newest message of one connection was on arrival (ms, by the exchange's clock), or
  // null when that feed carries no exchange time. name: the Socket's name (paradex-ws.js, binance-ws.js).
  lastAgeFor(name) {
    const n = String(name || ''), a = this.age;
    if (n === 'paradex') return a.bbo.last ?? a.book.last;
    if (n.startsWith('paradex')) return a.trades.last;
    if (n.startsWith('binance perp')) return a.binancePerp.last ?? a.binancePerpTrades.last;
    if (n.startsWith('hyperliquid')) return a.hl.last ?? a.hlTrades.last;
    if (/trade/i.test(n)) return a.binanceTrades.last;
    return null;
  }

  // One Paradex message (family = bbo, order_book, trades, markets_summary, orders, fills).
  onParadex(family, d, at) {
    this.count(family);
    if (!d) return;
    if (family === 'bbo') {
      this.bbo = { bid: Number(d.bid), ask: Number(d.ask), bidSize: Number(d.bid_size), askSize: Number(d.ask_size), t: Number(d.last_updated_at) || null, at };
      this.age.bbo.add(at - this.bbo.t);
      this.stamps.see('paradex', at);   // PR #194
      if (this.bbo.bid > 0 && this.bbo.ask > 0) this.series.paradexBbo.push(at, (this.bbo.bid + this.bbo.ask) / 2);
    } else if (family === 'order_book') {
      this.lob.apply(d, at);
      this.keepBest(d, at);
      this.age.book.add(at - this.lob.updatedAt);
      const f = this.fair();
      if (f) this.series.paradexFair.push(at, f.fair);
      const sp = this.spreadsNow(at); this.spreads.add(at, sp.api, sp.retail);
      this.sizeDepth('api', this.lob, at);
    } else if (family === 'order_book_retail') {
      this.lobRetail.apply(d, at);
      this.keepBest(d, at);
      const rb = this.lobRetail.best();
      if (rb.bid > 0 && rb.ask > 0) this.series.paradexRetail.push(at, (rb.bid + rb.ask) / 2);
      const sp = this.spreadsNow(at); this.spreads.add(at, sp.api, sp.retail);
      this.sizeDepth('retail', this.lobRetail, at);
    } else if (family === 'trades') {
      const tr = this.trades.onTrade(d, at);
      if (tr) {
        this.tradesKept = (this.tradesKept || 0) + 1; this.age.trades.add(at - tr.t);
        for (const fn of this.tradeListeners) { try { fn(tr); } catch { /* a listener never breaks the feed */ } }
      }
    } else if (family === 'markets_summary') {
      this.summary = { mark: Number(d.mark_price), index: Number(d.underlying_price), last: Number(d.last_traded_price), funding: Number(d.funding_rate), oi: Number(d.open_interest), t: Number(d.created_at) || null, at };
      // PR #167: Paradex's open interest and funding beside the other venues' (funding_rate taken as per 8 h: UNVERIFIED).
      if (this.venueRec) this.keepContext('paradex', { t: this.summary.t ?? at, at, openInterest: this.summary.oi, funding: this.summary.funding, hours: 8, mark: this.summary.mark, index: this.summary.index });
    } else if (family === 'orders') {
      this.oms.onOrder(d, at);
      for (const fn of this.orderListeners) { try { fn(d, at); } catch { /* a listener never breaks the feed */ } }
    } else if (family === 'fills') {
      this.oms.onFill(d, at);
      for (const fn of this.fillListeners) { try { fn(d, at); } catch { /* a listener never breaks the feed */ } }
    }
  }

  // PR #119: the 1-hour depth size test (depth-size.js), read-only, after the book and fair price are done.
  // Off unless the engine plugs a DepthSizer in (this.depthSize); it never breaks the feed.
  sizeDepth(book, lob, at) {
    // PR #124: the top 15 levels at each change, recorded for the archive (depth-rec.js), when plugged in.
    if (this.depthRec) { try { this.depthRec.onBook(book, lob, at); } catch { /* a record never breaks the feed */ } }
    if (!this.depthSize) return;
    try { this.depthSize.onBook(book, lob, at); } catch { /* a measurement never breaks the feed */ }
  }

  // Paradex's own best prices, when a book message carries them (null on the plain snapshot feed).
  keepBest(d, at) {
    const has = (b) => b && (b.bid != null || b.ask != null);
    if (!has(d.best_interactive) && !has(d.best_api)) return;
    this.bookBest = { interactive: has(d.best_interactive) ? d.best_interactive : this.bookBest?.interactive, api: has(d.best_api) ? d.best_api : this.bookBest?.api, at };
  }

  // API and Retail spreads in bp, from the top of each book. A book not heard from in 5 s counts as missing.
  spreadsNow(now) {
    const fresh = (lob) => lob.receivedAt != null && now - lob.receivedAt <= 5000;
    return {
      api: fresh(this.lob) ? spreadBps(this.lob.best()) : null,
      retail: fresh(this.lobRetail) ? spreadBps(this.lobRetail.best()) : spreadBps(this.bookBest?.interactive),
    };
  }

  // One Binance event from binance-ws.js.
  onBinance(e) {
    this.count(`binance ${e.kind} ${e.symbol}`);
    if (e.kind === 'bbo' && e.symbol === this.binanceSymbol) {
      this.binance = { bid: e.bid, ask: e.ask, at: e.at };
      this.race.spot.onBook(e.at, e.bid, e.ask);
      const usd = this.binanceUsd();
      if (usd) this.series.binance.push(e.at, usd);
      this.tellRef(e.at);
    } else if (e.kind === 'bbo' && e.symbol.startsWith('USDC')) {
      this.usdc = { mid: (e.bid + e.ask) / 2, at: e.at };
    } else if (e.kind === 'trade') {
      this.age.binanceTrades.add(e.at - e.exchTs);
      if (e.symbol === this.binanceSymbol) {
        this.race.spot.onTrade(e.at, e.side, e.price);
        if (this.binTrades) this.keepBinanceTrade(this.binTrades.spot, e);
      }
    } else if (e.kind === 'perpTrade' && e.symbol === this.binanceSymbol) {
      if (this.binTrades) this.keepBinanceTrade(this.binTrades.perp, e);
      if (e.size > 0) this.perpFlow[e.side === 'SELL' ? 'sell' : 'buy'] += e.size;   // side = the taker's (m = buyer is maker)
      this.age.binancePerpTrades.add(e.at - e.exchTs);
      this.race.perp.onTrade(e.at, e.side, e.price);
    } else if (e.kind === 'perpRelay') {
      this.perpRelay = { slot: e.slot, where: e.where, at: e.at };
    } else if (e.kind === 'perpBbo' && e.symbol === this.binanceSymbol) {
      this.binancePerp = { bid: e.bid, ask: e.ask, at: e.at };
      // PR #190 (Thierry): the perp's best bid/ask, kept for the archive like Hyperliquid's (one array push, no work).
      if (this.binTrades) this.keepBinanceRow(this.binTrades.perpBbo, [e.exchTs ?? e.at, e.at, e.bid, e.ask, e.bidSize, e.askSize]);
      this.age.binancePerp.add(e.at - e.exchTs);
      this.stamps.see('binance', e.at);   // PR #194
      this.race.perp.onBook(e.at, e.bid, e.ask);
      const usd = this.binancePerpUsd();
      if (usd) this.series.binancePerp.push(e.at, usd);
      this.trackBasis(e.at);
      this.trackHlGap(e.at);
      this.tellRef(e.at);
    }
  }

  // PR #167: one Hyperliquid event (hyperliquid-ws.js). Recording is only a push (saved once a minute, recorder.js).
  // The quoting loop is told of a new Hyperliquid price only while it IS the reference (Binance perp silent), so it adds
  // no work to the trading path while the Binance perp is live.
  onHyperliquid(e) {
    this.count(`hyperliquid ${e.kind}`);
    this.hlHeardAt = e.at;
    const rec = this.venueRec;
    if (e.kind === 'hlBbo') {
      this.hl = { bid: e.bid, ask: e.ask, bidSize: e.bidSize, askSize: e.askSize, t: e.exchTs, at: e.at };
      if (e.exchTs) this.age.hl.add(e.at - e.exchTs);
      this.stamps.see('hyperliquid', e.at);   // PR #194
      const mid = this.hlMid();
      if (mid) this.series.hl.push(e.at, mid);
      if (rec) this.keepRow(rec.hlBbo, [e.exchTs ?? e.at, e.at, e.bid, e.ask, e.bidSize, e.askSize]);
      this.trackHlGap(e.at);
      if (!this.perpFresh(e.at)) this.tellRef(e.at);
    } else if (e.kind === 'hlTrade') {
      if (e.exchTs) this.age.hlTrades.add(e.at - e.exchTs);
      if (rec) this.keepRow(rec.hlTrades, [e.exchTs ?? e.at, e.at, e.price, e.size, e.side === 'SELL' ? -1 : 1, e.id]);
      if (this.hlTradeListeners.size) {
        const tr = { t: e.exchTs ?? e.at, at: e.at, px: e.price, sz: e.size, side: e.side, id: e.id };
        for (const fn of this.hlTradeListeners) { try { fn(tr); } catch { /* a listener never breaks the feed */ } }
      }
    } else if (e.kind === 'hlCtx') {
      this.hlCtx = { mark: e.mark, mid: e.mid, oracle: e.oracle, funding: e.funding, openInterest: e.openInterest, premium: e.premium, at: e.at };
      if (rec) this.keepContext('hyperliquid', { t: e.at, at: e.at, openInterest: e.openInterest, funding: e.funding, hours: 1, mark: e.mark, index: e.oracle, premium: e.premium });
    }
  }

  // PR #167: Binance perp open interest and funding, read every few seconds through the relay (recorder.js).
  onBinanceContext(c) {
    this.binanceCtx = c;
    if (this.venueRec) this.keepContext('binance', { ...c, hours: 8 });
  }

  // PR #167: start keeping Hyperliquid's best bid/ask and trades, and every venue's open interest and funding.
  recordVenues() { if (!this.venueRec) this.venueRec = { hlBbo: [], hlTrades: [], ctx: [], clock: [], dropped: 0, lastCtx: {} }; }   // PR #194: + clock rows
  // PR #194: one clock row (clock-watch.js CLOCK_COLS), kept for the archive with the venues' rows.
  keepClock(row) { if (this.venueRec) this.keepRow(this.venueRec.clock, row); }
  keepRow(list, row) {
    if (list.length >= HL_ROWS_MAX_PER_MIN) { this.venueRec.dropped++; return; }
    list.push(row);
  }
  // One CTX_COLS row when a value changed, at most one per CTX_EVERY_MS per venue.
  keepContext(venue, { t, at, openInterest, funding, hours, mark, index, premium = null }) {
    const rec = this.venueRec, last = rec.lastCtx[venue];
    const f = (x) => (x == null || !Number.isFinite(x) ? null : x);
    const row = [venue, t ?? at, at, f(openInterest), f(funding), f(funding) == null ? null : (funding * 8) / hours, f(mark), f(index),
      f(premium) ?? (mark > 0 && index > 0 ? mark / index - 1 : null)];
    if (last && (at - last.at < CTX_EVERY_MS || last.key === row.slice(3).join())) return;
    rec.lastCtx[venue] = { at, key: row.slice(3).join() };
    this.keepRow(rec.ctx, row);
  }
  drainVenues() {
    const r = this.venueRec;
    if (!r) return null;
    const out = { hlBbo: r.hlBbo, hlTrades: r.hlTrades, ctx: r.ctx, clock: r.clock || [], dropped: r.dropped };
    Object.assign(r, { hlBbo: [], hlTrades: [], ctx: [], clock: [], dropped: 0 });
    return out;
  }

  // PR #167: the Binance perp / Hyperliquid gap, smoothed over about a minute while both are fresh, so Hyperliquid can
  // stand in for the Binance perp without a jump of a few bp (like the spot gap, PR #59).
  trackHlGap(at) {
    const p = this.binancePerpUsd(), h = this.hlMid();
    if (!(p > 0 && h > 0) || !this.perpFresh(at) || this.hlHeardAt == null || at - this.hlHeardAt > FEEDS.hl.staleMs) return;
    this.hlGap = nextBasis(this.hlGap, p / h - 1, at);
  }
  perpFresh(at) { return this.binancePerp != null && at - this.binancePerp.at <= FEEDS.perp.staleMs; }

  // PR #167: Hyperliquid mid (USDC, taken as USD: 1 USD = 1 USDC).
  hlMid() { return this.hl && this.hl.bid > 0 && this.hl.ask > 0 ? (this.hl.bid + this.hl.ask) / 2 : null; }

  // PR #116 (Thierry): every Binance trade (spot and perp, binanceSymbol only), kept for the archive.
  // Only a push here; saved once a minute with the rows (recorder.js flush), never on the trading path.
  // Off unless recordBinanceTrades() is called (H1_BINANCE_TRADES = "on").
  // PR #190: also the perp's best bid/ask as the relay delivers it (perpBbo, HL_BBO_COLS; t = Binance's event time E).
  recordBinanceTrades() { if (!this.binTrades) this.binTrades = { spot: [], perp: [], perpBbo: [], dropped: 0 }; }
  keepBinanceTrade(list, e) { this.keepBinanceRow(list, [e.tradeTs ?? e.exchTs, e.at, e.price, e.size, e.side === 'SELL' ? -1 : 1, e.id]); }
  keepBinanceRow(list, row) {
    if (list.length >= BIN_TRADES_MAX_PER_MIN) { this.binTrades.dropped++; return; }
    list.push(row);
  }
  drainBinanceTrades() {
    if (!this.binTrades) return null;
    const { spot, perp, perpBbo, dropped } = this.binTrades;
    this.binTrades = { spot: [], perp: [], perpBbo: [], dropped: 0 };
    return { spot, perp, perpBbo, dropped };
  }

  tellRef(at) { for (const fn of this.refListeners) { try { fn(at); } catch { /* a listener never breaks the feed */ } } }

  // PR #59: the perp-spot gap, smoothed over about a minute while both are fresh, so that when the
  // relay is down the spot price can stand in for the perp without a jump of a few bp.
  trackBasis(at) {
    const p = this.binancePerpUsd(), sp = this.binanceUsd();
    if (!(p > 0 && sp > 0) || at - this.binance.at > 1000) return;
    this.basis = nextBasis(this.basis, p / sp - 1, at);
  }

  // When each feed last spoke (our clock, ms), for health.js. null = never.
  lastAt(key) {
    if (key === 'paradex') { const a = Math.max(this.bbo?.at ?? -Infinity, this.lob.receivedAt ?? -Infinity); return Number.isFinite(a) ? a : null; }
    if (key === 'retail') return this.lobRetail.receivedAt ?? null;
    if (key === 'spot') return this.binance?.at ?? null;
    if (key === 'perp') return this.binancePerp?.at ?? null;
    if (key === 'usdc') return this.usdc?.at ?? null;
    if (key === 'hl') return this.hl ? this.hlHeardAt : null;   // PR #167: any market message, once a best bid/ask is known
    return null;
  }

  // The Binance reference price in USD: the perp while it is fresh; else spot plus the last smoothed
  // perp-spot gap (kept up to an hour); else plain spot; null when neither is fresh. PR #59.
  reference(now) {
    return pickReference({
      perp: this.binancePerp && { price: this.binancePerpUsd(), at: this.binancePerp.at },
      spot: this.binance && { price: this.binanceUsd(), at: this.binance.at },
      basis: this.basis,
      hl: this.hl && { price: this.hlMid(), at: this.hlHeardAt }, hlGap: this.hlGap,   // PR #167: the backup
    }, now);
  }

  // Binance perp mid. PR #64 (Thierry's rule): 1 USD = 1 USDT = 1 USDC, so the USDT price is used as is,
  // the same number TradingView shows for BTCUSDT.P.
  binancePerpUsd() {
    if (!this.binancePerp) return null;
    return (this.binancePerp.bid + this.binancePerp.ask) / 2;
  }

  // Binance spot mid (BTCUSDT), taken as USD: 1 USD = 1 USDT = 1 USDC (PR #64).
  binanceUsd() {
    if (!this.binance) return null;
    return (this.binance.bid + this.binance.ask) / 2;
  }

  // Fair price: VAMP over depthUsd per side, our resting orders taken out of the book.
  fair() {
    const v = this.lob.vamp({ depthUsd: this.depthUsd, own: this.oms.resting(this.market) });
    return v ? { ...v, depthUsd: this.depthUsd } : null;
  }

  // One row of the 100 ms record (columns in SNAPSHOT_COLS).
  snapshot(t) {
    const f = this.fair(), b = this.bbo, s = this.summary, tr = this.trades.last();
    const r = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
    const sp = this.spreadsNow(t);
    const rb = this.lobRetail.receivedAt != null ? this.lobRetail.best() : null;
    const rv = this.lobRetail.receivedAt != null ? this.lobRetail.vamp({ depthUsd: this.depthUsd }) : null;
    const pf = this.perpFlow; this.perpFlow = { buy: 0, sell: 0 };   // each row holds the volume since the last one
    const live = this.binancePerp != null;
    return [t, r(b?.bid), r(b?.ask), r(b?.bidSize, 5), r(b?.askSize, 5), r(f?.fair), r(s?.mark), r(this.binanceUsd()), r(tr?.px), r(sp.api), r(sp.retail),
      r(rb?.bid), r(rb?.ask), r(rv?.fair), r(this.binancePerpUsd()), live ? r(pf.buy, 4) : null, live ? r(pf.sell, 4) : null, r(this.hlMid())];
  }

  // The book as the fair price sees it: levels and dollars per side, its own best prices, each side's VWAP.
  // lob: the API book (default) or the Retail one. Our own orders are left out of the API book only.
  bookStats(lob = this.lob) {
    if (lob.receivedAt == null) return null;
    return bookSummary(lob, this.depthUsd, lob === this.lob ? this.oms.resting(this.market) : []);
  }

  status(now) {
    const f = this.fair(), bn = this.binanceUsd(), bp = this.binancePerpUsd(), mark = this.summary?.mark;
    const gap = (x, ref) => (x > 0 && ref > 0 ? ((x - ref) / ref) * 10_000 : null);
    return {
      reference: this.reference(now), basisBps: this.basis ? this.basis.v * 10_000 : null,
      hyperliquid: this.hl ? { mid: this.hlMid(), bid: this.hl.bid, ask: this.hl.ask, ctx: this.hlCtx, gapBps: this.hlGap ? this.hlGap.v * 10_000 : null } : null,
      binanceCtx: this.binanceCtx || null,
      bbo: this.bbo, fair: f, mark, index: this.summary?.index, binanceUsd: bn, binancePerpUsd: bp, perpRelay: this.perpRelay,
      gapBps: { fairVsBinance: gap(f?.fair, bn), fairVsMark: gap(f?.fair, mark), bboMidVsBinance: this.bbo ? gap((this.bbo.bid + this.bbo.ask) / 2, bn) : null,
        fairVsPerp: gap(f?.fair, bp), perpVsSpot: gap(bp, bn), perpVsHl: gap(bp, this.hlMid()) },
      ageMs: Object.fromEntries(Object.entries(this.age).map(([k, a]) => [k, a.median])),
      sinceMs: { bbo: this.bbo ? now - this.bbo.at : null, book: this.lob.receivedAt ? now - this.lob.receivedAt : null, binance: this.binance ? now - this.binance.at : null, binancePerp: this.binancePerp ? now - this.binancePerp.at : null, hl: this.hlHeardAt != null ? now - this.hlHeardAt : null },
      counts: this.counts, ownOrders: this.oms.resting(this.market).length, fills: this.oms.fills.slice(-5),
      book: this.bookStats() && { ...this.bookStats(), paradexBest: this.bookBest || null },
      bookRetail: this.bookStats(this.lobRetail),
      spreads: {
        now: this.lob.receivedAt != null || this.lobRetail.receivedAt != null ? this.spreadsNow(now) : null,
        hour: this.spreads.stats(now, 3_600_000), day: this.spreads.stats(now, 24 * 3_600_000),
      },
      race: { spot: this.race.spot.stats(now), perp: this.race.perp.stats(now) },
      trades: { count: this.tradesKept || 0, lastAgoMs: this.trades.last() ? now - this.trades.last().at : null },
      points: Object.fromEntries(Object.entries(this.series).map(([k, s]) => [k, s.length])),
    };
  }
}

export const SNAPSHOT_COLS = ['t', 'bid', 'ask', 'bidSize', 'askSize', 'fair', 'mark', 'binanceUsd', 'lastTrade', 'apiSpreadBps', 'retailSpreadBps', 'retailBid', 'retailAsk', 'retailVamp', 'perpUsd', 'perpBuy', 'perpSell', 'hlUsd'];
// hlUsd (PR #167): the Hyperliquid BTC perp mid (blank before PR #167 or with H1_HYPERLIQUID off), so /replay can fall
// back to Hyperliquid as live does.
// perpBuy, perpSell (PR #67): Binance perp market buys and sells in BTC since the previous row (blank when
// the perp feed has not spoken yet). Order flow = buys - sells over a window (flow.js).
// perpUsd (PR #60): the Binance perp mid in USD, so exported rows can be replayed through step 2's quoting
// with the same reference the engine uses live. Older rows have no such column (exported empty).
