// markout.js (PR #99): fill quality, the way market makers measure it. READ-ONLY maths, no orders.
//
// For each paper fill, in bp of the fill price, + = good for us:
//   edge       = the spread captured at the fill: side x (our centre price at the fill - fill price).
//   move(h)    = how far the Binance reference (perp mid, spot when the perp is missing) moved for us
//                h seconds after the fill: side x (ref(t+h) - ref(t)). Below 0 = we were picked off.
//   quality(h) = edge + move(h) = the "markout" at h: the gap between our fill price and the fair price h
//                seconds later (fair = centre at the fill, moved with the Binance reference). Also called the
//                realized spread. It starts at the edge and drops by the adverse selection.
// One reference for every fill, every /replay row and both books (Pro only, Pro + RPI): the Binance perp is
// the fastest price we have and our own quotes never move it.
// PnL split: spread $ = sum of side x (centre - price) x size over the fills; inventory $ = total - spread + fees.

export const HORIZONS_S = [1, 5, 30, 60, 300];   // the markout curve: 1 s, 5 s, 30 s, 1 min, 5 min
export const HEADLINE_S = 60;                    // "fill quality" alone means quality at 1 min

const bp = (x) => Math.round(x * 100) / 100;

export class MarkoutBook {
  // onDone(rec): a fill whose last horizon is measured (the live engine saves it for the dashboard).
  constructor({ horizons = HORIZONS_S, onDone = null } = {}) {
    this.h = horizons;
    this.onDone = onDone;
    this.queues = horizons.map(() => []);   // fills waiting for each horizon, oldest first
    this.last = null;                       // the latest reference { t, px }
    const z = () => ({ n: 0, sum: 0, good: 0 });
    const group = () => ({ fills: 0, edge: z(), q: horizons.map(z), mv: horizons.map(z) });
    this.all = group();
    this.by = { BUY: group(), SELL: group(), pro: group(), rpi: group() };
    this.spreadUsd = 0;
  }

  // f: { at, side, price, size, role }; centre: our centre price at the fill (null when not quoting);
  // ref: the Binance reference at the fill.
  add(f, centre, ref = this.last?.px ?? null) {
    const sg = f.side === 'BUY' ? 1 : -1;
    const rec = { at: f.at, sg, price: f.price, size: f.size, rpi: f.role === 'rpi', ref: ref > 0 ? ref : null,
      edge: centre > 0 && f.price > 0 ? (sg * (centre - f.price) / f.price) * 1e4 : null, mv: this.h.map(() => null), left: this.h.length };
    if (rec.edge != null) this.spreadUsd += sg * (centre - f.price) * f.size;
    for (const g of this.groups(rec)) { g.fills++; if (rec.edge != null) { g.edge.n++; g.edge.sum += rec.edge; if (rec.edge > 0) g.edge.good++; } }
    if (rec.ref == null) { this.finish(rec); return rec; }
    for (const q of this.queues) q.push(rec);
    return rec;
  }

  groups(rec) { return [this.all, this.by[rec.sg > 0 ? 'BUY' : 'SELL'], this.by[rec.rpi ? 'rpi' : 'pro']]; }

  // A new reference price at time t. Horizons that fell due before t are measured on the price that was in
  // force at that moment (the previous one), so a gap in the feed never uses a price from after the horizon.
  onRef(t, px) {
    if (!(px > 0)) return;
    const prev = this.last;
    for (let k = 0; k < this.h.length; k++) {
      const q = this.queues[k], ms = this.h[k] * 1000;
      while (q.length && t >= q[0].at + ms) {
        const rec = q.shift(), due = rec.at + ms;
        this.measure(rec, k, t === due || !prev ? px : prev.px);
      }
    }
    this.last = { t, px };
  }

  measure(rec, k, px) {
    const mv = (rec.sg * (px - rec.ref) / rec.ref) * 1e4;
    rec.mv[k] = mv;
    for (const g of this.groups(rec)) {
      const m = g.mv[k]; m.n++; m.sum += mv; if (mv > 0) m.good++;
      if (rec.edge != null) { const s = g.q[k], v = rec.edge + mv; s.n++; s.sum += v; if (v > 0) s.good++; }
    }
    if (--rec.left === 0) this.finish(rec);
  }

  finish(rec) { try { this.onDone?.(rec); } catch { /* the record never breaks the book */ } }

  // Averages: { fills, edge, q: { 1: bp, 5: ..., 300: ... }, mv: {...}, good: {...} (share of fills with quality > 0, %), n: {...} }
  summary(g = this.all) {
    const avg = (s) => (s.n ? bp(s.sum / s.n) : null);
    const out = { fills: g.fills, edge: avg(g.edge), q: {}, mv: {}, good: {}, n: {} };
    this.h.forEach((h, k) => { out.q[h] = avg(g.q[k]); out.mv[h] = avg(g.mv[k]); out.good[h] = g.q[k].n ? Math.round((100 * g.q[k].good) / g.q[k].n) : null; out.n[h] = g.q[k].n; });
    return out;
  }

  result() {
    return { horizons: this.h, all: this.summary(), BUY: this.summary(this.by.BUY), SELL: this.summary(this.by.SELL), pro: this.summary(this.by.pro), rpi: this.summary(this.by.rpi), spreadUsd: this.spreadUsd };
  }
}

// One fill's quality at each horizon (bp), or null where unknown.
export const qualityOf = (rec) => rec.mv.map((m) => (m == null || rec.edge == null ? null : bp(rec.edge + m)));
