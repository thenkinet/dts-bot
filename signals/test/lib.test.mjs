// signals/lib tests (volume bars, directional VPIN, percentiles, markouts, VPIN study). Run: node signals/test/lib.test.mjs
import assert from 'node:assert/strict';
import { createVolumeBars, barSizeFromDailyVolume } from '../lib/volume-bars.js';
import { createDirectionalVpin } from '../lib/vpin.js';
import { createRollingPercentile } from '../lib/percentile.js';
import { markoutBp, createHorizon } from '../lib/markouts.js';
import { createVpinStudy, mergeResults, summarize } from '../research/vpin-study.js';
import { createEmaCrossStudy, summarize as summarizeEma } from '../research/ema-cross-study.js';

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, `${a} != ${b}`);

// 1. Volume bars: exact size, split trades, taker sides kept.
{
  assert.equal(barSizeFromDailyVolume(144000), 100);
  const vb = createVolumeBars({ size: 10 });
  assert.deepEqual(vb.push({ ts: 1, price: 100, qty: 4, side: 1 }), []);
  const out = vb.push({ ts: 2, price: 101, qty: 25, side: -1 });   // 6 closes bar 1, 10 = bar 2, 9 left
  assert.equal(out.length, 2);
  assert.equal(out[0].buy, 4); assert.equal(out[0].sell, 6); assert.equal(out[0].close, 101); assert.equal(out[0].high, 101);
  assert.equal(out[1].sell, 10); assert.equal(out[1].buy, 0);
  assert.equal(vb.current().sell, 9);
  assert.throws(() => createVolumeBars({ size: 0 }));
}
// 2. Directional VPIN: T, D, C.
{
  const v = createDirectionalVpin({ n: 2 });
  let r = v.update({ buy: 10, sell: 0 });
  assert.equal(r.ready, false); near(r.T, 1); near(r.D, 1); near(r.C, 1);
  r = v.update({ buy: 0, sell: 10 });            // one all-buy, one all-sell: toxic but two-sided
  assert.equal(r.ready, true); near(r.T, 1); near(r.D, 0); near(r.C, 0);
  r = v.update({ buy: 2, sell: 8 });             // window = [sell 10, 2/8]: T = (1+0.6)/2, D = (-1-0.6)/2
  near(r.T, 0.8); near(r.D, -0.8); near(r.C, -1);
  r = v.update({ buy: 5, sell: 5 }); near(r.T, 0.3); near(r.D, -0.3);
}
// 3. Rolling percentile: rank against the last `size` values only.
{
  const p = createRollingPercentile({ size: 4 });
  assert.equal(p.rank(1), null);
  for (const x of [1, 2, 3, 4]) p.add(x);
  near(p.rank(3.5), 0.75); near(p.rank(0), 0);
  p.add(10);                                     // 1 drops out: [2,3,4,10]
  near(p.rank(2.5), 0.25); assert.equal(p.count(), 4);
}
// 4. Markouts: sign, fee, and the horizon uses the last price at or before t + h.
{
  near(markoutBp(1, 100, 101), 100); near(markoutBp(-1, 100, 101, 4.5), -104.5);
  const got = [];
  const h = createHorizon(1000, (it, later) => got.push([it.id, later]));
  h.tick(0, 100); h.add({ id: 'a', ts: 0 });
  h.tick(500, 101); h.add({ id: 'b', ts: 500 });
  h.tick(1000, 102);                              // a is due at 1000: not yet past
  h.tick(1600, 103);                              // passes a (1000) and b (1500): both read 102
  assert.deepEqual(got, [['a', 102], ['b', 102]]);
  assert.equal(h.pending(), 0);
}
// 5. Study: a market where buyers always push the price up for 1 minute. Makers selling into it lose; the virtual
//    trade in D's direction wins; results merge across days.
{
  const runDay = (seed) => {
    const s = createVpinStudy({ nSlow: 5, nFast: 5, pctWindow: 50 });
    s.newDay(1440 * 10);                         // 10 BTC bars
    let price = 100, ts = seed;
    for (let i = 0; i < 20000; i++) {
      ts += 200;
      const pushUp = Math.floor(ts / 600000) % 2 === 0;          // 10-minute regimes: one-sided buying, then two-sided
      const side = pushUp ? 1 : (i % 2 ? 1 : -1);
      if (pushUp) price *= 1.00002; else price *= i % 2 ? 1.00001 : 0.99999;
      s.push({ ts, price, qty: 1, side });
    }
    return s.result();
  };
  const merged = mergeResults(mergeResults(null, runDay(0)), runDay(5e6));
  const r = summarize(merged);
  assert.equal(r.trades, 40000);
  assert.ok(r.virtual.n > 0, 'virtual trades fired');
  assert.ok(r.virtual.mo1m > 0, `virtual trade in D's direction should win here (${r.virtual.mo1m})`);
  assert.ok(r.againstD.mo1m < r.withD.mo1m, 'fills against the push are worse');
  const top = r.bySlowT.filter((d) => d.btc > 0).at(-1), bottom = r.bySlowT.find((d) => d.btc > 0);
  assert.ok(top.mo1m < bottom.mo1m, 'top T decile has worse maker markouts');
  assert.ok(r.volBars.n > 100 && r.timeBars.n > 50);
}
// 6. EMA crossover study: long smooth trends make every crossover win before costs; an IOC at a 4 bp-wide book pays
//    the spread on each flip; a too-busy strategy is held back by the Paradex Retail limits.
{
  const S = 864000, mk = (book) => {
    const st = createEmaCrossStudy({ Ns: [5] });
    for (let d = 0; d < 2; d++) {
      const px = new Float64Array(S), vol = new Float64Array(S), bid = new Float64Array(S), ask = new Float64Array(S);
      for (let k = 0; k < S; k++) {
        const t = d * S + k, phase = (t / 36000) % 2 < 1 ? 1 : -1;   // 1-hour up and down legs
        px[k] = 50000 * Math.exp(phase * ((t % 36000) / 36000) * 0.01 + (phase < 0 ? 0.01 : 0));
        vol[k] = k % 3 === 0 ? 1 : 0; bid[k] = px[k] * (1 - 2e-4); ask[k] = px[k] * (1 + 2e-4);
      }
      st.pushDay(px, vol, d > 0, book ? bid : null, book ? ask : null);
    }
    return st.result();
  };
  const gross = summarizeEma(mk(false)), ioc = mk(true);
  const t5 = gross.find((x) => x.id === 'T-5');
  assert.ok(t5.flipsPerDay > 10 && t5.grossBpDay > 0, `trend legs: T-5 wins gross (${t5.grossBpDay})`);
  near(ioc.spreadBp, 4, 1e-6);
  const t5i = summarizeEma(ioc).find((x) => x.id === 'T-5');
  assert.ok(t5i.grossBpDay < t5.grossBpDay - 3 * t5.flipsPerDay, 'each IOC flip pays about the 4 bp spread');
  const busy = createEmaCrossStudy({ Ns: [5], limits: [[3600000, 1]] });   // 1 order an hour
  const px = new Float64Array(S), vol = new Float64Array(S);
  for (let k = 0; k < S; k++) { px[k] = 50000 * (1 + 0.001 * Math.sin(k / 300)); vol[k] = 1; }
  busy.pushDay(px, vol, true);
  const h = busy.result().s.find((x) => x.id === 'T-5');
  assert.ok(h.held > 0, 'orders over the limit wait');
  assert.ok(h.flips <= 24, 'never more than one order an hour');
  // explicit fast/slow pairs: one strategy per clock (1-min, volume, mixed)
  const pr = createEmaCrossStudy({ pairs: [[5, 10]] });
  pr.pushDay(px, vol, true);
  assert.deepEqual(pr.result().s.map((x) => x.id), ['T5/10', 'V5/10', 'H5/10']);
  assert.ok(pr.result().s[0].flips > 0, 'T5/10 crosses on a sine wave');
  // mean sizing: on skewed minute volumes the mean makes fewer volume bars than the median
  const skew = new Float64Array(px.length).fill(0);
  for (let k = 0; k < skew.length; k += 600) skew[k] = (k / 600) % 5 === 0 ? 10 : 1;
  const md = createEmaCrossStudy({ pairs: [[5, 10]] }), mn = createEmaCrossStudy({ pairs: [[5, 10]], sizing: 'mean' });
  md.pushDay(px, skew, true); mn.pushDay(px, skew, true);
  assert.ok(mn.result().volBars < md.result().volBars, 'mean sizing gives fewer volume bars');
}
console.log('signals lib tests passed');
