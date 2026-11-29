// feed.js: everything the engine knows about the market right now, in memory.
// Paradex (book, best bid/ask, trades, mark, our own orders and fills) and Binance spot arrive here,
// each stamped with our clock in ms on arrival. From them: the fair price (VAMP, our own orders left
// out) and the price series used to measure who leads. Read-only: no orders.
import { Lob } from './lob.js';
import { Trades } from './trades.js';
import { ReadOnlyOms } from './oms.js';
import { Series } from './leadlag.js';

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

// How old each feed's messages are when they arrive (our clock minus the exchange's own stamp, ms).
// It includes any difference between the two clocks, so read it as "about".
class Age {
  constructor(n = 500) { this.a = []; this.n = n; }
  add(ms) { if (Number.isFinite(ms)) { this.a.push(ms); if (this.a.length > this.n) this.a.shift(); } }
  get median() { return median(this.a); }
}

export class Feed {
  constructor({ market, binanceSymbol = 'BTCUSDT', depthUsd = 25_000, seriesCap = 200_000 }) {
    Object.assign(this, { market, binanceSymbol, depthUsd });
    this.lob = new Lob(market);
    this.trades = new Trades();
    this.oms = new ReadOnlyOms();
    this.bbo = null;        // Paradex best bid/ask, from the bbo channel
    this.summary = null;    // Paradex mark, index, funding
    this.binance = null;    // Binance spot BTCUSDT best bid/ask
    this.usdc = null;       // USDCUSDT mid: 1 USD in USDT
    this.counts = {};       // messages per feed
    this.age = { bbo: new Age(), book: new Age(), trades: new Age(), binanceTrades: new Age() };
    // Price series for lead-lag: one point per change, our arrival time.
    this.series = { binance: new Series(seriesCap), paradexBbo: new Series(seriesCap), paradexFair: new Series(seriesCap) };
  }

  count(k) { this.counts[k] = (this.counts[k] || 0) + 1; }

  // One Paradex message (family = bbo, order_book, trades, markets_summary, orders, fills).
  onParadex(family, d, at) {
    this.count(family);
    if (!d) return;
    if (family === 'bbo') {
      this.bbo = { bid: Number(d.bid), ask: Number(d.ask), bidSize: Number(d.bid_size), askSize: Number(d.ask_size), t: Number(d.last_updated_at) || null, at };
      this.age.bbo.add(at - this.bbo.t);
      if (this.bbo.bid > 0 && this.bbo.ask > 0) this.series.paradexBbo.push(at, (this.bbo.bid + this.bbo.ask) / 2);
    } else if (family === 'order_book') {
      this.lob.apply(d, at);
      if (d.best_interactive || d.best_api) this.bookBest = { interactive: d.best_interactive, api: d.best_api };
      this.age.book.add(at - this.lob.updatedAt);
      const f = this.fair();
      if (f) this.series.paradexFair.push(at, f.fair);
    } else if (family === 'trades') {
      const tr = this.trades.onTrade(d, at);
      if (tr) this.age.trades.add(at - tr.t);
    } else if (family === 'markets_summary') {
      this.summary = { mark: Number(d.mark_price), index: Number(d.underlying_price), last: Number(d.last_traded_price), funding: Number(d.funding_rate), t: Number(d.created_at) || null, at };
    } else if (family === 'orders') {
      this.oms.onOrder(d, at);
    } else if (family === 'fills') {
      this.oms.onFill(d, at);
    }
  }

  // One Binance event from binance-ws.js.
  onBinance(e) {
    this.count(`binance ${e.kind} ${e.symbol}`);
    if (e.kind === 'bbo' && e.symbol === this.binanceSymbol) {
      this.binance = { bid: e.bid, ask: e.ask, at: e.at };
      const usd = this.binanceUsd();
      if (usd) this.series.binance.push(e.at, usd);
    } else if (e.kind === 'bbo' && e.symbol.startsWith('USDC')) {
      this.usdc = { mid: (e.bid + e.ask) / 2, at: e.at };
    } else if (e.kind === 'trade') {
      this.age.binanceTrades.add(e.at - e.exchTs);
    }
  }

  // Binance spot mid in USD: BTCUSDT / USDCUSDT (USDC taken as 1 USD). Without USDC yet: the USDT price.
  binanceUsd() {
    if (!this.binance) return null;
    const mid = (this.binance.bid + this.binance.ask) / 2;
    return this.usdc?.mid > 0 ? mid / this.usdc.mid : mid;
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
    return [t, r(b?.bid), r(b?.ask), r(b?.bidSize, 5), r(b?.askSize, 5), r(f?.fair), r(s?.mark), r(this.binanceUsd()), r(tr?.px)];
  }

  // The book as the fair price sees it: levels and dollars per side, its own best prices, each side's VWAP.
  bookStats() {
    const own = this.oms.resting(this.market);
    const side = (k) => {
      const lv = this.lob.levels(k, own);
      return { levels: lv.length, usd: lv.reduce((a, [p, q]) => a + p * q, 0), best: lv[0]?.[0] ?? null };
    };
    const v = this.lob.vamp({ depthUsd: this.depthUsd, own });
    return { bid: side('BUY'), ask: side('SELL'), bidVwap: v?.bidVwap ?? null, askVwap: v?.askVwap ?? null, paradexBest: this.bookBest || null };
  }

  status(now) {
    const f = this.fair(), bn = this.binanceUsd(), mark = this.summary?.mark;
    const gap = (x, ref) => (x > 0 && ref > 0 ? ((x - ref) / ref) * 10_000 : null);
    return {
      bbo: this.bbo, fair: f, mark, index: this.summary?.index, binanceUsd: bn, usdc: this.usdc?.mid ?? null,
      gapBps: { fairVsBinance: gap(f?.fair, bn), fairVsMark: gap(f?.fair, mark), bboMidVsBinance: this.bbo ? gap((this.bbo.bid + this.bbo.ask) / 2, bn) : null },
      ageMs: Object.fromEntries(Object.entries(this.age).map(([k, a]) => [k, a.median])),
      sinceMs: { bbo: this.bbo ? now - this.bbo.at : null, book: this.lob.receivedAt ? now - this.lob.receivedAt : null, binance: this.binance ? now - this.binance.at : null },
      counts: this.counts, ownOrders: this.oms.resting(this.market).length, fills: this.oms.fills.slice(-5),
      book: this.bookStats(),
      trades: { count: this.counts.trades || 0, lastAgoMs: this.trades.last() ? now - this.trades.last().at : null },
      points: Object.fromEntries(Object.entries(this.series).map(([k, s]) => [k, s.length])),
    };
  }
}

export const SNAPSHOT_COLS = ['t', 'bid', 'ask', 'bidSize', 'askSize', 'fair', 'mark', 'binanceUsd', 'lastTrade'];
