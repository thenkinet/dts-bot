// signals/research/vpin-study.js: replay study of volume bars + directional VPIN, scored with markouts
// (DTS Signals; white paper sections 6, 8 and 11 step 0-1). Research only: shadow, never trades, no network, no clock.
//
// Feed it Binance perp trades in time order with push(trade); call newDay(previousDayVolume) at each day start and
// setScoring(false) during warm-up. result() gives small sums only, so days can be merged with mergeResults().
//
// What is measured (all markouts in bp, quantity-weighted, reference = Binance perp last trade price):
//  1. Maker view of every market trade: the resting side earned -taker side x move. Grouped by the decile of
//     slow T, fast T and plain volume speed known BEFORE the trade (last closed bar), so there is no look-ahead.
//     Gate (paper, step 1): top decile of T >= 1 bp worse at 1 min than the bottom decile; T beats plain volume.
//  2. "Against D": when slow T >= p90, maker fills against the push (maker sells while D > 0) vs with it.
//  3. Virtual taker trade in D's direction at each slow bar close when T >= p90 and |C| >= 0.7 (test 3),
//     after the 4.5 bp Pro taker fee. Also without the C filter.
//  4. Volume bars vs 1-minute time bars: lag-1 autocorrelation and excess kurtosis of returns (step 0 gate).
import { createVolumeBars } from '../lib/volume-bars.js';
import { createDirectionalVpin } from '../lib/vpin.js';
import { createRollingPercentile } from '../lib/percentile.js';
import { markoutBp, createHorizon } from '../lib/markouts.js';

export const TAKER_FEE_BP = 4.5;   // Pro taker fee (white paper 8a)
export const HORIZONS = [1000, 60000];

const moments = () => ({ n: 0, s1: 0, s2: 0, s3: 0, s4: 0, lag: 0, prev: null });
const addRet = (m, r) => { m.n++; m.s1 += r; m.s2 += r * r; m.s3 += r ** 3; m.s4 += r ** 4; if (m.prev !== null) m.lag += r * m.prev; m.prev = r; };
const bin = () => ({ q: 0, m: [0, 0] });
const bins = (k) => Array.from({ length: k }, bin);
const trades = () => ({ n: 0, s: [0, 0], ss: [0, 0], win: [0, 0] });
const decile = (p) => (p === null ? -1 : Math.min(9, Math.floor(p * 10)));

export function createVpinStudy({ nSlow = 50, nFast = 30, fastPerBar = 10, pctWindow = 1440, tHigh = 0.9, cMin = 0.7 } = {}) {
  let slow, fast, scoring = true;
  const vSlow = createDirectionalVpin({ n: nSlow }), vFast = createDirectionalVpin({ n: nFast });
  const pSlow = createRollingPercentile({ size: pctWindow }), pFast = createRollingPercentile({ size: pctWindow });
  const pSpeed = createRollingPercentile({ size: pctWindow });
  const res = {
    bySlowT: bins(10), byFastT: bins(10), bySpeed: bins(10), against: bin(), withD: bin(),
    virtual: trades(), virtualNoC: trades(), volBars: moments(), timeBars: moments(), bars: 0, trades: 0, volume: 0,
  };
  // state known before each trade (last closed bar / bucket)
  let dS = -1, dF = -1, dV = -1, slowHigh = false, dSign = 0, lastBarClose = null, minute = null, minuteClose = null;

  const onMaker = (k) => (item, later) => {
    if (!item.score) return;
    const m = markoutBp(-item.side, item.price, later) * item.qty;
    for (const [arr, d] of [[res.bySlowT, item.dS], [res.byFastT, item.dF], [res.bySpeed, item.dV]]) if (d >= 0) { arr[d].m[k] += m; if (k === 0) arr[d].q += item.qty; }
    if (item.hi) { const b = item.against ? res.against : res.withD; b.m[k] += m; if (k === 0) b.q += item.qty; }
  };
  const onVirtual = (k) => (item, later) => {
    const net = markoutBp(item.side, item.price, later, TAKER_FEE_BP);
    for (const t of item.c ? [res.virtual, res.virtualNoC] : [res.virtualNoC]) { if (k === 0) t.n++; t.s[k] += net; t.ss[k] += net * net; if (net > 0) t.win[k]++; }
  };
  const maker = HORIZONS.map((h, k) => createHorizon(h, onMaker(k)));
  const virt = HORIZONS.map((h, k) => createHorizon(h, onVirtual(k)));

  return {
    // Bar size for the day = previous day's volume / 1,440. Partial bars are dropped at the day boundary.
    newDay(prevDayVolume) {
      const size = prevDayVolume / 1440;
      slow = createVolumeBars({ size }); fast = createVolumeBars({ size: size / fastPerBar });
      lastBarClose = null;
    },
    setScoring(on) { scoring = on; },
    push(t) {
      for (const h of maker) h.tick(t.ts, t.price);
      for (const h of virt) h.tick(t.ts, t.price);
      if (scoring) { res.trades++; res.volume += t.qty; }
      const against = dSign !== 0 && -t.side * dSign < 0;
      const item = { ts: t.ts, price: t.price, qty: t.qty, side: t.side, dS, dF, dV, hi: slowHigh, against, score: scoring };
      for (const h of maker) h.add(item);
      // 1-minute time bars from the same stream
      const mn = Math.floor(t.ts / 60000);
      if (minute !== null && mn !== minute && minuteClose !== null) {
        const prev = res._minPrev; if (prev && scoring) addRet(res.timeBars, Math.log(minuteClose / prev)); res._minPrev = minuteClose;
      }
      minute = mn; minuteClose = t.price;
      for (const b of fast.push(t)) {
        const v = vFast.update(b);
        if (v.ready) { dF = decile(pFast.rank(v.T)); pFast.add(v.T); }
      }
      for (const b of slow.push(t)) {
        const v = vSlow.update(b);
        const speed = (b.buy + b.sell) / Math.max(1, b.tsClose - b.tsOpen);
        dV = decile(pSpeed.rank(speed)); pSpeed.add(speed);
        if (lastBarClose !== null && scoring) addRet(res.volBars, Math.log(b.close / lastBarClose));
        lastBarClose = b.close;
        if (scoring) res.bars++;
        if (!v.ready) continue;
        const p = pSlow.rank(v.T); pSlow.add(v.T);
        dS = decile(p);
        slowHigh = p !== null && p >= tHigh;
        dSign = slowHigh ? Math.sign(v.D) : 0;
        if (slowHigh && scoring && v.D !== 0) {
          const it = { ts: b.tsClose, price: b.close, side: Math.sign(v.D), c: Math.abs(v.C) >= cMin };
          for (const h of virt) h.add(it);
        }
      }
    },
    result() { const r = { ...res }; delete r._minPrev; return JSON.parse(JSON.stringify(r)); },
  };
}

// Adds b's sums into a (both from result()).
export function mergeResults(a, b) {
  if (!a) return JSON.parse(JSON.stringify(b));
  const add = (x, y) => { for (const k of Object.keys(y)) { if (k === 'prev') continue; if (typeof y[k] === 'number') x[k] = (x[k] || 0) + y[k]; else if (y[k] && typeof y[k] === 'object') add(x[k], y[k]); } };
  add(a, b);
  return a;
}

// Turns merged sums into the report numbers.
export function summarize(r) {
  const avg = (b, k) => (b.q > 0 ? b.m[k] / b.q : null);
  const mom = (m) => {
    if (m.n < 3) return null;
    const mean = m.s1 / m.n, v = m.s2 / m.n - mean ** 2;
    const m4 = m.s4 / m.n - 4 * mean * m.s3 / m.n + 6 * mean ** 2 * m.s2 / m.n - 3 * mean ** 4;
    return { n: m.n, lag1: (m.lag / (m.n - 1) - mean ** 2) / v, exKurt: m4 / v ** 2 - 3 };
  };
  const tr = (t) => (t.n ? { n: t.n, mo1s: t.s[0] / t.n, mo1m: t.s[1] / t.n, win1m: t.win[1] / t.n,
    se1m: Math.sqrt(Math.max(0, t.ss[1] / t.n - (t.s[1] / t.n) ** 2) / t.n) } : { n: 0 });
  const dec = (arr) => arr.map((b, i) => ({ decile: i + 1, btc: b.q, mo1s: avg(b, 0), mo1m: avg(b, 1) }));
  return {
    trades: r.trades, volume: r.volume, bars: r.bars,
    volBars: mom(r.volBars), timeBars: mom(r.timeBars),
    bySlowT: dec(r.bySlowT), byFastT: dec(r.byFastT), bySpeed: dec(r.bySpeed),
    againstD: { btc: r.against.q, mo1s: avg(r.against, 0), mo1m: avg(r.against, 1) },
    withD: { btc: r.withD.q, mo1s: avg(r.withD, 0), mo1m: avg(r.withD, 1) },
    virtual: tr(r.virtual), virtualNoC: tr(r.virtualNoC),
  };
}
