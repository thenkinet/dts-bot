// signals/research/ema-cross-study.js: EMA crossover on time bars, volume bars and a hybrid of the two (DTS Signals).
// Research only: shadow, never trades, no network, no clock (time comes from the data).
//
// Thierry's idea (19 Dec 2026): fast EMA on VOLUME bars, slow EMA on TIME bars, all other settings equal. Fast crosses
// above slow = long, below = short (stop and reverse, always in the market). Compared with plain crossovers on time
// bars only and volume bars only, so "time logic vs volume logic" is answered on the same data.
//
// Input: one day at a time as arrays on a fixed step (default 100 ms, Thierry's choice): last Binance perp trade price
// and BTC traded in each step, built from aggTrades. Optional best bid / ask arrays on the same step (the Paradex
// retail book, forward-filled) turn every fill into an IOC at the touch: buy at the ask, sell at the bid.
//
// Clocks
//  - Time bar: 1 minute, close = last price of the minute. Only closed bars feed the EMA (never the forming bar).
//  - Volume bar: closes when `size` BTC have traded; size = median volume of the last `medianN` 1-minute bars,
//    refreshed each minute (Thierry: "p50 of last n time bars"). Busy minutes give several bars, quiet ones none.
//    sizing 'mean' uses the mean instead: one-minute volume is skewed, so the median makes ~1.5x more volume bars
//    than 1-minute bars; the mean makes about as many (Thierry, 22 Dec: same bar count for a fair comparison).
//    A crossing can therefore fire at the end of any step in which a volume bar closes.
// Strategies (EMA alpha = 2 / (N + 1) on bar closes), for each N:
//  - H  (Thierry's): EMA_N on volume bars vs EMA_N on time bars.
//  - H4: EMA_N on volume bars vs EMA_4N on time bars (classic fast/slow gap, hybrid clocks).
//  - T : EMA_N vs EMA_4N, both on time bars.
//  - V : EMA_N vs EMA_4N, both on volume bars.
// Fill: `delaySteps` after the signal (no look-ahead; covers the Binance -> signals room -> engine -> Paradex path).
//   Without bid/ask: at the Binance last price (gross; costs are applied afterwards from the flip count).
//   With bid/ask: IOC at the Paradex touch, so the spread cost is inside the P&L. Paradex retail fee: 0 (Thierry).
// Paradex Retail order limits (3/s, 30/min, 500/h, 2,000/day; src/order-budget.js) are obeyed per strategy: an order
// that would break one waits for the next step (counted as `held`). One crossing = one IOC (reverse in one order).
// P&L in bp of a 1-unit position; open positions are marked at each day end (last price, or mid with a book).

const ema = (n) => ({ a: 2 / (n + 1), v: null, k: 0, n });
const upd = (e, x) => { e.v = e.v === null ? x : e.v + e.a * (x - e.v); e.k++; };
const ready = (e) => e.k >= e.n;        // the first N bars are warm-up

function median(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export const RETAIL_LIMITS = [[1000, 3], [60000, 30], [3600000, 500], [86400000, 2000]];   // [window ms, max orders]

export function createEmaCrossStudy({ Ns = [5, 10, 20, 50, 100], medianN = 60, stepMs = 100, delaySteps = 5, markMs = [60000, 600000], limits = RETAIL_LIMITS, pairs = null, sizing = 'median' } = {}) {
  const perMin = 60000 / stepMs, perSec = Math.max(1, Math.round(1000 / stepMs));
  const lim = limits.map(([ms, max]) => [ms / stepMs, max]);
  const canSend = (st) => {
    const t = st.sent;
    for (const [w, max] of lim) { let c = 0; for (let i = t.length - 1; i >= 0 && t[i] > clock - w; i--) if (++c >= max) return false; }
    return true;
  };
  const markSteps = markMs.map((m) => m / stepMs);
  const tE = new Map(), vE = new Map();
  const getT = (n) => { if (!tE.has(n)) tE.set(n, ema(n)); return tE.get(n); };
  const getV = (n) => { if (!vE.has(n)) vE.set(n, ema(n)); return vE.get(n); };
  const strat = [];
  // pairs (optional): explicit fast/slow lengths, e.g. [[5, 10]] (Thierry, 22 Dec: traditional fast/slow), run on
  // time bars (T5/10), volume bars (V5/10) and the hybrid (H5/10: fast on volume bars, slow on time bars).
  if (pairs) for (const [f, sl] of pairs) {
    strat.push({ id: `T${f}/${sl}`, fast: getT(f), slow: getT(sl) });
    strat.push({ id: `V${f}/${sl}`, fast: getV(f), slow: getV(sl) });
    strat.push({ id: `H${f}/${sl}`, fast: getV(f), slow: getT(sl) });
  }
  else for (const N of Ns) {
    strat.push({ id: `H-${N}`, fast: getV(N), slow: getT(N) });
    strat.push({ id: `H4-${N}`, fast: getV(N), slow: getT(4 * N) });
    strat.push({ id: `T-${N}`, fast: getT(N), slow: getT(4 * N) });
    strat.push({ id: `V-${N}`, fast: getV(N), slow: getV(4 * N) });
  }
  for (const s of strat) Object.assign(s, { want: 0, pos: 0, ref: null, pend: [], days: [], flips: 0, held: 0, sent: [], mk: markMs.map(() => [0, 0]), mq: markMs.map(() => []) });
  const vEs = [...vE.values()], tEs = [...tE.values()];

  const minVols = [];
  let clock = 0, size = null, acc = 0, minAcc = 0, last = null, volBars = 0, timeBars = 0, spreadSum = 0, spreadN = 0, pendCount = 0;

  // px, vol: per-step arrays for one day (px 0 = no trade). bid, ask: optional per-step touch (0 = none).
  function pushDay(px, vol, score = true, bid = null, ask = null) {
    const n = px.length;
    const day = new Float64Array(strat.length);
    const book = (k) => bid !== null && bid[k] > 0 && ask[k] > 0;
    const midAt = (k) => (book(k) ? (bid[k] + ask[k]) / 2 : last);
    let opened = false;
    for (let k = 0; k < n; k++, clock++) {
      if (px[k] > 0) last = px[k];
      if (last === null) continue;
      if (!opened) { opened = true; const m = midAt(k); for (const st of strat) if (st.pos) st.ref = m; }   // carry in
      // 1. fills due now
      if (pendCount) {
        pendCount = 0;
        for (let i = 0; i < strat.length; i++) {
          const st = strat[i];
          // only the latest due wish counts (a wish that flipped back while waiting is dropped)
          let to = null;
          while (st.pend.length && st.pend[0].at <= clock) to = st.pend.shift().to;
          if (to !== null && to !== st.pos) {
            if (!canSend(st)) { if (score) st.held++; st.pend.unshift({ at: clock + 1, to }); }
            else {
              st.sent.push(clock); if (st.sent.length > 2100) st.sent.splice(0, 100);
              const hasBook = book(k), mid = midAt(k);
              const fill = hasBook ? (to > st.pos ? ask[k] : bid[k]) : last;
              if (hasBook && score) { spreadSum += (1e4 * (ask[k] - bid[k])) / mid; spreadN++; }
              if (st.pos) { day[i] += st.pos * 1e4 * Math.log(fill / st.ref); if (score) st.flips++; }
              st.pos = to; st.ref = fill;
              if (score) for (const q of st.mq) q.push({ at: clock, px: mid, side: to });
            }
          }
          pendCount += st.pend.length;
        }
      }
      // 2. markouts of each fill against the mid (or last price) at fixed horizons, checked once a second
      if (k % perSec === 0) for (const st of strat) {
        for (let j = 0; j < markSteps.length; j++) {
          const q = st.mq[j];
          while (q.length && q[0].at + markSteps[j] <= clock) { const it = q.shift(); st.mk[j][0]++; st.mk[j][1] += it.side * 1e4 * Math.log(midAt(k) / it.px); }
        }
      }
      // 3. volume clock
      let vClosed = 0;
      const v = vol[k];
      if (v > 0) {
        minAcc += v;
        if (size) { acc += v; while (acc >= size) { acc -= size; vClosed++; } }
        for (let c = 0; c < vClosed; c++) for (const e of vEs) upd(e, last);
        if (score) volBars += vClosed;
      }
      // 4. time clock (the minute ends with this step)
      const tClosed = (k + 1) % perMin === 0;
      if (tClosed) {
        for (const e of tEs) upd(e, last);
        minVols.push(minAcc); if (minVols.length > medianN) minVols.shift();
        minAcc = 0;
        if (minVols.length >= Math.min(medianN, 10)) { const m = sizing === 'mean' ? minVols.reduce((a, b) => a + b, 0) / minVols.length : median(minVols); if (m > 0) size = m; }
        if (score) timeBars++;
      }
      // 5. signals, re-evaluated whenever one of a strategy's clocks ticked
      if (vClosed || tClosed) {
        for (const st of strat) {
          if (!ready(st.fast) || !ready(st.slow)) continue;
          const w = st.fast.v > st.slow.v ? 1 : st.fast.v < st.slow.v ? -1 : st.want;
          if (w !== st.want) { st.want = w; st.pend.push({ at: clock + delaySteps, to: w }); pendCount++; }
        }
      }
    }
    // mark open positions at the day's last mid / price
    let endPx = last;
    for (let k = n - 1; k >= 0; k--) if (book(k)) { endPx = (bid[k] + ask[k]) / 2; break; }
    strat.forEach((st, i) => {
      if (st.pos && st.ref) day[i] += st.pos * 1e4 * Math.log(endPx / st.ref);
      st.ref = endPx;
      if (score) st.days.push(day[i]);
    });
  }

  return {
    pushDay,
    result: () => ({
      volBars, timeBars, spreadBp: spreadN ? spreadSum / spreadN : null,
      s: strat.map((st) => ({ id: st.id, days: st.days, flips: st.flips, held: st.held, mk: st.mk })),
    }),
  };
}

// Report numbers. costBp = cost per side (fee + half spread) in bp, for runs filled at the last price; a flip trades
// 2 units (close + open). For IOC runs (bid/ask given) use costBp = 0: the spread is already paid.
export function summarize(r, costBp = 0) {
  return r.s.map((x) => {
    const d = x.days, n = d.length;
    const mean = d.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
    const net = mean - (x.flips / n) * 2 * costBp;
    return {
      id: x.id, days: n, flipsPerDay: x.flips / n, grossBpDay: mean, netBpDay: net,
      sharpeAnn: sd > 0 ? (net / sd) * Math.sqrt(365) : null, daysUp: d.filter((v) => v > 0).length / n,
      bpPerFlip: x.flips ? (mean * n) / x.flips : null,
      mk: x.mk.map(([c, s]) => (c ? s / c : null)),
    };
  });
}
