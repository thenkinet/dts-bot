// signals/lib/vpin.js: directional VPIN (DTS Signals; white paper section 8b). Plain maths, no clock.
//
// Over the last n equal-volume buckets (bars):
//   T (toxicity)    = average of |buy - sell| / V      0..1   classic VPIN: how one-sided, whatever the side
//   D (direction)   = average of (buy - sell) / V     -1..+1  which side is pushing, on balance
//   C (consistency) = D / T                            -1..+1  +-1 = all one way; near 0 = toxic but two-sided
// Until n buckets have been seen, `ready` is false (the values use what is there).

export function createDirectionalVpin({ n = 50 } = {}) {
  const abs = new Float64Array(n), sgn = new Float64Array(n);
  let i = 0, count = 0, sumAbs = 0, sumSgn = 0;
  return {
    n,
    // bar = { buy, sell } (taker volumes). Returns the new { T, D, C, ready }.
    update({ buy, sell }) {
      const v = buy + sell;
      const s = v > 0 ? (buy - sell) / v : 0;
      if (count === n) { sumAbs -= abs[i]; sumSgn -= sgn[i]; } else count++;
      abs[i] = Math.abs(s); sgn[i] = s; sumAbs += abs[i]; sumSgn += s;
      i = (i + 1) % n;
      return this.value();
    },
    value() {
      if (count === 0) return { T: 0, D: 0, C: 0, ready: false };
      const T = Math.max(0, sumAbs / count), D = sumSgn / count;
      return { T, D, C: T > 1e-12 ? Math.max(-1, Math.min(1, D / T)) : 0, ready: count === n };
    },
  };
}
