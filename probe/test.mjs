// dts-probe tests: the three routes are reported side by side; nothing but GETs and one WS listen.
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { if (s === '@cloudflare/containers') return { url: 'data:text/javascript,export class Container {}', shortCircuit: true }; if (s === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true }; return n(s, c); }`));
const { ProbeBox, SmallBox, default: worker, runProbe, describe, slots, describeSlots, pickSlot, forgetPick } = await import('./src/index.js');

const net = (blocked) => async (url, init) => {
  if (init?.method && init.method !== 'GET') throw new Error('only reads');
  if (url.includes('cdn-cgi/trace')) return new Response('colo=NRT\nloc=NL\n');
  if (url.includes('ipify')) return Response.json({ ip: blocked ? '2a06:98c0:3600::103' : '203.0.113.7' });
  if (url.includes('ifconfig.co')) return Response.json({ ip: '203.0.113.7', country_iso: 'JP', asn_org: 'CLOUDFLARENET' });
  if (url.includes('country.is')) return Response.json({ ip: '203.0.113.7', country: 'JP' });
  if (url.includes('binance')) {
    if (init?.headers?.Upgrade) return new Response('403 Forbidden', { status: 403 });
    return blocked ? new Response('<h1>403 Forbidden</h1>', { status: 403, headers: { server: 'cloudflare' } }) : Response.json({ bidPrice: '60000.1', askPrice: '60000.2' });
  }
  return new Response('?', { status: 404 });
};
const containerResult = { ip: { ipify: { status: 200, json: { ip: '203.0.113.9' } } }, binance: { 'fapi (perp REST)': { status: 200, ms: 9, json: { bidPrice: '1', askPrice: '2' } } }, perpWs: { ok: true, messages: 120, ageMs: 4, ageFixedMs: 3 }, where: 'colo=NRT loc=JP', clock: { offsetMs: -1, errMs: 2, rttMs: 4 } };
const env = {
  BOX: { getByName: (n) => { assert.equal(n, 'probe-apac'); return { fetch: async () => Response.json(containerResult) }; } },
  EGRESS: { fetch: net(false) },
};
const r = await runProbe(env, net(true));
assert.equal(r.worker.binance['fapi (perp REST)'].status, 403);
assert.equal(r.gateway.binance['fapi (perp REST)'].json.bidPrice, '60000.1');
assert.equal(r.container.perpWs.messages, 120);
const text = describe(r);
assert.match(text, /== worker ==[\s\S]*fapi \(perp REST\): 403 \d+ ms \[cloudflare\]/);
assert.match(text, /== container ==\n  runs near: colo=NRT loc=JP\n  clock vs Binance: -1 ms \(± 2 ms\), round trip 4 ms/);
assert.match(text, /fapi \(perp REST\): 200 9 ms bid 1 ask 2/);
assert.match(text, /perp stream: OK, 120 msgs in 3 s, data 4 ms old on arrival \(3 ms after the clock fix\)/);
assert.match(text, /== gateway ==[\s\S]*bid 60000.1 ask 60000.2/);
const off = describe(await runProbe({}, net(true)));
assert.match(off, /== container ==\n  off \(no BOX binding\)/);
assert.match(off, /== gateway ==\n  off \(no EGRESS binding\)/);
// PR #52: the relay route and the slot list.
const seen = [];
const relayEnv = { BOX: { getByName: (n, o) => { seen.push([n, o]); return { fetch: async (req) => (typeof req === 'string' ? Response.json({ where: `colo=${n === 'relay-1' ? 'NRT' : 'HKG'} loc=X`, clock: { rttMs: n === 'relay-1' ? 4 : 58 }, relay: { clients: 0 } }) : new Response('upgraded', { status: 200, headers: { 'x-path': new URL(req.url).pathname + new URL(req.url).search } })) }; } } };
const up = (u) => new Request(u, { headers: { Upgrade: 'websocket' } });
let res = await worker.fetch(up('https://dts-probe/perp?slot=relay-1&symbol=btcusdt'), relayEnv);
assert.equal(await res.text(), 'upgraded');
assert.equal(res.headers.get('x-path'), '/perp?slot=relay-1&symbol=btcusdt');
assert.deepEqual(seen.at(-1), ['relay-1', { locationHint: 'apac-ne' }]);
assert.equal((await worker.fetch(up('https://dts-probe/perp?slot=evil'), relayEnv)).status, 400);
assert.equal((await worker.fetch(new Request('https://dts-probe/perp?slot=relay-1'), relayEnv)).status, 426);
const sl = describeSlots(await slots(relayEnv));
assert.match(sl, /relay-1: colo=NRT loc=X, round trip to Binance 4 ms/);
assert.match(sl, /relay-0: colo=HKG loc=X, round trip to Binance 58 ms/);

// PR #58: slot "auto" picks the Tokyo container (NRT), then KIX, then HKG, and keeps the choice 60 s.
const autoEnv = (map) => { const asked = []; return { asked, BOX: { getByName: (n) => ({ fetch: async (req) => {
  if (typeof req === 'string') { asked.push([n, req]); return map[n] === 'down' ? new Response('x', { status: 500 }) : Response.json({ where: `colo=${map[n]} loc=X` }); }
  return new Response('upgraded', { status: 200, headers: { 'x-box': n, 'x-path': new URL(req.url).search, 'x-up': req.headers.get('Upgrade') || '' } });
} }) } }; };
forgetPick();
let env2 = autoEnv({ 'relay-0': 'BOM', 'relay-1': 'HKG', 'relay-2': 'down', 'relay-3': 'NRT', 'relay-4': 'KIX' });
res = await worker.fetch(up('https://dts-probe/perp?slot=auto&symbol=btcusdt'), env2);
assert.equal(res.headers.get('x-box'), 'relay-3');
assert.equal(res.headers.get('x-path'), '?slot=relay-3&symbol=btcusdt');
assert.equal(res.headers.get('x-up'), 'websocket');
assert.ok(env2.asked.every(([, u]) => u === 'http://container/where?quick=1'));
const n = env2.asked.length;
res = await worker.fetch(up('https://dts-probe/perp?slot=auto&symbol=btcusdt'), env2);
assert.equal(res.headers.get('x-box'), 'relay-3'); assert.equal(env2.asked.length, n, 'kept for 60 s');
forgetPick();
assert.equal((await pickSlot(autoEnv({ 'relay-0': 'BOM', 'relay-1': 'HKG', 'relay-2': 'KIX', 'relay-3': 'MAA', 'relay-4': 'BLR' }))).slot, 'relay-2');
forgetPick();
assert.equal((await pickSlot(autoEnv({ 'relay-0': 'down', 'relay-1': 'BOM', 'relay-2': 'MAA', 'relay-3': 'down', 'relay-4': 'BLR' }))).slot, 'relay-1');
forgetPick();
assert.equal(await pickSlot(autoEnv({ 'relay-0': 'down', 'relay-1': 'down', 'relay-2': 'down', 'relay-3': 'down', 'relay-4': 'down' })), null);
res = await worker.fetch(up('https://dts-probe/perp?slot=auto'), autoEnv({ 'relay-0': 'down', 'relay-1': 'down', 'relay-2': 'down', 'relay-3': 'down', 'relay-4': 'down' }));
assert.equal(res.status, 503);
assert.equal((await worker.fetch(new Request('https://dts-probe/perp?slot=auto'), env2)).status, 426);
forgetPick();
assert.equal(sl.split('\n').length, 6);

// PR #136: the slot picked last time is asked alone first; still in Tokyo = nobody else is woken.
const memo = (slot) => { const m = { slot, sets: [], get: async () => m.slot, set: async (x) => { m.sets.push(x); m.slot = x; } }; return m; };
forgetPick();
let m1 = memo('relay-3'), e1 = autoEnv({ 'relay-0': 'NRT', 'relay-1': 'HKG', 'relay-2': 'KIX', 'relay-3': 'NRT', 'relay-4': 'NRT' });
assert.equal((await pickSlot(e1, { memo: m1 })).slot, 'relay-3');
assert.deepEqual(e1.asked.map(([n]) => n), ['relay-3'], 'only the remembered slot started');
assert.deepEqual(m1.sets, [], 'nothing new to remember');
// It moved to Mumbai after a redeploy: the 4 others are asked (together) and the new Tokyo slot is remembered.
forgetPick();
let m2 = memo('relay-3'), e2 = autoEnv({ 'relay-0': 'HKG', 'relay-1': 'NRT', 'relay-2': 'down', 'relay-3': 'BOM', 'relay-4': 'KIX' });
assert.equal((await pickSlot(e2, { memo: m2 })).slot, 'relay-1');
assert.equal(e2.asked.length, 5); assert.equal(e2.asked[0][0], 'relay-3');
assert.deepEqual(m2.sets, ['relay-1']);
// Nothing remembered (first run): all 5 at once, as before; the choice is remembered.
forgetPick();
let m3 = memo(null), e3 = autoEnv({ 'relay-0': 'BOM', 'relay-1': 'HKG', 'relay-2': 'MAA', 'relay-3': 'KIX', 'relay-4': 'BLR' });
assert.equal((await pickSlot(e3, { memo: m3 })).slot, 'relay-3');
assert.deepEqual(m3.sets, ['relay-3']);
// The remembered slot is down and nobody is in Tokyo: the best of the others.
forgetPick();
let m4 = memo('relay-0'), e4 = autoEnv({ 'relay-0': 'down', 'relay-1': 'BLR', 'relay-2': 'HKG', 'relay-3': 'down', 'relay-4': 'BOM' });
assert.equal((await pickSlot(e4, { memo: m4 })).slot, 'relay-2');
// The engine's hint (?last=) comes first, even over this Worker's memory.
forgetPick();
const e5 = autoEnv({ 'relay-0': 'NRT', 'relay-1': 'NRT', 'relay-2': 'NRT', 'relay-3': 'NRT', 'relay-4': 'NRT' });
res = await worker.fetch(up('https://dts-probe/perp?slot=auto&symbol=btcusdt&pack=1&last=relay-4'), e5);
assert.equal(res.headers.get('x-box'), 'relay-4');
assert.deepEqual(e5.asked.map(([n]) => n), ['relay-4']);
forgetPick();
assert.equal((await pickSlot(e5, { hint: 'evil', memo: memo(null) })).slot, 'relay-0', 'an unknown hint is ignored');
// No Cache API (tests, or an odd runtime): the memo says nothing and never throws.
const { cacheMemo } = await import('./src/index.js');
assert.equal(await cacheMemo.get(), null); await cacheMemo.set('relay-1');
forgetPick();

// PR #70: /rest goes to the chosen container, without the slot in the query; GET only.
const restEnv = autoEnv({ 'relay-0': 'BOM', 'relay-1': 'NRT', 'relay-2': 'down', 'relay-3': 'HKG', 'relay-4': 'KIX' });
const restBox = []; const realGet = restEnv.BOX.getByName;
restEnv.BOX.getByName = (n, o) => { const b = realGet(n, o); return { fetch: async (req) => { if (typeof req !== 'string') { restBox.push([n, req.url, req.method]); return Response.json({ openInterest: '1' }, { headers: { 'x-relay-ms': '3' } }); } return b.fetch(req); } }; };
forgetPick();
res = await worker.fetch(new Request('https://dts-probe/rest/fapi/v1/openInterest?symbol=BTCUSDT'), restEnv);
assert.equal(res.status, 200); assert.equal(res.headers.get('x-relay-slot'), 'relay-1'); assert.equal(res.headers.get('x-relay-ms'), '3');
assert.deepEqual(restBox.at(-1), ['relay-1', 'http://container/rest/fapi/v1/openInterest?symbol=BTCUSDT', 'GET']);
res = await worker.fetch(new Request('https://dts-probe/rest/fapi/v1/time?slot=relay-4'), restEnv);
assert.equal(res.headers.get('x-relay-slot'), 'relay-4'); assert.equal(restBox.at(-1)[1], 'http://container/rest/fapi/v1/time');
assert.equal((await worker.fetch(new Request('https://dts-probe/rest/fapi/v1/time?slot=evil'), restEnv)).status, 400);
assert.equal((await worker.fetch(new Request('https://dts-probe/rest/fapi/v1/time', { method: 'POST' }), restEnv)).status, 405);
assert.match(describeSlots({ 'relay-1': { where: 'colo=NRT', clock: { rttMs: 4 }, rest: { calls: 5, refused: 1, limited: 0, lastWeight: '12' } } }), /REST \(PR #70\): 5 calls to Binance, 1 refused \(not allowed\), 0 over the limit, Binance weight used 12\/min/);
forgetPick();
// PR #158: an idle slot is stopped hard (destroy), not with the SIGTERM the old image ignored.
{
  const b = new ProbeBox(); let destroyed = 0; b.destroy = async () => { destroyed++; };
  b.container = { running: true }; await b.onActivityExpired(); assert.equal(destroyed, 1);
  b.container = { running: false }; await b.onActivityExpired(); assert.equal(destroyed, 1, 'nothing to stop');
  assert.equal(b.sleepAfter, '3m');
}
// PR #159: the small test container (own app, durable_object policy): started at the small size, proxied,
// stopped hard by its alarm once idle, never while a relay socket is open; reachable only as slot small-0.
{
  const { SMALL_SIZE, SMALL_IDLE_MS } = await import('./src/small-box.js');
  const started = []; let destroyed = 0; const alarms = [];
  const container = { running: false, images: { base: 'img@sha' },
    start(o) { started.push(o); this.running = true; },
    getTcpPort: (p) => ({ fetch: async (u) => new Response(`port ${p} ${typeof u === 'string' ? u : u}`) }),
    async destroy() { destroyed++; this.running = false; } };
  const sb = new SmallBox({ container, storage: { setAlarm: async (t) => alarms.push(t) } }, {});
  const r1 = await sb.fetch(new Request('https://dts-probe/where?quick=1'));
  assert.match(await r1.text(), /port 8080 http:\/\/dts-probe\/where\?quick=1/);
  assert.deepEqual(started, [{ image: 'img@sha', instance: SMALL_SIZE, enableInternet: true, env: { RELAY_VCPU: '1' } }]);
  assert.deepEqual(SMALL_SIZE, { vcpu: 1, memoryMib: 256, diskMb: 2000 });
  assert.equal(alarms.length, 1, 'a check is planned once started');
  await sb.alarm(); assert.equal(destroyed, 0, 'just used: keeps running'); assert.equal(alarms.length, 2);
  sb.lastUse -= SMALL_IDLE_MS; sb.sockets = 1;
  await sb.alarm(); assert.equal(destroyed, 0, 'a relay socket is open: keeps running');
  sb.sockets = 0;
  await sb.alarm(); assert.equal(destroyed, 1, 'idle 3 min, no socket: stopped hard');
  await sb.alarm(); assert.equal(destroyed, 1, 'already stopped: nothing to do');
  // PR #181: passthrough (default): the relay socket is returned as is, and the idle check asks the container.
  {
    const ws = { fake: 'socket' }; let clients = 1; const alarms2 = []; let killed = 0;
    const c2 = { running: true, images: { base: 'x' }, start() {},
      getTcpPort: () => ({ fetch: async (u) => (String(u).endsWith('/clients') ? Response.json({ clients }) : String(u).endsWith('/ready') ? new Response('ok') : { webSocket: ws, status: 101 }) }),
      async destroy() { killed++; this.running = false; } };
    const pb = new SmallBox({ container: c2, storage: { setAlarm: async (t) => alarms2.push(t) } }, {});
    const r = await pb.fetch(new Request('https://dts-probe/perp?slot=small-0', { headers: { Upgrade: 'websocket' } }));
    assert.equal(r.webSocket, ws, 'passed straight through, no copy');
    assert.equal(pb.sockets, 0, 'not counted here');
    pb.lastUse -= SMALL_IDLE_MS;
    await pb.alarm(); assert.equal(killed, 0, 'the container still has a relay socket: keeps running');
    assert.ok(Date.now() - pb.lastUse < 1000, 'and counts as used');
    pb.lastUse -= SMALL_IDLE_MS; clients = 0;
    await pb.alarm(); assert.equal(killed, 1, 'no relay socket and idle: stopped');
    // rollback: BOX_PASSTHROUGH = "off" goes back to copying (accepts both ends)
    let accepted = 0; const inner = { accept() { accepted++; }, addEventListener() {} };
    globalThis.WebSocketPair ??= class { constructor() { return { 0: { accept() { accepted++; }, addEventListener() {} }, 1: { accept() { accepted++; }, addEventListener() {} } }; } };
    const c3 = { ...c2, running: true, getTcpPort: () => ({ fetch: async (u) => (String(u).endsWith('/ready') ? new Response('ok') : { webSocket: inner, status: 101 }) }) };
    const ob = new SmallBox({ container: c3, storage: { setAlarm: async () => {} } }, { BOX_PASSTHROUGH: 'off' });
    try { await ob.fetch(new Request('https://dts-probe/perp', { headers: { Upgrade: 'websocket' } })); } catch { /* Response 101 may be refused by Node */ }
    assert.equal(ob.sockets, 1, 'old copy path counts the socket'); assert.ok(accepted >= 2);
  }
  // PR #210: a signals-room tap never starts the container (503), never touches it, never starts the race; when the
  // container runs, the tap socket is passed straight through.
  {
    let starts = 0; const ws = { tap: 'socket' };
    const ct = { running: false, images: { base: 'x' }, start() { starts++; this.running = true; },
      getTcpPort: () => ({ fetch: async (u) => (String(u).includes('tap=1') ? { webSocket: ws, status: 101 } : new Response('ok')) }) };
    const tb = new SmallBox({ container: ct, storage: { setAlarm: async () => {}, get: async () => null, put: async () => {} } }, {});
    const tapReq = () => new Request('https://dts-probe/perp?slot=small-0&tap=1&batch=250', { headers: { Upgrade: 'websocket' } });
    assert.equal((await tb.fetch(tapReq())).status, 503, 'a tap never wakes a stopped relay');
    assert.equal(starts, 0);
    ct.running = true; tb.lastUse = 0;
    const r = await tb.fetch(tapReq());
    assert.equal(r.webSocket, ws, 'tap passed straight through');
    assert.equal(tb.lastUse, 0, 'a tap does not keep the box awake');
    // Gemini review: running but not listening yet (booting) = a polite 503, not an error
    const boot = new SmallBox({ container: { running: true, images: { base: 'x' }, start() {}, getTcpPort: () => ({ fetch: async () => { throw new Error('not listening'); } }) }, storage: { setAlarm: async () => {} } }, {});
    assert.equal((await boot.fetch(tapReq())).status, 503);
    // the front Worker: taps only on small slots
    assert.equal((await worker.fetch(up('https://dts-probe/perp?slot=relay-1&tap=1'), { BOX: { getByName: () => ({ fetch: async () => new Response('x') }) }, SMALL: {} })).status, 400);
  }
  const boom = new SmallBox({ container: { running: false, images: { base: 'x' }, start() { this.running = true; }, getTcpPort: () => ({ fetch: async () => { throw new Error('not yet'); } }) }, storage: { setAlarm: async () => {} } }, {});
  const t0 = Date.now(); let fake = t0;
  await assert.rejects(boom.ready(() => (fake += 31_000)), /did not start in 30 s/);
  // routing: small-0 goes to the SMALL binding, only when it exists; "auto" never picks it
  const got = [];
  const smallEnv = { BOX: { getByName: (n) => ({ fetch: async () => Response.json({ where: 'colo=HKG' }) }) }, SMALL: { getByName: (n, o) => { got.push([n, o]); return { fetch: async (req) => (typeof req === 'string' ? Response.json({ where: 'colo=NRT', clock: { rttMs: 3 } }) : new Response('small upgraded')) }; } } };
  assert.equal(await (await worker.fetch(up('https://dts-probe/perp?slot=small-0'), smallEnv)).text(), 'small upgraded');
  assert.deepEqual(got.at(-1), ['small-0', { locationHint: 'apac-ne' }]);
  assert.equal((await worker.fetch(up('https://dts-probe/perp?slot=small-0'), { BOX: smallEnv.BOX })).status, 400, 'no SMALL binding: unknown slot');
  const rows = await slots(smallEnv);
  assert.deepEqual(Object.keys(rows), ['relay-0', 'relay-1', 'relay-2', 'relay-3', 'relay-4', 'small-0']);
  assert.match(describeSlots(rows), /small-0 = TEST[\s\S]*small-0: colo=NRT, round trip to Binance 3 ms/);
  forgetPick();
  const n0 = got.length;
  await worker.fetch(up('https://dts-probe/perp?slot=auto'), smallEnv);
  assert.equal(got.length, n0, '"auto" never asks the small test slot');
  forgetPick();
  // PR #176: /reroll goes to small slots only
  assert.equal((await worker.fetch(new Request('https://dts-probe/reroll?slot=relay-1'), smallEnv)).status, 400);
  // PR #180: /hop goes to the small slot only (the engine times it)
  assert.equal((await worker.fetch(new Request('https://dts-probe/hop?slot=relay-1'), smallEnv)).status, 400);
  const nh = got.length;
  await worker.fetch(new Request('https://dts-probe/hop?slot=small-0'), smallEnv);
  assert.deepEqual(got.at(-1), ['small-0', { locationHint: 'apac-ne' }]); assert.equal(got.length, nh + 1);
}
// PR #176: the re-roll restarts the small relay only when it is NOT in Tokyo, at most once in 10 min and 6 a day.
{
  const { REROLL_GAP_MS, REROLL_MAX_DAY } = await import('./src/small-box.js');
  let colo = 'HKG', destroyed = 0;
  const mem = new Map();
  const container = { running: true, getTcpPort: () => ({ fetch: async () => Response.json({ where: `colo=${colo} loc=XX` }) }), async destroy() { destroyed++; this.running = true; } };
  const sb = new SmallBox({ container, storage: { get: async (k) => mem.get(k), put: async (k, v) => mem.set(k, v), setAlarm: async () => {} } }, {});
  let t = 1_000_000_000;
  let r = await sb.reroll(t);
  assert.deepEqual(r, { done: true, colo: 'HKG', today: 1 }); assert.equal(destroyed, 1);
  r = await sb.reroll(t + 60_000);
  assert.equal(r.done, false); assert.match(r.reason, /gap 10 min/);
  for (let i = 1; i < REROLL_MAX_DAY; i++) assert.equal((await sb.reroll(t + i * REROLL_GAP_MS)).done, true);
  r = await sb.reroll(t + REROLL_MAX_DAY * REROLL_GAP_MS);
  assert.equal(r.done, false); assert.match(r.reason, /6 re-rolls in 24 h/);
  assert.equal((await sb.reroll(t + 86_400_000 + REROLL_MAX_DAY * REROLL_GAP_MS)).done, true, 'a day later it may try again');
  colo = 'NRT';
  r = await sb.reroll(t + 2 * 86_400_000);
  assert.deepEqual(r, { done: false, reason: 'already in NRT', colo: 'NRT' }, 'never restarts a relay that is in Tokyo');
  container.running = false;
  assert.equal((await sb.reroll(t)).reason, 'not running');
  // routed by the Worker, before any start
  const resp = await sb.fetch(new Request('http://container/reroll', { method: 'POST' }));
  assert.equal((await resp.json()).reason, 'not running');
}
// PR #203: the race test. Auto start once on the engine's relay connection (not on other calls), one at a time,
// capped; the alarm saves the result to R2 once the container says it is done; /race shows it.
{
  const { SmallBox, RACE_AUTO_TRIES, RACE_MAX_DAY, RACE_AUTO_UNTIL } = await import('./src/small-box.js');
  const realNow = Date.now; Date.now = () => RACE_AUTO_UNTIL - 86_400_000;   // PR #231: the auto start ended 19 Dec; test it on a day before
  const mem = new Map(); const r2 = new Map(); const asked = [];
  let raceState = { status: 'none' };
  const container = { running: true, images: { base: 'x' }, start() {},
    getTcpPort: () => ({ fetch: async (u) => {
      const s = String(u); asked.push(s);
      if (s.endsWith('/ready')) return new Response('ok');
      if (s.includes('/race/start')) { raceState = { status: 'running', kinds: {} }; return Response.json(raceState); }
      if (s.includes('/race?text=1')) return new Response(`race ${raceState.status}`);
      if (s.endsWith('/race')) return Response.json(raceState);
      if (s.endsWith('/clients')) return Response.json({ clients: 1 });
      return { webSocket: { fake: 1 }, status: 101 };
    } }), async destroy() {} };
  const waits = [];
  const ctx = { container, waitUntil: (p) => waits.push(p), storage: { get: async (k) => mem.get(k), put: async (k, v) => mem.set(k, v), setAlarm: async () => {} } };
  const env = { ARCHIVE: { put: async (k, v) => r2.set(k, v), get: async (k) => (r2.has(k) ? { text: async () => r2.get(k) } : null) } };
  const sb = new SmallBox(ctx, env);
  await sb.fetch(new Request('https://dts-probe/where?quick=1')); await Promise.all(waits);
  assert.equal(asked.filter((u) => u.includes('/race/start')).length, 0, 'a look-up never starts the test');
  await sb.fetch(new Request('https://dts-probe/perp?slot=small-0', { headers: { Upgrade: 'websocket' } })); await Promise.all(waits);
  assert.ok(asked.includes('http://container/race/start?min=60'), 'the engine relay connection starts it');
  await sb.fetch(new Request('https://dts-probe/perp?slot=small-0', { headers: { Upgrade: 'websocket' } })); await Promise.all(waits);
  assert.equal(asked.filter((u) => u.includes('/race/start')).length, 1, 'only one at a time');
  await sb.alarm(); assert.equal(r2.size, 0, 'still running: nothing saved');
  raceState = { status: 'done', kinds: {} };
  await sb.alarm();
  assert.equal(r2.get('lookups/perprace/latest.txt'), 'race done');
  assert.ok([...r2.keys()].some((k) => /^lookups\/perprace\/\d{8}_\d{4}\.json$/.test(k)));
  await sb.fetch(new Request('https://dts-probe/perp?slot=small-0', { headers: { Upgrade: 'websocket' } })); await Promise.all(waits);
  assert.equal(asked.filter((u) => u.includes('/race/start')).length, 1, 'saved once: no new auto start');
  assert.match(await (await sb.fetch(new Request('https://dts-probe/race'))).text(), /race done/);
  // /race?start=1 runs another, at most RACE_MAX_DAY a day.
  assert.match(await (await sb.fetch(new Request('https://dts-probe/race?start=1'))).text(), /Race test started/);
  raceState = { status: 'done', kinds: {} }; await sb.alarm();
  assert.match(await (await sb.fetch(new Request('https://dts-probe/race?start=1'))).text(), /Race test started/);
  raceState = { status: 'done', kinds: {} }; await sb.alarm();
  assert.match(await (await sb.fetch(new Request('https://dts-probe/race?start=1'))).text(), /Not started: 3 race tests in 24 h/);
  assert.equal(RACE_AUTO_TRIES, 2); assert.equal(RACE_MAX_DAY, 3);
  // The Worker route goes to small-0 only.
  const seen = [];
  const rEnv = { SMALL: { getByName: (n) => ({ fetch: async (req) => { seen.push([n, req.url]); return new Response('ok'); } }) } };
  await worker.fetch(new Request('https://dts-probe/race?start=1'), rEnv);
  assert.deepEqual(seen, [['small-0', 'http://container/race?start=1']]);
  Date.now = realNow;
}

// PR #219: the engine stability test (engine-box.js): starts its container, notices restarts, object restarts, moves.
{
  const { EngineBox, fold, describe: describeStab, STAB_UNTIL, STAB_NAME } = await import('./src/engine-box.js');
  let running = false, boot = 'b1', where = 'colo=NRT loc=JP', starts = 0, destroyed = 0, alarmAt = null;
  const store = new Map(); const r2 = new Map();
  const container = {
    get running() { return running; },
    images: { base: 'img' },
    start: (o) => { starts++; running = true; assert.deepEqual(o.instance, { vcpu: 1, memoryMib: 256, diskMb: 2000 }); assert.equal(o.enableInternet, true); },
    destroy: async () => { destroyed++; running = false; },
    getTcpPort: () => ({ fetch: async (u) => { assert.equal(u, 'http://container/status'); if (!running) throw new Error('not listening'); return Response.json({ bootId: boot, startedAt: 1, upMs: 60_000, where, lagMaxMs: 40, lagOver1s: 0, mem: 30, feeds: { paradex: { messages: 10, reconnects: 0, longestQuietMs: 900, quiet5s: 0, lastMsgAgeMs: 5 } } }); } }),
  };
  const ctx = { container, storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, setAlarm: async (t) => { alarmAt = t; } } };
  const env = { ARCHIVE: { put: async (k, v) => { r2.set(k, v); } } };
  const T0 = Date.parse('2026-12-19T00:00:00Z');
  let eb = new EngineBox(ctx, env);
  let st = await eb.look(T0);
  assert.equal(starts, 1); assert.equal(st.restarts || 0, 0); assert.equal(st.colo, 'NRT');
  assert.equal(alarmAt, T0 + 30_000, 'looks again in 30 s');
  assert.match(r2.get('lookups/stability/latest.txt'), /first start of the test container/);
  // Healthy looks: no event, no new start.
  st = await eb.look(T0 + 30_000); assert.equal(starts, 1); assert.equal(st.events.length, 1);
  // The process restarts by itself (new bootId): one restart.
  boot = 'b2'; st = await eb.look(T0 + 60_000);
  assert.equal(st.restarts, 1); assert.match(st.events.at(-1).note, /container process restarted/);
  // The container is gone: started again, counted with how long it may have been down.
  running = false; st = await eb.look(T0 + 120_000);
  assert.equal(starts, 2); assert.match(st.events.at(-1).note, /started it again .*down up to 60 s/);
  // A new copy of the keeper object (Cloudflare restarted it) and a move out of Tokyo.
  eb = new EngineBox(ctx, env); eb.boot = 12345; where = 'colo=KIX loc=JP';
  st = await eb.look(T0 + 150_000);
  assert.equal(st.objectBoots, 1); assert.ok(st.events.some((e) => e.kind === 'moved' && /KIX/.test(e.note)));
  const txt = describeStab(st, T0 + 160_000);
  assert.match(txt, /Container restarts: 1 /); assert.match(txt, /Keeper object wake-ups: 1 /); assert.match(txt, /NRT 4 looks, KIX 1 looks\s+WARNING: not in NRT now/);
  assert.match(txt, /paradex: 10 msgs, 0 reconnects, longest silence 1 s/);
  // Through the Worker: /stability (text) and the cron's look.
  const seen = [];
  const wEnv = { ENGINEBOX: { getByName: (n, o) => { seen.push([n, o.locationHint]); return { fetch: async (req) => new Response(`ok ${new URL(req.url).search}`) }; } } };
  assert.equal(await (await worker.fetch(new Request('https://dts-probe/stability'), wEnv)).text(), 'ok ');
  const waits = []; await worker.scheduled({}, wEnv, { waitUntil: (p) => waits.push(p) }); await Promise.all(waits);
  assert.deepEqual(seen, [[STAB_NAME, 'apac-ne'], [STAB_NAME, 'apac-ne']]);
  assert.equal((await worker.fetch(new Request('https://dts-probe/stability'), {})).status, 400);
  // After the end date: container stopped, one 'end' event, no more alarm.
  alarmAt = null; running = true; st = await eb.look(STAB_UNTIL + 1);
  assert.equal(destroyed, 1); assert.equal(st.events.at(-1).kind, 'end'); assert.equal(alarmAt, null);
  // Gemini review: two looks at once (alarm + cron) are one look; an R2 failure still saves and re-arms the alarm.
  { const s0 = store.get('stab').looks; const eb2 = new EngineBox(ctx, env); eb2.boot = 12345;
    const T1 = STAB_UNTIL - 3_600_000; running = true; await Promise.all([eb2.look(T1), eb2.look(T1)]);
    assert.equal(store.get('stab').looks, s0 + 1, 'one look, not two');
    const bad = new EngineBox(ctx, { ARCHIVE: { put: async () => { throw new Error('r2 down'); } } }); bad.boot = 12345; alarmAt = null; boot = 'b9';
    const st2 = await bad.look(T1 + 30_000); assert.equal(alarmAt, T1 + 60_000, 'alarm re-armed'); assert.equal(store.get('stab').bootId, 'b9'); assert.ok(st2.restarts >= 2); }
  // fold: an unanswered look is noted once per 5 minutes.
  let [f, ev] = fold({}, { error: 'boom' }, 1000); assert.equal(ev.length, 1);
  [f, ev] = fold(f, { error: 'boom' }, 61_000); assert.equal(ev.length, 0); assert.equal(f.failedLooks, 2);
  assert.match(describeStab({}), /not started yet/);
}
// PR #221 fix: the keeper must not let its container stop while it sleeps (inactivity timeout after every start, a
// monitor() that keeps it awake and says how the container stopped), and the counts from before the fix start again.
{
  const { EngineBox, STAB_V } = await import('./src/engine-box.js');
  let running = false, boot = 'c1', timeouts = [], monitors = 0, endMonitor = null, waited = [];
  const store = new Map([['stab', { firstAt: 1, looks: 40, restarts: 11, bootId: 'old', events: [] }]]);
  const container = {
    get running() { return running; }, images: { base: 'img' },
    start: () => { running = true; },
    setInactivityTimeout: async (ms) => { timeouts.push(ms); },
    monitor: () => { monitors++; return new Promise((res, rej) => { endMonitor = (err) => (err ? rej(new Error(err)) : res()); }); },
    getTcpPort: () => ({ fetch: async () => Response.json({ bootId: boot, startedAt: 1, upMs: 1000, where: 'colo=NRT loc=JP', feeds: {} }) }),
  };
  const ctx = { container, waitUntil: (p) => waited.push(p), storage: { get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); }, delete: async (k) => { store.delete(k); }, setAlarm: async () => {} } };
  const T = Date.parse('2026-12-19T00:00:00Z');
  const eb = new EngineBox(ctx, {});
  let st = await eb.look(T);
  assert.equal(st.v, STAB_V); assert.equal(st.restarts || 0, 0, 'old counts dropped');
  assert.ok(st.events.some((e) => e.kind === 'reset' && /11 container restarts before it were caused by the test itself/.test(e.note)));
  assert.deepEqual(timeouts, [600_000], 'inactivity timeout set after the start');
  assert.equal(monitors, 1); assert.equal(waited.length, 1);
  st = await eb.look(T + 30_000);
  assert.equal(monitors, 1, 'no new monitor within 10 min'); assert.deepEqual(timeouts, [600_000], 'timeout set once per container');
  await eb.look(T + 11 * 60_000); assert.equal(monitors, 1, 'one monitor per container: no pile-up');
  // the container dies with an error: the monitor saves how, and the restart event says it
  endMonitor('container crashed (OOM)'); await waited.at(-1);
  assert.equal(store.get('exit').ok, false);
  running = false; boot = 'c2';
  st = await eb.look(T + 12 * 60_000);
  assert.deepEqual(timeouts, [600_000, 600_000], 'set again for the new container');
  const last = st.events.filter((e) => e.kind === 'start').at(-1);
  assert.match(last.note, /how it stopped: error \(container crashed \(OOM\)\)/);
  assert.equal(store.has('exit'), false, 'used once');
  // a restarted object finds the container running: sets the timeout again in its constructor
  const ctx2 = { ...ctx, blockConcurrencyWhile: (f) => f() };
  new EngineBox(ctx2, {}); assert.equal(timeouts.length, 3);
  // the timeout cannot be set: reported (once an hour), and tried again at the next look
  container.setInactivityTimeout = async () => { throw new Error('not allowed'); };
  running = false; boot = 'c3';
  const eb3 = new EngineBox(ctx, {});
  st = await eb3.look(T + 20 * 60_000);
  assert.ok(st.events.some((e) => e.kind === 'keep' && /could not set the container's inactivity timeout \(not allowed\)/.test(e.note)));
  st = await eb3.look(T + 21 * 60_000);
  assert.equal(st.events.filter((e) => e.kind === 'keep').length, 1, 'once an hour');
}

// PR #231: the Rust engine test (rust-box.js): one copy's keeper, and the Tokyo pick across copies.
{
  const R = await import('./src/rust-box.js');
  const { plan, fold, describe: describeRust, viewOf, genNames, colo, RustBox, rustRound, SETTLE_MS, MAX_ROLLS_DAY, RUST_UNTIL } = R;
  const T = Date.parse('2026-12-23T00:00:00Z');
  assert.equal(colo('colo=NRT loc=JP'), 'NRT'); assert.equal(colo(null), null);
  const status = (boot, c, extra = {}) => ({ engine: { bootId: boot, where: `colo=${c} loc=JP`, timerLagMs: { worstEver: 3, over1s: 0 }, cpu: { pctSinceStart: 1.2 }, memMb: 6, upMs: 60_000, version: 'PR #231' }, paradexRtt: { httpMs: { last: 9, medianLastHour: 8, best: 7 }, tcpMs: { medianLastHour: 2 } }, feed: { messages: 10, reconnects: 0, longestQuietMs: 300, decodeErrors: 0 }, ...extra });
  // fold: first start, then a restart (new bootId) and a move are seen
  let [st] = fold({}, { started: true, status: status('a', 'KIX') }, T);
  assert.equal(st.colo, 'KIX'); assert.equal(st.restarts, 0); assert.equal(st.events[0].kind, 'start');
  [st] = fold(st, { status: status('b', 'NRT') }, T + 30_000);
  assert.equal(st.restarts, 1); assert.ok(st.events.some((e) => e.kind === 'moved' && /NRT \(was KIX\)/.test(e.note)));
  [st] = fold(st, { error: 'timeout' }, T + 60_000); assert.equal(st.failedLooks, 1);
  st.running = true;
  assert.deepEqual(viewOf(st), { running: true, colo: 'NRT', httpMs: 8, upSince: T });

  // plan: round 0 starts 3 copies; none answers yet: keep them running
  const v = (c, ms = 10) => ({ running: true, colo: c, httpMs: ms });
  let out = plan(null, {}, T);
  assert.deepEqual(out.run, genNames(0)); assert.deepEqual(out.stop, []);
  // one lands in Tokyo: it is kept, the others stop
  out = plan(out.pick, { 'rust-g0-0': v('KIX'), 'rust-g0-1': v('NRT', 9), 'rust-g0-2': v('NRT', 7) }, T + 600_000);
  assert.deepEqual(out.run, ['rust-g0-2']); assert.deepEqual(out.stop.sort(), ['rust-g0-0', 'rust-g0-1']);
  assert.equal(out.pick.chosen, 'rust-g0-2'); assert.ok(out.events.some((e) => e.kind === 'chosen'));
  // next round: nothing to stop again (confirmed stopped by rustRound)
  out.pick.done = out.stop;
  out = plan(out.pick, { 'rust-g0-2': v('NRT') }, T + 1_200_000);
  assert.deepEqual(out.run, ['rust-g0-2']); assert.deepEqual(out.stop, []);
  // the kept copy restarts in Osaka: a new round starts while it keeps running (make before break)
  out = plan(out.pick, { 'rust-g0-2': v('KIX') }, T + 1_800_000);
  assert.equal(out.pick.gen, 1); assert.equal(out.pick.prev, 'rust-g0-2'); assert.equal(out.pick.chosen, null);
  assert.deepEqual(out.run.sort(), [...genNames(1), 'rust-g0-2'].sort()); assert.deepEqual(out.stop, []);
  // round 1 finds Tokyo: the old copy stops
  out = plan(out.pick, { 'rust-g0-2': v('KIX'), 'rust-g1-0': v('SIN'), 'rust-g1-1': v('NRT'), 'rust-g1-2': v('KIX') }, T + 2_400_000);
  assert.equal(out.pick.chosen, 'rust-g1-1'); assert.ok(out.stop.includes('rust-g0-2')); assert.equal(out.pick.prev, null);

  // no Tokyo: a new round only after SETTLE_MS, at most MAX_ROLLS_DAY a day, then the copy closest to Paradex is kept
  let p = plan(null, {}, T).pick; let t = T;
  for (let i = 0; i < MAX_ROLLS_DAY; i++) {
    const names = genNames(p.gen);
    const views = Object.fromEntries(names.map((n, k) => [n, v('KIX', 20 + k)]));
    assert.deepEqual(plan(p, views, t + SETTLE_MS - 1).stop, [], 'too early to give up');
    out = plan(p, views, t + SETTLE_MS); t += SETTLE_MS; p = out.pick;
    assert.equal(p.gen, i + 1); assert.deepEqual(out.stop.sort(), names.sort()); p.done = [...(p.done || []), ...out.stop];
  }
  const last = genNames(p.gen);
  out = plan(p, Object.fromEntries(last.map((n, k) => [n, v(k === 1 ? 'ICN' : 'KIX', k === 1 ? 15 : 30)])), t + SETTLE_MS);
  assert.equal(out.pick.chosen, last[1]); assert.equal(out.pick.accepted, 'ICN'); assert.ok(out.events.some((e) => e.kind === 'accept' && /WARNING/.test(e.note)));
  // accepted city: kept without new rounds while it stays there
  out = plan(out.pick, { [last[1]]: v('ICN') }, t + SETTLE_MS + 600_000);
  assert.deepEqual(out.run, [last[1]]); assert.equal(out.pick.gen, p.gen);
  // a day later, rounds are allowed again: if it moves, a new round starts
  out = plan(out.pick, { [last[1]]: v('KIX') }, t + 86_400_000 + SETTLE_MS);
  assert.equal(out.pick.gen, p.gen + 1); assert.equal(out.pick.prev, last[1]);

  // end date: everything stops, no more rounds
  out = plan({ gen: 2, genAt: T, chosen: 'rust-g1-1', prev: null, done: [] }, {}, RUST_UNTIL);
  assert.deepEqual(out.run, []); assert.ok(out.stop.includes('rust-g1-1')); assert.ok(out.pick.endedAt);

  // describe: plain words, both before and after a pick
  assert.match(describeRust(null, null, T), /Not started yet/);
  const txt = describeRust({ gen: 0, chosen: 'rust-g0-1', chosenAt: T, events: [] }, { ...st, last: status('b', 'NRT') }, T);
  assert.match(txt, /Kept copy: rust-g0-1/); assert.match(txt, /Paradex round trip.*median last hour 8 ms/); assert.match(txt, /CPU: 1.2%/);
  assert.doesNotMatch(describeRust({ gen: 0, chosen: 'x', accepted: null, events: [] }, {}, T), /WARNING/);

  // the keeper object: starts the container with the Rust image, internet on, looks every 30 s, stops on request
  const store = new Map(); let alarmAt = null, started = null, running = false, destroyed = 0; const timeouts = [];
  const container = {
    get running() { return running; }, images: { rust: 'IMG' },
    start(o) { started = o; running = true; },
    async destroy() { destroyed++; running = false; },
    async setInactivityTimeout(ms) { timeouts.push(ms); },
    getTcpPort: () => ({ fetch: async () => Response.json(status('z1', 'NRT')) }),
  };
  const ctx = { container, storage: { get: async (k) => store.get(k), put: async (k, val) => { store.set(k, val); }, setAlarm: async (a) => { alarmAt = a; }, deleteAlarm: async () => { alarmAt = null; } } };
  const rb = new RustBox(ctx, {});
  let s1 = await rb.look(T);
  assert.equal(started.image, 'IMG'); assert.equal(started.enableInternet, true); assert.deepEqual(started.instance, R.RUST_SIZE);
  assert.equal(started.env.HOST_KIND, 'cloudflare'); assert.deepEqual(timeouts, [600_000]); assert.equal(alarmAt, T + 30_000);
  assert.equal(s1.colo, 'NRT'); assert.equal(s1.running, true);
  s1 = await rb.look(T + 30_000); assert.equal(s1.looks, 2); assert.equal(timeouts.length, 1, 'set once per container');
  s1 = await (await rb.fetch(new Request('http://rust/?stop=1'))).json();
  assert.equal(s1.stopped, true); assert.equal(destroyed, 1); assert.equal(alarmAt, null);
  started = null; await rb.look(T + 60_000); assert.equal(started, null, 'a stopped copy never starts again');

  // the 10-minute round: reads the pick, looks at the copies, stops the others, writes the page to R2
  const r2 = new Map(); const calls = [];
  const fake = { RUSTBOX: { getByName: (n, o) => { assert.equal(o.locationHint, 'apac-ne'); return { fetch: async (u) => { calls.push(`${n} ${new URL(u).search}`); const stop = u.includes('stop=1'); if (u.includes('restart=1')) return Response.json({ at: T + 600_000, stoppedMs: 800, answerMs: 1500, pricesMs: 4200, colo: 'NRT' }); return Response.json(stop ? { stopped: true } : { running: true, colo: n.endsWith('-1') ? 'NRT' : 'KIX', last: status('q', 'NRT'), firstAt: T }); } }; } },
    ARCHIVE: { get: async (k) => (r2.has(k) ? { json: async () => JSON.parse(r2.get(k)) } : null), put: async (k, val) => { r2.set(k, val); } } };
  let o1 = await rustRound(fake, T);   // first round: 3 copies looked at; rust-g0-1 is in Tokyo -> kept
  assert.equal(o1.pick.chosen, 'rust-g0-1'); assert.deepEqual(o1.stop.sort(), ['rust-g0-0', 'rust-g0-2']);
  assert.ok(calls.includes('rust-g0-0 ?stop=1')); assert.match(r2.get('lookups/rusttest/latest.txt'), /Kept copy: rust-g0-1/);
  calls.length = 0; o1 = await rustRound(fake, T + 600_000);
  assert.deepEqual(calls, ['rust-g0-1 ?restart=1', 'rust-g0-1 ?look=1'], 'PR #234: the restart test once, then only the kept copy is looked at');
  assert.equal(o1.pick.restartTest.pricesMs, 4200);
  assert.match(r2.get('lookups/rusttest/latest.txt'), /Restart test \(on purpose, pass mark 30 s\): prices back 4\.2 s after the stop .* back in NRT: PASS/);
  assert.match(r2.get('lookups/rusttest/latest.txt'), /Ends 2026-12-23 00:40 UTC/);
  calls.length = 0; o1 = await rustRound(fake, T + 1_200_000);
  assert.deepEqual(calls, ['rust-g0-1 ?look=1'], 'the restart test runs only once');
  calls.length = 0; o1 = await rustRound(fake, T + 600_000 + R.END_AFTER_TEST_MS);
  assert.ok(o1.pick.endedAt, 'the test ends 30 min after the restart test'); assert.ok(calls.includes('rust-g0-1 ?stop=1'));
  assert.equal(R.endOf({}), RUST_UNTIL); assert.equal(R.endOf({ restartTest: { at: RUST_UNTIL } }), RUST_UNTIL, 'never later than the end date');
  r2.clear();
  assert.equal(await rustRound({}, T), null, 'no binding: does nothing');
  // a failed stop is not counted as done: it is tried again at the next round
  let fail = true; const calls2 = [];
  const fake2 = { RUSTBOX: { getByName: (n) => ({ fetch: async (u) => { calls2.push(`${n} ${new URL(u).search}`); if (u.includes('stop=1')) { if (fail) throw new Error('blip'); return Response.json({ stopped: true }); } return Response.json({ running: true, colo: n.endsWith('-1') ? 'NRT' : 'KIX', last: status('q', 'NRT') }); } }) },
    ARCHIVE: { get: async (k) => (r2.has(k) ? { json: async () => JSON.parse(r2.get(k)) } : null), put: async (k, val) => { r2.set(k, val); } } };
  r2.clear(); o1 = await rustRound(fake2, T); assert.deepEqual(o1.pick.done || [], []);
  fail = false; calls2.length = 0; o1 = await rustRound(fake2, T + 600_000);
  assert.ok(calls2.includes('rust-g0-0 ?stop=1'), 'retried'); assert.deepEqual(o1.pick.done.sort(), ['rust-g0-0', 'rust-g0-2']);
  // end date: the kept copy is stopped, the page keeps its last numbers, then the cron does nothing more
  o1 = await rustRound({ ...fake2, RUSTBOX: { getByName: (n) => ({ fetch: async (u) => Response.json(u.includes('stop=1') ? { stopped: true, running: false, colo: 'NRT', restarts: 0, last: status('q', 'NRT') } : {}) }) } }, RUST_UNTIL);
  assert.ok(o1.pick.endedAt && o1.pick.allStopped); assert.match(r2.get('lookups/rusttest/latest.txt'), /median last hour 8 ms/);
  assert.equal(await rustRound(fake2, RUST_UNTIL + 600_000), null);
  // PR #234: the restart test on the keeper: stop, start again, wait for Paradex messages; noted, not counted as a restart
  { const st3 = new Map(); let alarm3 = null, run3 = true, boot3 = 'old', msgs = 0, destroys = 0, starts = 0;
    const c3 = { get running() { return run3; }, images: { rust: 'IMG' }, start() { starts++; run3 = true; boot3 = 'new'; msgs = 0; }, async destroy() { destroys++; run3 = false; }, async setInactivityTimeout() {},
      getTcpPort: () => ({ fetch: async () => { const j = status(boot3, 'NRT'); j.feed.messages = msgs; msgs += 1; return Response.json(j); } }) };
    const ctx3 = { container: c3, storage: { get: async (k) => st3.get(k), put: async (k, val) => { st3.set(k, val); }, setAlarm: async (a) => { alarm3 = a; }, deleteAlarm: async () => { alarm3 = null; } } };
    const rb3 = new RustBox(ctx3, {});
    await rb3.look(T);
    const res = await (await rb3.fetch(new Request('http://rust/?restart=1'))).json();
    assert.equal(destroys, 1); assert.equal(starts, 1); assert.equal(res.colo, 'NRT'); assert.ok(res.pricesMs >= res.answerMs && res.answerMs >= res.stoppedMs);
    const kept = st3.get('rt'); assert.equal(kept.restarts, 0, 'not counted as a fault'); assert.ok(kept.events.some((e) => e.kind === 'restart test'));
    assert.equal(kept.bootId, 'new'); assert.ok(alarm3);
    // a look in progress is waited for, and a look asked during the test joins it (no second start)
    run3 = false; const lk = rb3.look(T + 60_000); const rt2 = rb3.restartTest(T + 60_000); const lk2 = rb3.look(T + 61_000);
    await Promise.all([lk, rt2, lk2]); assert.equal(starts, 3, 'look start + test start only');
    // a stop during the test wins: the new container is destroyed again
    const before = destroys; const rt3 = rb3.restartTest(T + 120_000); await rb3.stop(st3.get('rt')); await rt3;
    assert.equal(run3, false); assert.ok(destroys > before); assert.equal(st3.get('rt').stopped, true); }
  // after the restart test the copy is kept wherever it came back (no new rounds before the end)
  { const o = plan({ gen: 1, genAt: T, chosen: 'rust-g1-1', restartTest: { at: T }, done: [] }, { 'rust-g1-1': v('KIX') }, T + 600_000);
    assert.deepEqual(o.run, ['rust-g1-1']); assert.equal(o.pick.gen, 1); }
  // a stop that arrives while a look waits for the container wins: no new alarm, container destroyed
  { const st2 = new Map(); let alarm2 = null, run2 = true, gate; const wait = new Promise((r) => { gate = r; });
    const c2 = { get running() { return run2; }, images: { rust: 'IMG' }, start() { run2 = true; }, async destroy() { run2 = false; }, async setInactivityTimeout() {},
      getTcpPort: () => ({ fetch: async () => { await wait; return Response.json(status('w', 'NRT')); } }) };
    const ctx2 = { container: c2, storage: { get: async (k) => st2.get(k), put: async (k, val) => { st2.set(k, val); }, setAlarm: async (a) => { alarm2 = a; }, deleteAlarm: async () => { alarm2 = null; } } };
    const rb2 = new RustBox(ctx2, {});
    const pending = rb2.look(T); await new Promise((r) => setTimeout(r, 5));
    await rb2.fetch(new Request('http://rust/?stop=1')); gate();
    const end = await pending;
    assert.equal(end.stopped, true); assert.equal(alarm2, null); assert.equal(run2, false); assert.equal(st2.get('rt').stopped, true); }
}
console.log(sl);
console.log(text, '\n\nall probe tests passed');
