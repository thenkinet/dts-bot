// indicators.js: the shared indicators every strategy can ask for (quantpylib review item 3, PR #148). PAPER ONLY data.
// Our own code, from the DESIGN of quantpylib's LOB/Trades helpers (get_vol, get_imbalance...): never its code.
//
// One Indicators object is fed by the engine (or by /replay) and handed to every strategy slot as ctx.ind:
//   - the Binance reference price (perp, else spot + gap: the same price ctx.market.reference holds), sampled at
//     every 100 ms tick; the last price seen in a minute is that minute's CLOSE (the last KEEP_MIN closes are kept);
//   - every Paradex trade (taker side, price, size), the last KEEP_TRADES_MS kept.
// Nothing is computed while nobody asks: a strategy that calls ctx.ind.ema(20) pays for it, at most once a minute
// (results are cached until the next close). Feeding costs a comparison per tick and a push per trade.
// Live and /replay feed it by the same rule (100 ms samples of the same reference, the same trades), so a strategy
// sees the same numbers in both. The engine saves the closes once a minute and reads them back after a restart,
// so a trend follower does not have to warm up again (unless the engine was down more than STALE_MIN minutes).

export const KEEP_MIN = 240;                 // 4 hours of 1-minute closes
export const KEEP_TRADES_MS = 15 * 60_000;   // 15 minutes of Paradex trades
export const STALE_MIN = 10;                 // saved closes older than this (engine down longer) are not reused
export const IND_KEY = 'ind:closes';         // the engine's storage key for the saved closes
const MIN = 60_000;

export class Indicators {
  constructor({ keepMin = KEEP_MIN, keepTradesMs = KEEP_TRADES_MS } = {}) {
    this.keepMin = keepMin; this.keepTradesMs = keepTradesMs;
    this.minutes = [];    // minute numbers (t / 60 000) of the closes, oldest first
    this.closes = [];     // the closes, same order
    this.minute = null; this.lastPx = null; this.lastAt = null;   // the minute being built
    this.trades = [];     // { at, px, sz, side: +1 buy / -1 sell }
    this.cache = new Map();
  }

  // The reference price at time t (null or 0 = no price: ignored).
  onRef(t, px) {
    if (!(px > 0)) return;
    const minute = Math.floor(t / MIN);
    if (this.minute != null && minute !== this.minute && this.lastPx > 0) this.close(this.minute, this.lastPx);
    this.minute = minute; this.lastPx = px; this.lastAt = t;
  }
  close(minute, px) {
    if (this.minutes.length && minute <= this.minutes[this.minutes.length - 1]) return;
    this.minutes.push(minute); this.closes.push(px);
    if (this.closes.length > this.keepMin) { this.minutes.shift(); this.closes.shift(); }
    this.cache.clear();
  }

  // One Paradex trade: { at, px, sz, side 'BUY' | 'SELL' } (the live feed's and /replay's trades alike).
  onTrade(tr) {
    const px = Number(tr?.px), sz = Number(tr?.sz), at = Number(tr?.at);
    if (!(px > 0 && sz > 0 && at > 0)) return;
    this.trades.push({ at, px, sz, side: tr.side === 'BUY' || tr.side === 1 || tr.side === '1' ? 1 : -1 });
    const cut = at - this.keepTradesMs;
    let i = 0;
    while (i < this.trades.length && this.trades[i].at < cut) i++;
    if (i) this.trades.splice(0, i);
  }

  // ---- what a strategy may ask (all read-only) ----
  count() { return this.closes.length; }
  // The last n closes, oldest first.
  lastCloses(n = this.closes.length) { return this.closes.slice(-n); }
  // Exponential average of the closes with weight 2 / (n + 1), started at the oldest close kept.
  ema(n) { return this.memo(`ema${n}`, () => {
    if (!this.closes.length || !(n > 0)) return null;
    const a = 2 / (n + 1);
    let e = this.closes[0];
    for (let i = 1; i < this.closes.length; i++) e += a * (this.closes[i] - e);
    return e;
  }); }
  // Plain average of the last n closes (null until there are n).
  sma(n) { return this.memo(`sma${n}`, () => {
    if (!(n > 0) || this.closes.length < n) return null;
    let s = 0; for (const c of this.closes.slice(-n)) s += c;
    return s / n;
  }); }
  // The move over the last n minutes, in bp (close n minutes ago -> last close).
  retBps(n) { return this.memo(`ret${n}`, () => {
    if (!(n > 0) || this.closes.length <= n) return null;
    const a = this.closes[this.closes.length - 1 - n], b = this.closes[this.closes.length - 1];
    return (b / a - 1) * 10_000;
  }); }
  // Volatility: the standard deviation of the 1-minute moves over the last n minutes, in bp per minute
  // (null until there are n moves). x sqrt(60) for an hourly figure.
  volBps(n) { return this.memo(`vol${n}`, () => {
    if (!(n > 1) || this.closes.length <= n) return null;
    const c = this.closes.slice(-(n + 1)), r = [];
    for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]) * 10_000);
    const m = r.reduce((s, x) => s + x, 0) / r.length;
    return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (r.length - 1));
  }); }
  // Paradex trades in the last windowMs before t: count, BTC bought and sold by takers, USD traded.
  flow(t, windowMs = 60_000) {
    let n = 0, buy = 0, sell = 0, usd = 0;
    const from = t - windowMs;
    for (let i = this.trades.length - 1; i >= 0; i--) {
      const x = this.trades[i];
      if (x.at <= from) break;
      if (x.at > t) continue;
      n++; usd += x.px * x.sz;
      if (x.side > 0) buy += x.sz; else sell += x.sz;
    }
    return { n, buy, sell, usd };
  }
  // Trade imbalance in the last windowMs: (bought - sold) / (bought + sold), -1 to +1; null under minN trades.
  imbalance(t, windowMs = 60_000, minN = 5) {
    const f = this.flow(t, windowMs);
    return f.n < minN || f.buy + f.sell <= 0 ? null : (f.buy - f.sell) / (f.buy + f.sell);
  }

  memo(k, fn) {
    if (this.cache.has(k)) return this.cache.get(k);
    const v = fn(); this.cache.set(k, v); return v;
  }

  // ---- saving and reading back the closes (engine restarts) ----
  save() { return { v: 1, minutes: this.minutes.slice(), closes: this.closes.slice() }; }
  load(s, now) {
    if (!s || s.v !== 1 || !Array.isArray(s.minutes) || s.minutes.length !== s.closes?.length || !s.minutes.length) return 0;
    const lastMin = s.minutes[s.minutes.length - 1];
    if (Math.floor(now / MIN) - lastMin > STALE_MIN) return 0;
    // Closes made since the start (if the read came late) are kept after the saved ones.
    const mins = s.minutes.map(Number), cl = s.closes.map(Number);
    for (let i = 0; i < this.minutes.length; i++) if (this.minutes[i] > lastMin) { mins.push(this.minutes[i]); cl.push(this.closes[i]); }
    const n = Math.min(mins.length, this.keepMin);
    this.minutes = mins.slice(-n); this.closes = cl.slice(-n);
    this.cache.clear();
    return n;
  }

  // One line for /strategies.
  describe(t) {
    const f = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
    const im = this.imbalance(t, 60_000);
    return `Shared indicators: ${this.count()} minute closes of the Binance reference kept` +
      `, volatility ${f(this.volBps(20), 2)} bp/min (20 min), move ${f(this.retBps(15))} bp (15 min)` +
      `, Paradex trades last min ${this.flow(t).n} (imbalance ${im == null ? '-' : f(im, 2)})`;
  }
}
