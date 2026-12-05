// indicators.test.mjs: the shared indicators every strategy can ask for (src/indicators.js, quantpylib review item 3).
import assert from 'node:assert/strict';
import { Indicators, KEEP_MIN, STALE_MIN } from '../src/indicators.js';
import { StrategyRunner } from '../src/runner.js';
import { PaperOms } from '../src/paper-oms.js';
import { STRATEGY_SLOTS } from '../src/slots.js';
import { SlotReplay, PortfolioReplay } from '../src/replay-quotes.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const MIN = 60_000;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

// Feed a price per minute (sampled every second): closes = those prices.
function fed(prices, ind = new Indicators()) {
  let tt = 0;
  for (const p of prices) for (let s = 0; s < 60; s++, tt += 1000) ind.onRef(tt, p);
  ind.onRef(tt, prices[prices.length - 1]);   // the next minute starts: the last one closes
  return ind;
}

t('a minute closes at the last price seen in it; no price (null, 0) is ignored; at most KEEP_MIN closes', () => {
  const ind = new Indicators();
  ind.onRef(0, 100); ind.onRef(30_000, 101); ind.onRef(59_900, null); ind.onRef(59_950, 0);
  assert.equal(ind.count(), 0, 'the first minute is still open');
  ind.onRef(MIN, 102);
  assert.deepEqual(ind.lastCloses(), [101]);
  ind.onRef(3 * MIN + 5, 103);   // two quiet minutes: one close (for minute 1), no invented ones
  assert.deepEqual(ind.lastCloses(), [101, 102]);
  const big = fed(Array.from({ length: KEEP_MIN + 30 }, (_, i) => 1000 + i));
  assert.equal(big.count(), KEEP_MIN);
  assert.equal(big.lastCloses(1)[0], 1000 + KEEP_MIN + 29);
});

t('ema: weight 2/(n+1) from the oldest close (the same formula trend-ema used); sma, move and volatility on known numbers', () => {
  const p = [100, 102, 101, 104, 103, 105];
  const ind = fed(p);
  let e = p[0]; for (const x of p.slice(1)) e += (2 / 4) * (x - e);
  near(ind.ema(3), e);
  near(ind.sma(3), (104 + 103 + 105) / 3);
  assert.equal(ind.sma(10), null, 'not enough closes yet');
  near(ind.retBps(2), (105 / 104 - 1) * 10_000);
  const r = [1, 2, 3, 4, 5].map((i) => Math.log(p[i] / p[i - 1]) * 10_000), m = r.reduce((a, b) => a + b) / 5;
  near(ind.volBps(5), Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / 4));
  assert.equal(ind.volBps(6), null);
});

t('computed only when asked, once per minute: the answer is kept until the next close', () => {
  const ind = fed([100, 101, 102]);
  const a = ind.ema(2);
  ind.closes[0] = 1;   // a changed history is not seen until the next close (the cached answer is used)
  assert.equal(ind.ema(2), a);
  ind.onRef(10 * MIN, 103);
  assert.notEqual(ind.ema(2), a, 'a new close clears the kept answers');
});

t('trade flow and imbalance over a window: taker buys minus sells over their sum, null under minN trades', () => {
  const ind = new Indicators();
  for (let i = 0; i < 6; i++) ind.onTrade({ at: 1000 + i * 1000, px: 60_000, sz: 0.01, side: i < 4 ? 'BUY' : 'SELL' });
  const f = ind.flow(7000, 60_000);
  assert.deepEqual({ n: f.n, buy: f.buy, sell: f.sell }, { n: 6, buy: 0.04, sell: 0.02 });
  near(f.usd, 3600, 1e-6);
  near(ind.imbalance(7000, 60_000), 1 / 3);
  assert.equal(ind.imbalance(7000, 2500), null, 'only 2 trades in the last 2.5 s');
  assert.equal(ind.imbalance(7000, 2500, 2), -1, 'both sells');
  ind.onTrade({ at: 20 * MIN, px: 60_000, sz: 0.01, side: 'SELL' });
  assert.equal(ind.trades.length, 1, 'trades older than 15 min are dropped');
  ind.onTrade({ at: 20 * MIN, px: 0, sz: 1, side: 'BUY' });
  assert.equal(ind.trades.length, 1, 'a trade without a price is ignored');
});

t('save and read back (engine restart): kept when the engine was down under STALE_MIN minutes, closes made meanwhile kept after', () => {
  const a = fed([100, 101, 102, 103]);
  const saved = a.save(), last = saved.minutes[saved.minutes.length - 1];
  const b = new Indicators();
  b.onRef((last + 2) * MIN, 104); b.onRef((last + 3) * MIN, 105);   // one close made before the read came back
  assert.equal(b.load(saved, (last + 3) * MIN), 5);
  assert.deepEqual(b.lastCloses(), [100, 101, 102, 103, 104]);
  assert.equal(new Indicators().load(saved, (last + STALE_MIN + 1) * MIN), 0, 'too old: not used');
  assert.equal(new Indicators().load({ v: 2 }, 0), 0);
  assert.equal(new Indicators().load(null, 0), 0);
});

t('a slot sees the indicators in ctx.ind (read-only use); a strategy that never asks costs nothing', () => {
  const ind = fed([100, 101, 102]), seen = [];
  const peek = { name: 'peek', defaults: {}, init: () => ({}), want: (ctx) => { seen.push(ctx.ind.count()); return { orders: [] }; } };
  const market = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: 100, apiBid: 99, apiAsk: 101, reference: { price: 100 } }) };
  const r = new StrategyRunner({ id: 'x', strategy: 'peek', account: 'solo', budget: { lot: 0.0002, maxPos: 0.001, ordersPerHour: 100 } }, { strategy: peek, market, oms: new PaperOms(), ind });
  r.tick(5 * MIN);
  assert.deepEqual(seen, [3]);
  assert.equal(ind.cache.size, 0, 'nothing computed');
});

// /replay feeds the indicators by the same rule as live: the reference at each 100 ms tick, every Paradex trade.
function events(minutes, slope = 0) {
  const ev = [];
  for (let k = 0; k < minutes * 60; k++) {
    const at = 1_800_000_000_000 + k * 1000, px = 60_000 + (slope * k) / 60;
    ev.push({ at, kind: 'ref', px, src: 'perp', perp: px, spot: px - 5 });
    ev.push({ at, kind: 'paradex', level: px, bid: px - 3, ask: px + 3, vamp: px, retailVamp: null, rb: null, ra: null });
    if (k % 10 === 0) ev.push({ at: at + 1, kind: 'trade', px, sz: 0.001, side: k % 20 ? 'SELL' : 'BUY', rpi: false, rpiKnown: true });
  }
  return ev;
}

t('replay: a solo slot and the portfolio slots get one fed set of indicators (closes, trades), shared by the account\'s slots', () => {
  const ev = events(30, 3);
  const solo = new SlotReplay(STRATEGY_SLOTS.find((s) => s.id === 'fsq')).feed(ev);
  assert.equal(solo.ind.count(), 29);
  assert.ok(solo.ind.trades.length > 0);
  const pf = new PortfolioReplay(STRATEGY_SLOTS.filter((s) => ['pfa', 'trd'].includes(s.id))).feed(ev);
  assert.ok(pf.members.every((x) => x.runner.ind === pf.ind), 'one set for the whole account');
  assert.deepEqual(pf.ind.lastCloses(), solo.ind.lastCloses(), 'same closes from the same data');
  const trd = pf.members.find((x) => x.slot.id === 'trd');
  assert.match(trd.runner.last.note, /fast .* vs slow/, 'the trend follower warmed up on the replay\'s closes');
});

t('describe: one line for /strategies', () => {
  const ind = fed(Array.from({ length: 25 }, (_, i) => 60_000 + i));
  assert.match(ind.describe(25 * MIN), /Shared indicators: 25 minute closes .*volatility .* bp\/min \(20 min\)/);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
