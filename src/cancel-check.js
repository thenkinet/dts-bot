// cancel-check.js (PR #104): did our cancels pay off? READ-ONLY maths over the paper book, no orders, no rules changed.
//
// Thierry asked whether the cancel policy is profitable. For every paper order that is cancelled, we keep a
// "ghost" of it for WINDOW_MS after its cancel lands (one rest period, 30 s): the order as if it had stayed.
// The ghost fills by the same paper rules as a real order (paper-exchange.js, PR #165 full cross): a trade strictly
// through its price (RPI orders only on RPI trades), or the Pro best price strictly through it, up to the size at that
// price, once per crossing (book cross, never RPI).
// Each ghost fill is then judged like a real fill (markout.js, PR #99): its 1 min markout = the gap between the
// fill price and the fair price 1 min later (fair = our centre at that moment, moved with the Binance perp), and
// its $ = that markout x size, minus the maker fee.
//   would-have $ below 0 = those fills would have lost money: the cancel PROTECTED us (saved that much).
//   would-have $ above 0 = those fills would have made money: the cancel COST us good fills.
// Split by why the order was cancelled (paper-oms.js 'how'): new cycle (re-quote, exit tidied), toxic flow
// (fast cancel, flow alarm), gate (stale or crossed book).
// Simplifications (unverified, like all paper fills): a ghost fill does not change our position or later quotes,
// ghosts do not take trade volume from each other or from real orders, and when quoting was off (gate) the fair
// price is the last centre we had, moved with the Binance perp since.
import { MarkoutBook, HEADLINE_S } from './markout.js';

export const WINDOW_MS = 30_000;
export const REASONS = ['cycle', 'toxic', 'pull'];
export const REASON_LABEL = { cycle: 'new cycle', toxic: 'toxic flow', pull: 'gate' };
const REASON_OF_HOW = { 0: 'cycle', 2: 'toxic', 3: 'pull' };

export class CancelCheck {
  // centre(): our centre price now while quoting, else null. feeBps / rpiFeeBps: the maker fees.
  constructor({ windowMs = WINDOW_MS, centre = () => null, feeBps = 0.5, rpiFeeBps = feeBps } = {}) {
    Object.assign(this, { windowMs, centre, feeBps, rpiFeeBps });
    this.ghosts = [];
    this.lastCentre = null;   // { px, ref }: the last centre seen while quoting, and the reference then
    this.ref = null;
    const z = () => ({ cancelled: 0, wouldFill: 0, fills: 0, size: 0, n: 0, sumBp: 0, usd: 0 });
    this.by = Object.fromEntries(REASONS.map((r) => [r, z()]));
    this.marks = new MarkoutBook({ horizons: [HEADLINE_S], onDone: (rec) => this.judge(rec) });
  }

  // An order left the paper book at time t (PaperOms.onDone). Only cancels make a ghost.
  onDone(o, t, how) {
    const why = REASON_OF_HOW[how];
    if (!why) return;
    this.by[why].cancelled++;
    if (!(o.remaining > 1e-12)) return;
    this.ghosts.push({ why, side: o.side, price: o.price, remaining: o.remaining, role: o.role, clear: !!o.clear, from: t, until: t + this.windowMs, hit: false });
  }

  // Each 100 ms tick: remember the centre (for a ghost that fills while quoting is off).
  onTick() {
    const c = this.centre();
    if (c > 0 && this.ref > 0) this.lastCentre = { px: c, ref: this.ref };
  }

  onRef(t, px) { if (px > 0) { this.ref = px; this.marks.onRef(t, px); } }

  fairNow() {
    const c = this.centre();
    if (c > 0) return c;
    const L = this.lastCentre;
    return L && this.ref > 0 ? L.px * (this.ref / L.ref) : null;
  }

  prune(t) { if (this.ghosts.length) this.ghosts = this.ghosts.filter((g) => t <= g.until && g.remaining > 1e-12); }

  // The same trade the paper book saw (after it, so ghosts born at this instant are included).
  onTrade(tr) {
    const t = tr.at;
    this.prune(t);
    const side = String(tr.side).toUpperCase();
    const rpiTrade = tr.rpi === true || String(tr.kind ?? '').toUpperCase() === 'RPI';
    for (const g of this.ghosts) {
      if (t < g.from || (g.role === 'rpi' && !rpiTrade)) continue;
      const through = (side === 'SELL' && g.side === 'BUY' && tr.px < g.price) || (side === 'BUY' && g.side === 'SELL' && tr.px > g.price);
      if (through) this.fill(g, Math.min(g.remaining, tr.sz), t);
    }
  }

  // The same Pro best bid / ask (and sizes) the paper book saw (book cross, PR #165 full-cross rule).
  onBook(t, bid, ask, bidSz = null, askSz = null) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return;
    this.prune(t);
    for (const g of this.ghosts) {
      if (g.role === 'rpi' || t < g.from) continue;
      const buy = g.side === 'BUY', avail = buy ? askSz : bidSz;
      if (buy ? ask > g.price : bid < g.price) { g.clear = true; continue; }
      if (!(buy ? ask < g.price : bid > g.price) || !g.clear || !(avail > 0)) continue;
      g.clear = false;
      this.fill(g, Math.min(g.remaining, avail), t);
    }
  }

  fill(g, q, t) {
    if (!(q > 1e-12)) return;
    g.remaining -= q;
    const b = this.by[g.why];
    if (!g.hit) { g.hit = true; b.wouldFill++; }
    b.fills++; b.size += q;
    const rec = this.marks.add({ at: t, side: g.side, price: g.price, size: q, role: g.role }, this.fairNow(), this.ref);
    rec.why = g.why;   // read back when its 1 min markout is measured (judge)
  }

  // A ghost fill measured at 1 min: add its markout and its $ (after the maker fee) to its reason.
  judge(rec) {
    if (rec.edge == null || rec.mv[0] == null) return;
    const why = rec.why;
    const b = this.by[why];
    if (!b) return;
    const bp = rec.edge + rec.mv[0];
    const fee = (rec.price * rec.size * (rec.rpi ? this.rpiFeeBps : this.feeBps)) / 1e4;
    b.n++; b.sumBp += bp; b.usd += (bp / 1e4) * rec.price * rec.size - fee;
  }

  result() {
    const r2 = (x) => Math.round(x * 100) / 100;
    return Object.fromEntries(REASONS.map((k) => {
      const b = this.by[k];
      return [k, { cancelled: b.cancelled, wouldFill: b.wouldFill, fills: b.fills, measured: b.n, markoutBps: b.n ? r2(b.sumBp / b.n) : null, usd: Math.round(b.usd * 1000) / 1000 }];
    }));
  }
}

// The /replay lines: per reason, how many cancelled orders would have filled in the next 30 s and what those
// fills would have made at 1 min. saved $ = minus that: + = the cancel protected us, - = it cost us good fills.
export function cancelCheckLines(cc, minutes) {
  if (!cc) return '';
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const fmt = (x) => x.toLocaleString('en-US');
  const head = `${'cancelled for'.padEnd(13)}${'orders'.padStart(7)}${'would'.padStart(7)}${'%'.padStart(4)}${'mkout'.padStart(7)}${'saved$'.padStart(8)}`;
  const lines = REASONS.map((k) => {
    const b = cc[k];
    const pct = b.cancelled ? Math.round((100 * b.wouldFill) / b.cancelled) : 0;
    const saved = b.measured ? -b.usd : null;
    return `${REASON_LABEL[k].padEnd(13)}${fmt(b.cancelled).padStart(7)}${fmt(b.wouldFill).padStart(7)}${String(pct).padStart(4)}${n(b.markoutBps, 2).padStart(7)}${n(saved, 2).padStart(8)}`;
  });
  const verdict = REASONS.filter((k) => cc[k].measured).map((k) => {
    const s = -cc[k].usd;
    return `${REASON_LABEL[k]} ${s >= 0 ? `protected us ($${s.toFixed(2)} saved)` : `cost us good fills ($${(-s).toFixed(2)} missed)`}`;
  });
  return [
    `Cancel check (today's settings, ${n(minutes / 60, 1)} h): would each cancelled order have filled in the ${WINDOW_MS / 1000} s after its cancel (same paper rules), and how good would those fills have been?`,
    head,
    ...lines,
    verdict.length ? `So: ${verdict.join('; ')}.` : 'So: no cancelled order would have filled (or none measured yet).',
    `orders = cancelled · would = of those, how many would have filled · mkout = their average 1 min markout, bp (below 0 = the cancel dodged a bad fill) · saved$ = minus what those fills would have made after fees (+ = the cancel protected us). Paper estimate: a ghost fill does not change later quotes.`,
  ].join('\n');
}
