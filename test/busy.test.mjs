// busy.test.mjs: the engine-busy gauge (busy.js) on a fake clock.
import assert from 'node:assert/strict';
import { BusyGauge, summariseMinute, describeBusy } from '../src/busy.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

t('a timer on time = 0 ms delay; a late one = how late', () => {
  let now = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  const g = new BusyGauge({ now: () => now, every: () => 1, stopEvery: () => {} }).start();
  for (let i = 0; i < 10; i++) { now += 50; g.tick(); }
  now += 150; g.tick();                      // the engine was busy 100 ms
  assert.deepEqual(g.delays.slice(-2), [0, 100]);
});
t('minutes close with p50, p99, max and late ticks; the hour keeps the worst', () => {
  let now = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  const rows = [];
  const g = new BusyGauge({ now: () => now, every: () => 1, stopEvery: () => {}, onMinute: (r) => rows.push(r) }).start();
  for (let i = 0; i < 1200; i++) { now += i === 600 ? 147 : 50; g.tick(); }   // one 97 ms stall in minute 1
  for (let i = 0; i < 1200; i++) { now += 50; g.tick(); }
  assert.equal(rows.length, 2);
  assert.equal(rows[0].max, 97);
  assert.equal(rows[0].late, 1);
  assert.equal(rows[0].p50, 0);
  const s = g.status();
  assert.equal(s.hour.max, 97);
  assert.match(describeBusy(s), /worst single 97 ms/);
});
t('summary of an empty minute and the first-minute text', () => {
  assert.equal(summariseMinute(0, []).max, null);
  assert.match(describeBusy(null), /measuring/);
});
t('a broken log line never breaks the gauge', () => {
  let now = 0;
  const g = new BusyGauge({ now: () => now, every: () => 1, stopEvery: () => {}, onMinute: () => { throw new Error('x'); } }).start();
  for (let i = 0; i < 2500; i++) { now += 50; g.tick(); }
  assert.ok(g.minutes.length >= 1);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
