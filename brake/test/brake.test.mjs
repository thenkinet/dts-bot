// brake.test.mjs: the emergency brake against a pretend Paradex. No key, no network, no real order.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Paradex, toInt8 } from '../../src/paradex-client.js';
import { Brake } from '../src/brake.js';
import { Door } from '../src/index.js';
import worker from '../src/index.js';
import { Gate, brakeId } from '../src/gate.js';
import { PretendParadex, BTC, ETH } from './pretend-paradex.mjs';

const key = JSON.parse(readFileSync(new URL('../../test/vectors.json', import.meta.url)));   // throwaway test key
let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
console.log = ((log) => (...a) => { if (!String(a[0]).startsWith('brake:')) log(...a); })(console.log);
console.error = () => {};
// The client's own waits between two attempts cost no real time here; its 5-second limits stay.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms < 5_000 ? 0 : ms, ...a);

// One account, one brake, and a clock that jumps instead of waiting.
function setup(options = {}) {
  const clock = { t: 1_798_000_000_000 }, now = () => clock.t;
  const px = new PretendParadex({ now, ...options });
  globalThis.fetch = px.fetch;
  const store = new Map();
  const storage = {
    alarm: null,
    get: async (keys) => new Map(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
    put: async (o) => { for (const [k, v] of Object.entries(o)) store.set(k, structuredClone(v)); },
    setAlarm: async (at) => { storage.alarm = at; }, getAlarm: async () => storage.alarm,
  };
  const client = () => new Gate(new Paradex({ env: 'prod', account: key.account_address, privateKey: key.private_key }), now);
  const start = () => new Brake({ storage }, {}, { gate: client(), now, sleep: async (ms) => { clock.t += ms; w.every?.(); } });
  const w = {
    px, clock, storage, brake: start(), every: null,
    restart() { w.brake = start(); },
    minute() { clock.t += 60_000; return w.brake.look(); },
    // Cloudflare rings the alarm when its time has come
    async run(ms = 60_000) {
      const end = clock.t + ms;
      while (storage.alarm !== null && storage.alarm <= end) { clock.t = Math.max(clock.t, storage.alarm); storage.alarm = null; await w.brake.alarm(); }
      clock.t = Math.max(clock.t, end);
      return w.brake.status();
    },
  };
  return w;
}
const clean = (px) => assert.deepEqual(px.broken, []);

await t('close everything: quotes first, then the position, the stop last, and "closed" 3 s later', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.quote('BUY', '0.001'); px.quote('SELL', '0.001', { flags: ['REDUCE_ONLY'] }); const stop = px.stop('0.002');
  const r = await w.brake.close('Thierry');
  assert.equal(r.ok, true); assert.equal(r.job.done, false);
  const s = await w.run();
  assert.equal(s.job.done, true); assert.equal(px.size(), '0'); assert.equal(px.open().length, 0); clean(px);
  const words = px.said.map((x) => (x.order ? 'order' : x.cancel === stop ? 'stop' : 'quote'));
  assert.deepEqual(words, ['quote', 'quote', 'order', 'stop']);
  const { order } = px.said[2];
  assert.equal(order.side, 'SELL'); assert.equal(order.instruction, 'IOC'); assert.equal(order.price, '89100');   // 1% below 90,000
  assert.ok(s.job.doneAt - px.said.at(-1).at >= 3_000);
});

await t('a short position, and a second market, are closed too', async () => {
  const w = setup(), { px } = w;
  px.hold('-0.002'); px.stop('0.002', { side: 'BUY' }); px.hold('0.05', { market: ETH }); px.quote('BUY', '0.05', { market: ETH });
  await w.brake.close('Thierry');
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0'); assert.equal(px.size(ETH), '0'); assert.equal(px.open().length, 0); clean(px);
});

await t('cancel: the quotes go, the position and its stop stay', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.quote('BUY', '0.001'); px.stop('0.002');
  px.quote('SELL', '0.002', { type: 'STOP_LIMIT', flags: [] });          // a stop that could open a position is no protection
  await w.brake.cancel('guard');
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0.002'); assert.equal(px.stops().length, 1);
  assert.equal(px.said.filter((x) => x.order).length, 0); clean(px);
});

await t('"cancel" becomes "close" while it runs, and never the other way', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.quote('BUY', '0.001');
  await w.brake.cancel('Thierry');
  await w.brake.close('Thierry, Face ID');
  const r = await w.brake.cancel('guard');
  assert.equal(r.job.mode, 'close'); assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0'); clean(px);
});

await t('a thin market: it accepts a little more each time, never above 4.5%', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.touch = 0.042;                                    // nobody buys above 4.2% below the mark price
  await w.brake.close('Thierry');
  assert.equal((await w.run()).job.done, true);
  assert.deepEqual(px.said.filter((x) => x.order?.type === 'LIMIT').map((x) => x.order.price), ['89100', '88200', '87300', '86400', '85950']); clean(px);
});

await t('a small depth: it goes on until nothing is left', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.0005'); px.depth = toInt8('0.0005');
  await w.brake.close('Thierry');
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0'); clean(px);
});

await t('Paradex in maintenance for 10 minutes: it waits, says so, and then closes at 1%', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.002'); px.faults.down = 1;
  await w.brake.close('Thierry');
  let s = await w.run(600_000);
  assert.equal(s.job.done, false); assert.match(s.job.problem, /503/); assert.equal(px.said.length, 0);
  assert.ok(s.log.length <= 3, 'the same problem is one line');
  px.faults.down = 0;
  s = await w.run();
  assert.equal(s.job.done, true); assert.equal(px.said.find((x) => x.order).order.price, '89100'); clean(px);
});

await t('orders refused while reading works: the accepted price does not get worse', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.faults.refuse = 1;
  await w.brake.close('Thierry');
  assert.equal((await w.run(30_000)).job.done, false);
  const closing = px.said.filter((x) => x.order.type === 'LIMIT');
  assert.ok(closing.length > 5); assert.ok(closing.every((x) => x.order.price === '89100'));
});

await t('the brake restarts half-way: the saved job goes on', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.002'); px.faults.down = 1;
  await w.brake.close('Thierry');
  await w.run(5_000);
  px.faults.down = 0; w.restart();
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0'); clean(px);
});

await t('its alarm got lost: the look once a minute starts it again', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002');
  await w.brake.close('Thierry');
  w.storage.alarm = null; w.restart();
  await w.brake.look();
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0');
});

await t('a broken engine keeps quoting: every quote goes, and the position is closed in between', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); let left = 12;
  w.every = () => { if (left-- > 0) px.quote('BUY', '0.001'); };
  await w.brake.close('Thierry');
  assert.equal((await w.run(120_000)).job.done, true); assert.equal(px.size(), '0'); assert.equal(px.open().length, 0); clean(px);
  assert.equal(px.said.filter((x) => x.cancelAll).length, 0, 'new quotes are no reason for "cancel all"');
});

await t('a quote trades at the last moment: the new position is closed too', async () => {
  const w = setup(), { px } = w;
  const id = px.quote('BUY', '0.001');
  px.onCall = (method) => { if (method === 'DELETE') { px.onCall = null; px.take(id); } };
  await w.brake.close('Thierry');
  assert.equal((await w.run()).job.done, true); assert.equal(px.size(), '0'); assert.equal(px.said.filter((x) => x.order).length, 1); clean(px);
});

await t('an order that will not go: "cancel all" after 3 s, and the stop comes back', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); const id = px.quote('BUY', '0.001'); px.stop('0.002'); px.faults.stuck = [id];
  await w.brake.cancel('guard');
  assert.equal((await w.run()).job.done, true); assert.equal(px.quotes().length, 0);
  assert.equal(px.stops().length, 1); assert.equal(px.stops()[0].trigger_price, '85500'); assert.equal(px.stops()[0].size, '0.002');
  assert.equal(px.said.filter((x) => x.cancelAll).length, 1); clean(px);
});

await t('an answer that is no list is never an empty account', async () => {
  const w = setup(), { px } = w, real = px.fetch;
  px.hold('0.002');
  globalThis.fetch = async (url, o) => (/\/(orders|positions)$/.test(url) && (o?.method ?? 'GET') === 'GET' ? new Response('{}') : real(url, o));
  await w.brake.close('Thierry');
  const s = await w.run(30_000);
  assert.equal(s.job.done, false); assert.match(s.job.problem, /cannot read/);
});

await t('once a minute: a missing stop is placed at the second look, a minute later, and only for the part without one', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.0005');
  let s = await w.brake.look();
  assert.equal(px.said.length, 0); assert.deepEqual(s.account.positions, [{ market: BTC, size: '0.002', entry: 90_000 }]); assert.equal(s.account.value, 151.02);
  await w.minute();
  assert.equal(px.stops().length, 2); assert.equal(px.stops()[1].size, '0.0015'); assert.equal(px.stops()[1].type, 'STOP_MARKET');
  for (let i = 0; i < 5; i++) await w.minute();
  assert.equal(px.said.length, 1); clean(px);
});

await t('once a minute: the engine replacing its own stop is left alone, and a take-profit is no stop', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002');
  await w.brake.look(); const id = px.stop('0.002'); await w.minute(); px.orders.get(id).status = 'CLOSED'; await w.minute();
  assert.equal(px.said.length, 0);
  px.stop('0.002', { type: 'TAKE_PROFIT_MARKET' }); await w.minute();
  assert.equal(px.said.length, 1);
});

await t('a price already past the stop: the new stop protects, it does not sell on the spot', async () => {
  const w = setup({ mark: 80_000 }), { px } = w;
  px.hold('0.002', { entry: 90_000 });
  await w.brake.look(); await w.minute();
  assert.equal(px.stops()[0].trigger_price, '76000');
});

await t('a look that fails keeps the last good one, and says since when', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.002');
  await w.brake.look(); px.faults.down = 1; w.clock.t += 60_000;
  const s = await w.brake.look();
  assert.equal(s.account.positions.length, 1); assert.match(s.account.error, /503/); assert.equal(s.account.errorAt - s.account.at, 60_000);
});

await t('without a key it reads nothing, sends nothing and refuses the job', async () => {
  const w = setup(), asleep = new Brake({ storage: w.storage }, { PARADEX_ENV: 'prod', PARADEX_ACCOUNT: 'later' });
  w.px.onCall = () => assert.fail('it called Paradex');
  assert.equal((await asleep.close('Thierry')).ok, false); assert.equal((await asleep.look()).ready, false); await asleep.alarm();
});

await t('the door: four words, no public page', async () => {
  const asked = [], env = { BRAKE_DO: { getByName: () => new Proxy({}, { get: (_, k) => (by) => { asked.push([k, by]); } }) } };
  const door = new Door({}, env);
  door.status(); door.look(); door.cancel('guard'); door.close('Thierry');
  assert.deepEqual(asked, [['status', undefined], ['look', undefined], ['cancel', 'guard'], ['close', 'Thierry']]);
  assert.deepEqual(Object.getOwnPropertyNames(Door.prototype).sort(), ['cancel', 'close', 'constructor', 'look', 'status']);
  assert.equal((await worker.fetch(new Request('https://x/close'), env)).status, 404);
});

await t("its order numbers are the engine's kind: brake bit, time, side", () => {
  const n = BigInt(`0x${brakeId(1_798_000_000_000, 3, 'SELL').slice(4)}`);
  assert.equal(n >> 63n, 1n); assert.equal((n & ((1n << 63n) - 1n)) >> 22n, 1_798_000_000_000n); assert.equal(n & 1n, 1n);
  assert.equal(BigInt(`0x${brakeId(1, 3, 'BUY').slice(4)}`) & 1n, 0n);
  assert.ok(brakeId(1_798_000_000_000, 3, 'SELL').length <= 20);
});

await t('no account value: the missing stop is placed all the same', async () => {
  const w = setup(), { px } = w, real = px.fetch;
  px.hold('0.002');
  globalThis.fetch = async (url, o) => (String(url).endsWith('/account') ? new Response('{}') : real(url, o));
  await w.brake.look(); const s = await w.minute();
  assert.equal(px.stops().length, 1); assert.equal(s.account.positions.length, 1); assert.equal(s.account.value, null); assert.match(s.account.error, /account value/);
});

// Found by the Gemini review and while checking it (24 December 2026).
await t('put to sleep between two looks: it still remembers the missing stop, and what it saw', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002');
  await w.brake.look(); w.restart(); assert.equal((await w.brake.status()).account.positions.length, 1);
  await w.minute(); assert.equal(px.stops().length, 1); clean(px);
});

await t('two quick looks are not "missing twice"', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002');
  await w.brake.look(); w.clock.t += 10_000; await w.brake.look(); assert.equal(px.said.length, 0);
  w.clock.t += 20_000; await w.brake.look(); assert.equal(px.stops().length, 1);
});

await t('"cancel all" took the stop and nobody buys: the stop is back while it goes on trying', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); const id = px.quote('BUY', '0.001'); px.stop('0.002'); px.faults.stuck = [id]; px.touch = 0.2;
  await w.brake.close('Thierry');
  let s = await w.run(15_000);
  assert.equal(s.job.done, false); assert.equal(px.said.filter((x) => x.cancelAll).length, 1); assert.equal(px.stops().length, 1);
  px.touch = 0.001; s = await w.run();
  assert.equal(s.job.done, true); assert.equal(px.size(), '0'); assert.equal(px.open().length, 0); clean(px);
});

await t('a position that never had a stop gets one when closing takes long', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.touch = 0.2;
  await w.brake.close('Thierry'); await w.run(30_000);
  assert.equal(px.stops().length, 1); clean(px);
});

await t('one market refuses its stop: the other still gets one', async () => {
  const w = setup(), { px } = w, real = px.fetch;
  px.hold('0.002'); px.hold('0.05', { market: ETH });
  globalThis.fetch = async (url, o) => (o?.method === 'POST' && o.body?.includes(BTC) ? new Response('{}', { status: 400 }) : real(url, o));
  await w.brake.look(); const s = await w.minute();
  assert.equal(px.stops(ETH).length, 1); assert.match(s.account.error, /stop order in BTC/);
  globalThis.fetch = real; await w.minute(); assert.equal(px.stops(BTC).length, 1);
});

await t('asked again during the last look: a brand-new quote is not left behind', async () => {
  for (const again of ['cancel', 'close']) {
    const w = setup(), { px } = w, from = w.clock.t; let late = 0;
    px.onCall = (method, path) => { if (path === '/positions' && w.clock.t - from >= 3_000 && !late++) { px.quote('BUY', '0.001'); w.brake[again]('Thierry'); } };
    await w.brake.cancel('guard');
    assert.equal((await w.run()).job.done, true); assert.ok(late); assert.equal(px.quotes().length, 0);
  }
});

await t('two alarms at once: one works, the other leaves', async () => {
  const w = setup(), { px } = w;
  px.hold('0.002'); px.stop('0.002');
  await w.brake.close('Thierry');
  await Promise.all([w.brake.alarm(), w.brake.alarm()]);
  assert.equal((await w.run()).job.done, true); assert.equal(px.said.filter((x) => x.order).length, 1); clean(px);
});

// 100 made-up accidents (400 passed on 24 December 2026): random orders and positions, lost answers, refusals, outages, quotes that trade at any moment,
// a price that moves, restarts of the brake. Always: closed in the end, and never a rule broken.
await t('100 made-up accidents', async () => {
  for (let seed = 1; seed <= 100; seed++) {
    let x = seed * 2_654_435_761 % 4_294_967_296;
    const random = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; };
    const w = setup({ random }), { px } = w;
    const some = () => (1 + Math.floor(random() * 20)) / 10_000;
    if (random() < 0.8) { const s = some(), long = random() < 0.5; px.hold(String(long ? s : -s)); if (random() < 0.7) px.stop(String(s), { side: long ? 'SELL' : 'BUY' }); }
    for (let i = random() * 6; i > 0; i--) px.quote(random() < 0.5 ? 'BUY' : 'SELL', String(some()));
    if (random() < 0.3) px.depth = toInt8('0.0003');
    px.touch = random() * 0.04;
    px.faults = { down: random() * 0.3, loseAnswer: random() * 0.3, refuse: random() * 0.3 };
    let calm = false;
    px.onCall = () => {
      if (calm) return;
      const q = px.quotes();
      if (q.length && random() < 0.05) px.take(q[Math.floor(random() * q.length)].id);
      px.mark[BTC] *= 1 + (random() - 0.5) / 500;
      // when a fill turned the position round, its old stop can't protect it: the exchange drops it
      for (const o of px.stops()) if (o.side !== ((px.positions[o.market]?.size ?? 0n) >= 0n ? 'SELL' : 'BUY')) o.status = 'CLOSED';
    };
    await w.brake.close('test');
    for (let i = 0; i < 5; i++) { await w.run(20_000); if (random() < 0.5) w.restart(); }
    calm = true; px.faults = {};
    const s = await w.run(120_000);
    assert.equal(s.job.done, true, `seed ${seed}: ${JSON.stringify(s.job)}`);
    assert.equal(px.size(), '0', `seed ${seed}`); assert.equal(px.open().length, 0, `seed ${seed}`);
    assert.deepEqual(px.broken, [], `seed ${seed}`);
  }
});

console.log(fails ? `${fails} FAILED` : 'all passed (brake)');
process.exit(fails ? 1 : 0);
