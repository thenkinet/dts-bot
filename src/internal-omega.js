// internal-omega.js (PR #105, Thierry): an "internal ω". While no DTS Signals ω is in force, execution leans its
// quotes on its own reading of the Binance perp. The contract leaves the lean to execution, so this is allowed; a
// signal's ω always replaces it. Paper only for now: /replay rows "ω flow", "ω EMA cross", "ω flow + EMA".
//
// Two measures, each -1..+1 (+ = bids closer and heavier, as a contract ω):
//   flow       (buy volume - sell volume) / (buy + sell) of Binance perp market orders, each volume an EMA over
//              QUOTE_IOMEGA_FLOW_S (30 s). Fast: flow usually moves before the price.
//   EMA cross  EMA(10 s) - EMA(60 s) of the Binance perp price, divided by QUOTE_IOMEGA_SCALE (2) x the typical size
//              of that gap (an EMA of |gap| over 30 min), so it reads the same in calm and jumpy hours. Slower, filtered.
//   both       the average of the two: a full lean only when both agree, half a lean when only one sees a move,
//              none when they disagree.
//   walls      (Thierry, same PR) 'both' plus a book term that counts only at extremes. Book = Paradex's Retail book
//              (about $650k a side, 1.4 bp spread; the Pro book is too thin and wide to show walls near the price;
//              the Binance perp's depth is not recorded). Short-range VAMP skew = (Retail VAMP over $25k a side -
//              Retail mid), in bp: a big resting size (a wall) near the touch on one side pulls the VAMP toward the
//              OTHER side's far price, so + = bids heavier near the price (support) -> lean long, - = an ask wall
//              (resistance) -> lean short. It counts only beyond the 95th percentile of |skew| over the last hour
//              (from 10 min of data): 0 at p95, the full +/-1 at p99, and adds to 'both' (clamped to -1..+1).
// Every EMA is time-based (it updates on each price or flow row, whatever the gap between them): no extra latency.
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export const IOMEGA_MODES = ['flow', 'ema', 'both', 'walls'];
export const IOMEGA_LABEL = { flow: 'ω flow', ema: 'ω EMA cross', both: 'ω flow + EMA', walls: 'ω + walls' };

export class InternalOmega {
  constructor({ mode = 'both', flowTauMs = 30_000, fastTauMs = 10_000, slowTauMs = 60_000, normTauMs = 30 * 60_000, scale = 2, leanAt = 0.2, checkMs = 60_000 } = {}) {
    Object.assign(this, { mode, flowTauMs, fastTauMs, slowTauMs, normTauMs, scale, leanAt, checkMs });
    this.buy = 0; this.sell = 0; this.flowAt = null; this.flowFirst = null;
    this.fast = null; this.slow = null; this.norm = null; this.refAt = null; this.refFirst = null; this.px = null;
    // How it did: time leaning long / short (per quoting tick), and whether the lean was right 1 min later.
    this.stats = { ticks: 0, long: 0, short: 0, sum: 0, absSum: 0, right: 0, wrong: 0, agree: 0, both: 0 };
    this.pending = []; this.nextCheck = 0;
    // walls: the last skew, and one |skew| a second over the last hour for its percentiles
    this.skew = null; this.skewAt = null; this.hist = []; this.nextSample = 0; this.pct = null; this.pctAt = -Infinity;
    this.stats.wallTicks = 0;
  }

  // The Retail book: its mid and its VAMP over $25k a side (null when missing: ignored).
  onBook(t, mid, vamp) {
    if (!(mid > 0) || !(vamp > 0)) return;
    this.skew = ((vamp - mid) / mid) * 10_000; this.skewAt = t;
    if (t >= this.nextSample) {
      this.hist.push([t, Math.abs(this.skew)]); this.nextSample = t + 1000;
      while (this.hist.length && this.hist[0][0] < t - 3_600_000) this.hist.shift();
    }
  }

  wallsOmega(t) {
    if (this.skewAt == null || t - this.skewAt > 5000 || this.hist.length < 600) return 0;
    if (t - this.pctAt >= 10_000) {   // percentiles every 10 s
      const v = this.hist.map((x) => x[1]).sort((a, b) => a - b), q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
      this.pct = { p95: q(0.95), p99: q(0.99) }; this.pctAt = t;
    }
    const a = Math.abs(this.skew), { p95, p99 } = this.pct;
    if (!(a > p95)) return 0;
    return Math.sign(this.skew) * clamp(p99 > p95 ? (a - p95) / (p99 - p95) : 1, 0, 1);
  }

  // One Binance perp row: market buy and sell volume since the previous row (null on old rows: ignored).
  onFlow(t, buy, sell) {
    if (buy == null || sell == null || !Number.isFinite(buy) || !Number.isFinite(sell)) return;
    if (this.flowAt != null) { const k = Math.exp(-Math.max(0, t - this.flowAt) / this.flowTauMs); this.buy *= k; this.sell *= k; }
    else this.flowFirst = t;
    this.buy += Math.max(0, buy); this.sell += Math.max(0, sell); this.flowAt = t;
  }

  // Every Binance reference price.
  onRef(t, px) {
    if (!(px > 0)) return;
    if (this.refAt == null) { this.fast = this.slow = px; this.norm = null; this.refFirst = t; }
    else {
      const dt = Math.max(0, t - this.refAt), a = (tau) => 1 - Math.exp(-dt / tau);
      this.fast += a(this.fastTauMs) * (px - this.fast);
      this.slow += a(this.slowTauMs) * (px - this.slow);
      const g = Math.abs(this.gapBps());
      this.norm = this.norm == null ? g : this.norm + a(this.normTauMs) * (g - this.norm);
    }
    this.refAt = t; this.px = px;
    // the 1 min check: was the lean's direction the price's direction?
    while (this.pending.length && t - this.pending[0].t >= this.checkMs) {
      const p = this.pending.shift(), mv = px - p.px;
      if (mv !== 0) { if (Math.sign(mv) === p.s) this.stats.right++; else this.stats.wrong++; }
    }
  }

  gapBps() { return this.slow > 0 ? ((this.fast - this.slow) / this.slow) * 10_000 : 0; }

  // Each measure, 0 until it has enough data (flow: 10 s, fresh within 5 s; EMA cross: 3 min).
  flowOmega(t) {
    if (this.flowAt == null || t - this.flowAt > 5000 || t - this.flowFirst < 10_000) return 0;
    const tot = this.buy + this.sell;
    return tot > 1e-12 ? clamp((this.buy - this.sell) / tot, -1, 1) : 0;
  }

  emaOmega(t) {
    if (this.refAt == null || t - this.refAt > 5000 || t - this.refFirst < 3 * this.slowTauMs || !(this.norm > 1e-9)) return 0;
    return clamp(this.gapBps() / (this.scale * this.norm), -1, 1);
  }

  value(t) {
    const f = this.mode === 'ema' ? 0 : this.flowOmega(t), e = this.mode === 'flow' ? 0 : this.emaOmega(t);
    const w = this.mode === 'walls' ? this.wallsOmega(t) : 0;
    this.parts = { flow: f, ema: e, walls: w };
    return this.mode === 'flow' ? f : this.mode === 'ema' ? e : clamp((f + e) / 2 + w, -1, 1);
  }

  // Once per quoting tick, with the ω in use.
  sample(t, w) {
    const s = this.stats;
    s.ticks++; s.sum += w; s.absSum += Math.abs(w);
    if (w >= this.leanAt) s.long++; else if (w <= -this.leanAt) s.short++;
    if (this.parts?.walls) s.wallTicks++;
    if ((this.mode === 'both' || this.mode === 'walls') && this.parts) {
      const { flow, ema } = this.parts;
      if (Math.abs(flow) >= this.leanAt && Math.abs(ema) >= this.leanAt) { s.both++; if (Math.sign(flow) === Math.sign(ema)) s.agree++; }
    }
    if (t >= this.nextCheck && Math.abs(w) >= this.leanAt && this.px > 0) {   // one check a second while leaning
      this.pending.push({ t, s: Math.sign(w), px: this.px }); this.nextCheck = t + 1000;
    }
  }

  summary() {
    const s = this.stats, n = Math.max(1, s.ticks), c = s.right + s.wrong;
    return { mode: this.mode, longPct: (100 * s.long) / n, shortPct: (100 * s.short) / n, avg: s.sum / n, avgAbs: s.absSum / n,
      rightPct: c ? (100 * s.right) / c : null, checks: c, agreePct: s.both ? (100 * s.agree) / s.both : null,
      wallsPct: this.mode === 'walls' ? (100 * s.wallTicks) / n : null, wallP95: this.pct?.p95 ?? null, wallP99: this.pct?.p99 ?? null };
  }
}
