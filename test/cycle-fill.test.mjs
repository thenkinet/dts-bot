// cycle-fill.test.mjs: Thierry 5 Dec: (1) a new cycle starts when the cycle time is up OR when the fair price has
// moved moveBps since the last cycle; (2) every slot measures its fill rate (/strategies, /replay).
import assert from 'node:assert/strict';
import { StrategyRunner, describeStrategies, MOVE_BPS, moveBps } from '../src/runner.js';
import { PaperOms } from '../src/paper-oms.js';
import { describeSlotReplay } from '../src/replay-quotes.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const LOT = 0.0002;
const slot = (x = {}) => ({ id: 'tst', strategy: 'count', account: 'solo', cycleMs: 1000, budget: { maxLots: 4, lot: LOT, ordersPerHour: 1000, dailyLossUsd: 10 }, ...x });
// A strategy that counts how often it is asked, quoting 5 bp around the fair price.
const counter = { name: 'count', label: 'Counter', defaults: {}, init: () => ({ asked: 0 }),
  want(ctx, cfg, st) { st.asked++; const f = ctx.market.apiVamp; return { orders: [{ side: 'BUY', price: Math.round(f * 0.9995 * 10) / 10, size: LOT }, { side: 'SELL', price: Math.round(f * 1.0005 * 10) / 10, size: LOT }] }; } };
function market(px = 60_000) {
  const mk = { px };
  mk.view = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.px, apiBid: mk.px - 100, apiAsk: mk.px + 100, reference: { price: mk.px, src: 'perp' } }) };
  return mk;
}

t('default move threshold is 2 bp; 0 or junk = time only', () => {
  assert.equal(MOVE_BPS, 2);
  assert.equal(moveBps({}), 2); assert.equal(moveBps({ moveBps: 0 }), 0); assert.equal(moveBps({ moveBps: 'x' }), 0); assert.equal(moveBps({ moveBps: 5 }), 5);
});

t('quiet market: one cycle per cycle time; a 3 bp jump starts a cycle at once; 1 bp does not', () => {
  const mk = market(), r = new StrategyRunner(slot(), { strategy: counter, market: mk.view, oms: new PaperOms() });
  for (let i = 0; i < 10; i++) r.tick(i * 100);          // 0..900 ms, quiet
  assert.equal(r.state.asked, 1);
  mk.px *= 1.0001; r.tick(1000 - 50 + 0);                 // 1 bp at 950 ms: waits
  assert.equal(r.state.asked, 1);
  r.tick(1000);                                            // cycle time up
  assert.equal(r.state.asked, 2);
  mk.px *= 1.0003; r.tick(1100);                           // 3 bp jump 100 ms later: early cycle
  assert.equal(r.state.asked, 3);
  assert.equal(r.stats.moveCycles, 1);
  r.tick(1200);                                            // no further move: waits again
  assert.equal(r.state.asked, 3);
  assert.match(describeStrategies([r.status(1200)]), /or sooner when the fair price moves 2 bp \(1 early cycles\)/);
});

t('moveBps 0 = time only, as before', () => {
  const mk = market(), r = new StrategyRunner(slot({ moveBps: 0 }), { strategy: counter, market: mk.view, oms: new PaperOms() });
  r.tick(0); mk.px *= 1.001; r.tick(100); r.tick(200);
  assert.equal(r.state.asked, 1);
});

t('the order budget still wins: early cycles cannot send past it', () => {
  const mk = market(), r = new StrategyRunner(slot({ budget: { maxLots: 4, lot: LOT, ordersPerHour: 6, dailyLossUsd: 10 } }), { strategy: counter, market: mk.view, oms: new PaperOms() });
  for (let i = 0; i < 50; i++) { mk.px *= 1.0005; r.tick(i * 100); }   // 5 bp every tick: a cycle every tick
  assert.ok(r.stats.moveCycles >= 40);
  assert.ok(r.oms.counts.placed <= 6, `placed ${r.oms.counts.placed}`);
  assert.ok(r.stats.rateHeld > 0);
});

t('fill rate: fills/h since the start, in the last hour, share of placed orders filled; shown in /strategies and /replay', () => {
  const mk = market(), oms = new PaperOms(), r = new StrategyRunner(slot(), { strategy: counter, market: mk.view, oms });
  r.tick(0);
  assert.equal(r.fillRate(30_000).perHour, null);          // under a minute up
  // A trade through our bid at 30 min: one fill.
  oms.onTrade({ at: 1_800_000, px: 59_900, sz: 0.001, side: 'SELL' });
  const fr = r.fillRate(1_800_000);
  assert.equal(oms.counts.fills, 1);
  assert.equal(fr.perHour, 2);                              // 1 fill in half an hour
  assert.equal(fr.lastHour, 1);
  assert.equal(fr.ofOrders, 1 / 2);                         // 2 orders placed, 1 filled
  assert.equal(r.fillRate(1_800_000 + 3_600_001).lastHour, 0);
  assert.match(describeStrategies([r.status(1_800_000)]), /Fill rate: 2\.0 fills\/h since the start, 1 in the last hour; 50\.0% of the orders it placed got filled/);
  const txt = describeSlotReplay([{ st: r.status(1_800_000), minutes: 30, markoutBps: 0 }]);
  assert.match(txt, /fill\/h fill%/);
  assert.match(txt, /tst count\s+1\s.*\s2\.0\s+50\s+solo/);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
