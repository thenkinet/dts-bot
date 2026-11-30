// profile.js: the scaled-beta order profile (step 2). Pure maths, no market data, no orders.
//
// Idea from Jerome, Palmer & Savani, "Market Making with Scaled Beta Policies" (arXiv 2207.03352),
// written here from the paper's maths, not copied from any code:
//   - One side of our quotes (bids or asks) covers n price levels, from the level nearest the fair
//     price (position 0) to the farthest (position 1).
//   - How much volume goes on each level follows a Beta(a, b) distribution stretched over those n levels:
//     level i gets the probability mass between i/n and (i+1)/n.
//   - The paper's friendlier knobs: the MODE m (where the peak sits: 0 = nearest level, 1 = farthest)
//     and the CONCENTRATION k = a + b (low = spread out, high = bunched at the mode):
//         a = m (k - 2) + 1,   b = (1 - m)(k - 2) + 1          (k >= 2; k = 2 is flat whatever m)
//   - Exchanges take whole orders, so the volume is cut into lots (our minimum order) and handed out
//     by largest remainder: the lots always add up to the side's total.

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Shape parameters from mode m (0..1) and concentration k. k below 2 is taken as 2 (flat), since the
// formula has no peak there.
export function betaShape(mode, kappa) {
  const m = clamp(Number.isFinite(mode) ? mode : 0.5, 0, 1), k = Math.max(2, Number.isFinite(kappa) ? kappa : 2);
  return { a: m * (k - 2) + 1, b: (1 - m) * (k - 2) + 1 };
}

// log Gamma(x), x > 0 (Lanczos approximation, g = 7, 9 terms; about 15 significant digits).
const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
export function lnGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let s = LANCZOS[0];
  for (let i = 1; i < 9; i++) s += LANCZOS[i] / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(s);
}

// Continued fraction for the incomplete beta (modified Lentz), valid for x < (a + 1) / (a + b + 2).
function betaCf(x, a, b) {
  const TINY = 1e-300, EPS = 1e-14;
  let c = 1, d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let num = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));        // even step
    d = 1 + num * d; if (Math.abs(d) < TINY) d = TINY; d = 1 / d;
    c = 1 + num / c; if (Math.abs(c) < TINY) c = TINY;
    h *= d * c;
    num = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));   // odd step
    d = 1 + num * d; if (Math.abs(d) < TINY) d = TINY; d = 1 / d;
    c = 1 + num / c; if (Math.abs(c) < TINY) c = TINY;
    const step = d * c;
    h *= step;
    if (Math.abs(step - 1) < EPS) break;
  }
  return h;
}

// The Beta(a, b) cumulative distribution at x (the regularized incomplete beta I_x(a, b)).
export function betaCdf(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnFront = lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  // Use the symmetry I_x(a, b) = 1 - I_{1-x}(b, a) where the fraction converges faster.
  if (x < (a + 1) / (a + b + 2)) return (Math.exp(lnFront) * betaCf(x, a, b)) / a;
  return 1 - (Math.exp(lnFront) * betaCf(1 - x, b, a)) / b;
}

// Share of the side's volume on each of n levels (sums to 1). Level 0 = nearest the fair price.
export function levelWeights(n, { a, b }) {
  const w = [];
  let prev = 0;
  for (let i = 1; i <= n; i++) { const c = betaCdf(i / n, a, b); w.push(Math.max(0, c - prev)); prev = c; }
  const s = w.reduce((x, y) => x + y, 0) || 1;
  return w.map((x) => x / s);
}

// Hand out `lots` whole lots over the levels by largest remainder. Ties go to the nearer level.
export function allocateLots(weights, lots) {
  const n = weights.length, out = new Array(n).fill(0);
  lots = Math.max(0, Math.floor(lots));
  if (!n || !lots) return out;
  const raw = weights.map((w) => w * lots);
  let given = 0;
  for (let i = 0; i < n; i++) { out[i] = Math.floor(raw[i] + 1e-12); given += out[i]; }
  const order = raw.map((r, i) => [r - out[i], i]).sort((p, q) => q[0] - p[0] || p[1] - q[1]);
  for (let j = 0; given < lots; j = (j + 1) % n) { out[order[j][1]]++; given++; }
  return out;
}

// The whole profile for one side: lots per level, from mode and concentration.
// Remembered, since the same few shapes come back every 100 ms (mode kept to 3 decimals: a change below
// 0.001 moves no lot).
const CACHE = new Map();
export function profileLots({ levels, mode, kappa, lots }) {
  const m = Math.round(mode * 1000) / 1000, key = `${levels}|${m}|${kappa}|${lots}`;
  let out = CACHE.get(key);
  if (!out) {
    out = allocateLots(levelWeights(levels, betaShape(m, kappa)), lots);
    if (CACHE.size > 5000) CACHE.clear();
    CACHE.set(key, out);
  }
  return out.slice();
}
