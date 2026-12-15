// standby.test.mjs (PR #177): one leading engine slot, kept by the pause flag; the standby takes over after 3 min
// of silence (CRO), the bot is paused at every change, and an engine that does not lead never trades.
import assert from 'node:assert/strict';
import { Control } from '../src/control.js';
import { Cro, FAILOVER_MS, FAILOVER_GAP_MS } from '../src/cro-do.js';
import { Engine } from '../src/engine.js';
import { refreshLeader, leaderSlot, setLeaderCache, engineId, engineName } from '../src/common.js';
import { describeLeader } from '../src/commands.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
const mem = () => { const m = new Map(); let alarm = null; return { m, get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } }; };
const ENV = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', ENGINE_SLOT: '3', ENGINE_STANDBY_SLOT: '5', CONTROL_SLOT: '4' };

await t('pause flag: /leader reads; a change of leader always pauses; home clears it; bad values refused', async () => {
  const c = new Control({ storage: mem() }, {});
  const call = async (p) => (await c.fetch(new Request(`https://control${p}`))).json();
  await call('/resume');
  assert.deepEqual([(await call('/leader')).leader, (await call('/leader')).halted], [null, null]);
  const a = await call('/leader?to=5&by=cro');
  assert.equal(a.leader, '5'); assert.equal(a.leaderEpoch, 1); assert.equal(a.leaderBy, 'cro'); assert.match(a.halted.by, /leader change home -> 5/);
  await call('/resume');
  const b = await call('/leader?to=home');
  assert.equal(b.leader, null); assert.equal(b.leaderEpoch, 2); assert.ok(b.halted, 'failback pauses too');
  assert.equal((await c.fetch(new Request('https://control/leader?to=x;1'))).status, 400);
});

await t('front door: the leader is read from the pause flag (cached 30 s); unreadable = keep the last one', async () => {
  setLeaderCache(null, 0);
  let leader = '5', reads = 0, fail = false;
  const env = { ...ENV, CONTROL: { idFromName: (n) => n, get: () => ({ fetch: async () => { reads++; if (fail) throw new Error('down'); return Response.json({ leader }); } }) }, ENGINE: { idFromName: (n) => n } };
  assert.equal(await refreshLeader(env, { now: 1_000 }), '5');
  assert.equal(engineId(env), 'BTC-USD-PERP@apac-ne~5', 'commands now reach the standby');
  leader = null;
  assert.equal(await refreshLeader(env, { now: 20_000 }), '5', 'cached for 30 s'); assert.equal(reads, 1);
  assert.equal(await refreshLeader(env, { now: 40_000 }), '3', 'null = home slot');
  fail = true;
  assert.equal(await refreshLeader(env, { force: true, now: 41_000 }), '3', 'an unreadable flag never moves the engine');
  setLeaderCache(null, 0);
  assert.equal(leaderSlot(ENV), '3');
});

await t('engine: only the leader may trade; home and standby slots know they are ours; a retired region is not', () => {
  const ENGINE = { idFromName: (n) => ({ toString: () => n }) };
  const mk = (s) => Object.assign(Object.create(Engine.prototype), { env: { ...ENV, ENGINE }, ctx: { id: { toString: () => engineName({ ...ENV, ENGINE_SLOT: s }) } } });
  const home = mk('3'), standby = mk('5'), other = mk('1');
  assert.equal(home.isLeader({ leader: null }), true); assert.equal(standby.isLeader({ leader: null }), false);
  assert.equal(home.isLeader({ leader: '5' }), false); assert.equal(standby.isLeader({ leader: '5' }), true);
  assert.equal(home.isLeader({ halted: null }), true, 'an older flag without the field = home behaviour');
  assert.deepEqual([home.isOwnSlot(), standby.isOwnSlot(), other.isOwnSlot()], [true, true, false]);
});

await t('engine guard: an engine that does not lead refuses every order', async () => {
  const ENGINE = { idFromName: (n) => ({ toString: () => n }) };
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ halted: null, leader: '5' }) }) };
  const e = Object.assign(Object.create(Engine.prototype), { env: { ...ENV, ENGINE, CONTROL }, ctx: { id: { toString: () => engineName(ENV) } } });
  e.paradexBlocking = () => null; e.dailyLoss = async () => ({ breached: false, loss: 0 });
  assert.match(await e.guard({}), /NOT THE LEADING ENGINE/);
});

await t('CRO: after 3 min of silence the standby leads (bot paused, new engine woken), once; no ping-pong within 30 min', async () => {
  const st = mem(); const flag = { leader: null, halted: null }; const woke = [], said = [];
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { const url = new URL(String(u)); if (url.pathname === '/leader' && url.searchParams.has('to')) { const to = url.searchParams.get('to'); flag.leader = to === 'home' ? null : to; flag.halted = { by: 'leader change' }; } if (url.pathname.startsWith('/halt')) flag.halted = { by: 'x' }; return Response.json(flag); } }) };
  const ENGINE = { idFromName: (n) => n, get: (id) => ({ fetch: async (u) => { if (String(u).endsWith('/alive')) return Response.json({ boot: 1 }); woke.push(id);   /* PR #216: the CRO's /alive check is not a wake */ return Response.json({ ok: true }); } }) };
  const cro = new Cro({ storage: st }, { ...ENV, CONTROL, ENGINE });
  cro.say = async (x) => { said.push(x); };
  const real = Date.now, T0 = 1_800_000_000_000;
  try {
    Date.now = () => T0; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + FAILOVER_MS - 1000; await cro.alarm();
    assert.equal(flag.leader, null, 'not before 3 min');
    Date.now = () => T0 + FAILOVER_MS + 1000; await cro.alarm(); await cro.alarm();
    assert.equal(flag.leader, '5'); assert.ok(flag.halted);
    assert.deepEqual(woke, ['BTC-USD-PERP@apac-ne~5'], 'the new engine is woken once');
    assert.match(said.find((x) => /FAILOVER/.test(x.text)).text, /slot 3\) has been silent 3 min, so the standby engine \(slot 5\) now leads[\s\S]*PAUSED \(confirmed\)/);
    // the standby goes silent too: no hand-back before 30 min
    Date.now = () => T0 + 2 * FAILOVER_MS + 5000; await cro.alarm();
    assert.equal(flag.leader, '5');
    Date.now = () => T0 + FAILOVER_GAP_MS + FAILOVER_MS + 5000; await cro.alarm();
    assert.equal(flag.leader, null, 'after 30 min, back home');
  } finally { Date.now = real; }
  assert.match(describeLeader(ENV, { leader: '5', leaderSince: T0, leaderBy: 'cro' }), /slot 5 \(STANDBY\)[\s\S]*by cro[\s\S]*standby slot 5/);
});

await t('CRO: no standby slot set = no takeover (the feature is off)', async () => {
  const st = mem(); let changed = false;
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { if (/to=/.test(String(u))) changed = true; return Response.json({ halted: { by: 'x' } }); } }) };
  const cro = new Cro({ storage: st }, { ...ENV, ENGINE_STANDBY_SLOT: '', CONTROL });
  cro.say = async () => {};
  const real = Date.now;
  try { Date.now = () => 1; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], 1); Date.now = () => 1 + FAILOVER_MS + 1; await cro.alarm(); }
  finally { Date.now = real; }
  assert.equal(changed, false);
});

if (fails) { console.log(`standby: ${fails} failed`); process.exit(1); }
console.log('standby: all passed');
