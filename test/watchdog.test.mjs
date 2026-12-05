// watchdog.test.mjs (PR #137): the engine watch (src/watchdog.js) and the time limit helper (common.js timed).
import assert from 'node:assert/strict';
import { engineWatch, WATCH_REPEAT_MS } from '../src/watchdog.js';
import { timed } from '../src/common.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };

await t('timed: answers pass through; a call that never answers fails with a plain reason', async () => {
  assert.equal(await timed(Promise.resolve(7), 50, 'x'), 7);
  await assert.rejects(() => timed(new Promise(() => {}), 30, 'engine'), /engine: no answer in 0 s/);
  await assert.rejects(() => timed(Promise.reject(new Error('boom')), 30, 'x'), /boom/);
});

await t('watch: fine = quiet; stuck = one CRITICAL, repeated hourly; back = one INFO', async () => {
  let file = null, clock = 1_000_000;
  const alerts = [];
  const run = (ping) => engineWatch({ ping, load: async () => file, save: async (s) => { file = s; }, alert: async (l, x) => alerts.push([l, x]), now: () => clock });
  const ok = () => Promise.resolve(), stuck = () => Promise.reject(new Error('engine: no answer in 15 s'));
  assert.deepEqual(await run(ok), { ok: true });
  assert.equal(alerts.length, 0); assert.equal(file, null, 'nothing written while all is well');
  assert.equal((await run(stuck)).alerted, true);
  assert.equal(alerts[0][0], 'critical'); assert.match(alerts[0][1], /ENGINE NOT ANSWERING \(engine: no answer in 15 s\)/);
  clock += 600_000;
  assert.equal((await run(stuck)).alerted, false, 'not again 10 min later');
  clock += WATCH_REPEAT_MS;
  assert.equal((await run(stuck)).alerted, true, 'again after an hour');
  assert.match(alerts.at(-1)[1], /since 70 min/);
  clock += 600_000;
  assert.equal((await run(ok)).recovered, true);
  assert.deepEqual(alerts.at(-1), ['info', 'Engine answering again (it did not answer for about 80 min).']);
  assert.equal(file.downSince, null);
  assert.deepEqual(await run(ok), { ok: true }); assert.equal(alerts.length, 3);
});

await t('watch: an unreadable watch file never stops the alert', async () => {
  const alerts = [];
  await engineWatch({ ping: () => Promise.reject(new Error('x')), load: () => Promise.reject(new Error('r2 down')), save: async () => {}, alert: async (l) => alerts.push(l) });
  assert.deepEqual(alerts, ['critical']);
});

console.log(fails ? `\n${fails} watchdog check(s) FAILED` : '\nAll watchdog checks passed');
process.exit(fails ? 1 : 0);
