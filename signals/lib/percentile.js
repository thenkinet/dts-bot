// signals/lib/percentile.js: where a value sits in its own recent history (DTS Signals). Plain maths, no clock.
//
// rank(x) = share of the last `size` values that are below x (0..1), so a reading means the same in calm and busy
// markets (white paper 8b, step 5: "above ~p90 = toxic"). With size = 1,440 one-minute bars, the window is ~24 h.

export function createRollingPercentile({ size = 1440 } = {}) {
  const ring = new Float64Array(size);
  const sorted = [];
  let i = 0, count = 0;
  const lower = (x) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < x) lo = m + 1; else hi = m; } return lo; };
  return {
    // Share of the stored values below x (0..1); null while empty.
    rank: (x) => (sorted.length ? lower(x) / sorted.length : null),
    add(x) {
      if (count === size) sorted.splice(lower(ring[i]), 1); else count++;
      ring[i] = x; i = (i + 1) % size;
      sorted.splice(lower(x), 0, x);
    },
    count: () => count,
  };
}
