// signals/lib/volume-bars.js: the volume clock (DTS Signals). Plain maths: no network, no clock of its own.
//
// A bar closes each time `size` BTC have traded. A trade that crosses the boundary is split, so every bar holds
// exactly `size` (needed for VPIN, whose buckets must be equal). Each bar keeps the taker buy and sell volume,
// which the Binance perp gives exactly (no estimation, unlike the original VPIN paper).
//
// A trade is { ts (ms), price, qty (BTC), side: +1 taker buy, -1 taker sell }.

// One bar a minute on average: typical daily volume / 1,440 (white paper section 6).
export const barSizeFromDailyVolume = (dailyVolume, barsPerDay = 1440) => dailyVolume / barsPerDay;

export function createVolumeBars({ size }) {
  if (!(size > 0)) throw new Error('volume bar size must be > 0');
  let bar = null;
  const open = (t) => ({ tsOpen: t.ts, tsClose: t.ts, open: t.price, high: t.price, low: t.price, close: t.price, buy: 0, sell: 0, n: 0 });
  return {
    size,
    // Feeds one trade; returns the bars it closed (usually none, sometimes one, several for a very large trade).
    push(t) {
      const closed = [];
      let left = t.qty;
      while (left > 0) {
        if (!bar) bar = open(t);
        const room = size - (bar.buy + bar.sell);
        const take = Math.min(left, room);
        if (t.side > 0) bar.buy += take; else bar.sell += take;
        bar.tsClose = t.ts; bar.close = t.price; bar.n++;
        if (t.price > bar.high) bar.high = t.price;
        if (t.price < bar.low) bar.low = t.price;
        left -= take;
        if (bar.buy + bar.sell >= size - 1e-12) { closed.push(bar); bar = null; }
      }
      return closed;
    },
    current: () => bar,
  };
}
