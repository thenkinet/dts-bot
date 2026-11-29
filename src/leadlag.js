// leadlag.js: who moves first, and by how many milliseconds.
//
// Each price is kept as a series of (our arrival time in ms, price), one point per change, in memory.
// Both feeds are stamped by the same clock (the engine's), so no clock difference enters the result.
// Method: put both series on a fine grid (stepMs, 5 ms by default), take the log-price change at each
// step, and correlate A's changes with B's changes shifted by every lag from -maxLagMs to +maxLagMs.
// The lag with the highest correlation is the delay: positive = A leads B by that many ms.
// Read-only arithmetic on recorded prices.

// A fixed-size ring of (t, price), one point per price change.
export class Series {
  constructor(capacity = 200_000) {
    this.t = new Float64Array(capacity);
    this.v = new Float64Array(capacity);
    this.cap = capacity; this.n = 0; this.head = 0;   // head = index of the oldest point
  }
  push(t, v) {
    if (!(v > 0)) return;
    if (this.n && this.v[(this.head + this.n - 1) % this.cap] === v) return;   // unchanged: no new point
    const i = (this.head + this.n) % this.cap;
    this.t[i] = t; this.v[i] = v;
    if (this.n < this.cap) this.n++; else this.head = (this.head + 1) % this.cap;
  }
  get length() { return this.n; }
  at(k) { const i = (this.head + k) % this.cap; return [this.t[i], this.v[i]]; }
  last() { return this.n ? this.at(this.n - 1) : null; }
  firstT() { return this.n ? this.at(0)[0] : null; }
}

// Log-price change at each grid step between from and to (sparse: only steps where the price moved).
function steps(series, from, to, stepMs) {
  const out = new Map();
  let prev = null;
  for (let k = 0; k < series.length; k++) {
    const [t, v] = series.at(k);
    if (t < from) { prev = v; continue; }
    if (t > to) break;
    if (prev != null) {
      const idx = Math.floor((t - from) / stepMs);
      out.set(idx, (out.get(idx) || 0) + Math.log(v / prev));
    }
    prev = v;
  }
  return out;
}

// Cross-correlation of A's and B's grid changes over [from, to]. Returns the best lag and its strength.
export function leadLag(a, b, { from, to, stepMs = 5, maxLagMs = 300 } = {}) {
  if (!a.length || !b.length) return null;
  to = Math.min(to ?? Infinity, a.last()[0], b.last()[0]);
  from = Math.max(from ?? -Infinity, a.firstT(), b.firstT());
  if (!(to - from > 10 * maxLagMs)) return null;
  const ra = steps(a, from, to, stepMs), rb = steps(b, from, to, stepMs);
  const ss = (m) => { let s = 0; for (const x of m.values()) s += x * x; return s; };
  const na = ss(ra), nb = ss(rb);
  if (!(na > 0 && nb > 0)) return null;
  const maxK = Math.round(maxLagMs / stepMs);
  const curve = [];
  for (let k = -maxK; k <= maxK; k++) {
    let s = 0;
    for (const [i, x] of ra) { const y = rb.get(i + k); if (y) s += x * y; }
    curve.push([k * stepMs, s / Math.sqrt(na * nb)]);
  }
  const best = curve.reduce((m, c) => (c[1] > m[1] ? c : m), curve[0]);
  const zero = curve[maxK][1];
  return { lagMs: best[0], corr: best[1], corrAtZero: zero, moves: [ra.size, rb.size], spanMs: to - from, stepMs, curve };
}

// The last price at or before t (null before the first point). Binary search on the ring.
export function priceAt(series, t) {
  let lo = 0, hi = series.length - 1, out = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, [tm, v] = series.at(mid);
    if (tm <= t) { out = v; lo = mid + 1; } else hi = mid - 1;
  }
  return out;
}

// Follow-through: after A moves, how much of that move B makes within each horizon.
// A's moves are summed per stepMs bin. For each bin with a move, B's log change from the bin's start
// to (bin end + h) is compared with A's: share_h = sum(dA * dB_h) / sum(dA^2), a regression slope.
// 1 = B makes the whole move, 0 = B ignores it. h = 0 is B's move in the same bin. Read-only.
export function followThrough(a, b, { from, to, stepMs = 100, horizonsMs = [0, 1000, 2000, 5000] } = {}) {
  if (!a.length || !b.length) return null;
  const maxH = Math.max(...horizonsMs);
  to = Math.min(to ?? Infinity, a.last()[0], b.last()[0]) - maxH;   // leave room to look ahead
  from = Math.max(from ?? -Infinity, a.firstT(), b.firstT());
  if (!(to - from > 30 * stepMs)) return null;
  const ra = steps(a, from, to, stepMs);
  if (ra.size < 10) return null;
  let sxx = 0;
  const sxy = horizonsMs.map(() => 0);
  for (const [i, x] of ra) {
    const t0 = from + i * stepMs, p0 = priceAt(b, t0);
    if (!(p0 > 0)) continue;
    sxx += x * x;
    horizonsMs.forEach((h, j) => { const p = priceAt(b, t0 + stepMs + h); if (p > 0) sxy[j] += x * Math.log(p / p0); });
  }
  if (!(sxx > 0)) return null;
  return { stepMs, moves: ra.size, spanMs: to - from, shares: horizonsMs.map((h, j) => [h, sxy[j] / sxx]) };
}

// Plain words: "Paradex Retail mid follows Binance spot: 10% at once, 40% within 1 s, ... (377 moves in 540 s)".
export function describeFollow(nameA, nameB, r) {
  if (!r) return `${nameB} after ${nameA}: not enough data yet`;
  const pct = (x) => `${Math.round(x * 100)}%`;
  const parts = r.shares.map(([h, s]) => (h === 0 ? `${pct(s)} at once` : `${pct(s)} within ${h / 1000} s`));
  return `${nameB} after a ${nameA} move: ${parts.join(', ')} (${r.moves} moves in ${Math.round(r.spanMs / 1000)} s)`;
}

// Plain words for one pair: "Binance spot leads Paradex BBO by 25 ms (corr 0.41 vs 0.12 at 0 ms)".
export function describeLag(nameA, nameB, r) {
  if (!r) return `${nameA} vs ${nameB}: not enough data yet`;
  const c = `corr ${r.corr.toFixed(2)}, ${r.corrAtZero.toFixed(2)} at 0 ms; ${r.moves[0]}/${r.moves[1]} moves in ${Math.round(r.spanMs / 1000)} s`;
  if (r.corr < 0.05) return `${nameA} vs ${nameB}: no clear link (${c})`;
  if (r.lagMs === 0) return `${nameA} and ${nameB} move together, within ${r.stepMs} ms (${c})`;
  return r.lagMs > 0 ? `${nameA} leads ${nameB} by ${r.lagMs} ms (${c})` : `${nameB} leads ${nameA} by ${-r.lagMs} ms (${c})`;
}
