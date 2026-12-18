// engine-routes.test.mjs: the Engine's routes after the engine.js tidy-up (quantpylib review item 4, PR #149):
// every path the old fetch() answered is still answered, with the same method rules, by the same kind of function.
import assert from 'node:assert/strict';
import { ROUTES, EARLY_ROUTES, routeFor } from '../src/engine-routes.js';
import { Engine } from '../src/engine.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// The paths of Engine.fetch() before PR #149 (any method unless one is named).
const OLD = { '/alive': null, '/placeprobe': null, '/egress': null, '/signal': null, '/tick': null, '/h1/export': null, '/archive/read': null,
  '/latencytest': 'POST', '/log': 'POST', '/logs': null, '/archive/account': null, '/depthsize': null, '/feed': null,
  '/replay': 'POST', '/export': 'POST', '/flow': 'POST', '/exportfile': null, '/rtt': null, '/quotes': null, '/strategies': null, '/live': null,
  '/live/start': null, '/chart': null, '/probe': null, '/binance': null, '/latency': null, '/tg': null, '/market': null,
  '/version': null, '/state': null, '/crogate': null, '/twin': null };   // PR #164: + /crogate (the CRO tickets, read-only); PR #220: + /twin

await t('every old path is in the table, with the same method rule; nothing more', async () => {
  const all = { ...EARLY_ROUTES, ...ROUTES };
  assert.deepEqual(Object.keys(all).sort(), Object.keys(OLD).sort());
  for (const [p, m] of Object.entries(OLD)) {
    const table = p in EARLY_ROUTES ? EARLY_ROUTES : ROUTES;
    if (m) {
      assert.equal(typeof routeFor(table, p, m), 'function', p);
      assert.equal(routeFor(table, p, 'GET'), null, `${p} answers only ${m}`);
    } else {
      assert.equal(typeof routeFor(table, p, 'GET'), 'function', p);
      assert.equal(routeFor(table, p, 'POST'), routeFor(table, p, 'GET'), `${p} answers any method`);
    }
  }
  assert.equal(routeFor(ROUTES, '/nothing', 'GET'), null);
  assert.equal(routeFor(ROUTES, 'constructor', 'GET'), null, 'no inherited names');
  assert.equal(routeFor(ROUTES, '/replay', 'POST'), routeFor(ROUTES, '/flow', 'POST'), '/replay, /export, /flow: one function, as before');
});

function fakeStorage() {
  const m = new Map(); let alarm = null;
  return { m, get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); }, list: async ({ prefix = '' } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()),
    getAlarm: async () => alarm, setAlarm: async (a) => { alarm = a; }, deleteAlarm: async () => { alarm = null; }, get alarmAt() { return alarm; } };
}

await t('fetch(): unknown path 404 (and starts the minute loop, as before); GET /replay 404; /state and /signal answer as before', async () => {
  const st = fakeStorage(), e = new Engine({ storage: st, id: { toString: () => 'x' }, waitUntil: () => {} }, { MARKET: 'BTC-USD-PERP' });
  assert.equal((await e.fetch(new Request('https://engine/nothing'))).status, 404);
  assert.ok(st.alarmAt, 'any contact starts the minute loop');
  assert.equal((await e.fetch(new Request('https://engine/replay'))).status, 404, 'GET /replay: not found, as before');
  const s = await (await e.fetch(new Request('https://engine/state'))).json();
  assert.deepEqual(s, { queue: [], inflight: null, day: null });
  const sig = await e.fetch(new Request('https://engine/signal', { method: 'POST', body: JSON.stringify({ id: 'a1' }) }));
  assert.equal(sig.status, 202);
  assert.deepEqual(await (await e.fetch(new Request('https://engine/signal', { method: 'POST', body: JSON.stringify({ id: 'a1' }) }))).json(), { duplicate: true, id: 'a1' });
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
