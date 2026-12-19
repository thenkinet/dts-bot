// signals/lib/markouts.js: the yardstick (DTS Signals; white paper 8a). Plain maths, no clock: time comes from
// the data. Markout in basis points, + = good for whoever traded:
//   markout(h) = 10,000 x side x (reference(t + h) - price) / price - fee
// side = +1 for a buy, -1 for a sell. reference(t + h) = the last reference price at or before t + h.

export const markoutBp = (side, price, later, feeBp = 0) => (1e4 * side * (later - price)) / price - feeBp;

// Waits for each registered item until the data clock passes t + h, then hands it to `done(item, laterPrice)`.
// Feed every reference update with tick(ts, price), in time order. Items must be registered in time order.
export function createHorizon(hMs, done) {
  const q = [];
  let head = 0, last = null;
  return {
    add(item) { q.push(item); },        // item.ts = when it happened
    tick(ts, price) {
      while (head < q.length && q[head].ts + hMs < ts) { if (last !== null) done(q[head], last); head++; }
      if (head > 4096 && head * 2 > q.length) { q.splice(0, head); head = 0; }
      last = price;
    },
    pending: () => q.length - head,
  };
}
