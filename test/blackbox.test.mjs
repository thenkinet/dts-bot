// blackbox.test.mjs (PR #153): the black box. Engine side (blackbox.js, socket.js reports, busy.js stalls), desk side
// (desk/src/blackbox-store.js on a fake storage: silence, heard again, deploy vs restart), and the words of /incidents.
import assert from 'node:assert/strict';
import { BlackBox, describeIncidents, describeIncident, safePath, BB_FLUSH_MS, BB_SAME_MS, BB_QUEUE_MAX } from '../src/blackbox.js';
import { Socket } from '../src/socket.js';
import { BusyGauge } from '../src/busy.js';
import { fakeFetch } from './fake-ws.mjs';
import { bbIncidents, bbBeat, bbAlarm, bbRead, BB_SILENT_MS, BB_KEEP_MS, cleanRow } from '../desk/src/blackbox-store.js';
import { runCommand, APP_COMMANDS, COMMANDS } from '../src/commands.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

function fakeStorage() {
  const m = new Map(); let alarm = null;
  return {
    m, get: async (k) => m.get(k),
    put: async (k, v) => { if (typeof k === 'object') { assert.ok(Object.keys(k).length <= 128); for (const [a, b] of Object.entries(k)) m.set(a, b); } else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '', start, end, limit, reverse } = {}) => {
      let a = [...m].filter(([k]) => k.startsWith(prefix) && (start == null || k >= start) && (end == null || k < end)).sort(([x], [y]) => (x < y ? -1 : 1));
      if (reverse) a.reverse();
      if (limit) a = a.slice(0, limit);
      return new Map(a);
    },
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; },
  };
}

await t('note: batched to the desk after 2 s, one call; the same event within a minute is counted, not repeated', async () => {
  let now = 1_000_000; const timers = []; const sent = [];
  const bb = new BlackBox({ send: async (rows) => { sent.push(rows); }, now: () => now, setTimer: (f, ms) => timers.push({ f, ms }) });
  assert.equal(bb.note('drop', { feed: 'paradex', why: 'closed 1006' }), true);
  assert.equal(bb.note('drop', { feed: 'paradex', why: 'closed 1006' }), false);   // same feed, same minute
  assert.equal(bb.note('drop', { feed: 'binance perp', why: 'closed 1011' }), true);
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, BB_FLUSH_MS);
  timers.shift().f(); await flush();
  assert.equal(sent.length, 1); assert.equal(sent[0].length, 2);
  assert.deepEqual(sent[0][0].slice(1, 4), ['warning', 'drop', 'engine']);
  now += BB_SAME_MS;
  bb.note('drop', { feed: 'paradex', why: 'closed 1006' });
  timers.shift().f(); await flush();
  assert.equal(sent[1][0][4].more, 1, 'the one left out is counted on the next');
});

await t('a desk that does not answer: rows wait (500 at most) and go with the next try; nothing throws', async () => {
  let ok = false; const sent = []; const timers = [];
  const bb = new BlackBox({ send: async (rows) => { if (!ok) throw new Error('desk down'); sent.push(...rows); }, setTimer: (f) => timers.push(f) });
  for (let i = 0; i < BB_QUEUE_MAX + 20; i++) bb.note('slow', { path: `/p${i}`, ms: 1500 });
  timers.shift()(); await flush();
  assert.equal(bb.status().waiting, BB_QUEUE_MAX); assert.equal(bb.status().dropped, 20); assert.match(bb.status().lastError, /desk down/);
  ok = true; await bb.flush();
  assert.equal(sent.length, BB_QUEUE_MAX); assert.equal(bb.status().waiting, 0);
});

await t('a socket reports drop (close code, reason), failed connects, then reconnect with tries and down time', async () => {
  let now = 0; const timers = [];
  const f = fakeFetch();
  const s = new Socket({ name: 'binance perp (relay 1)', url: 'https://x/ws', fetchFn: f, now: () => now, setTimer: (fn, ms) => timers.push({ at: now + ms, fn }) });
  const got = []; s.report = (k, d) => got.push([k, d]);
  await s.start(); f.sockets[0].emit({ a: 1 }); now = 4_000; f.sockets[0].emit({ a: 2 });
  assert.equal(got.length, 0, 'a 4 s gap is not a quiet spell');
  now = 20_000;
  for (const fn of f.sockets[0].handlers.close) fn({ code: 1011, reason: 'upstream closed' });
  assert.equal(got[0][0], 'drop'); assert.equal(got[0][1].code, 1011); assert.equal(got[0][1].reason, 'upstream closed');
  assert.equal(got[0][1].upMs, 20_000); assert.equal(got[0][1].lastMsgAgoMs, 16_000);
  now += 1000; timers.shift().fn(); await flush();
  now += 2000; f.sockets[1].emit({ a: 3 });
  const back = got.find((g) => g[0] === 'reconnect');
  assert.ok(back, JSON.stringify(got)); assert.equal(back[1].downMs, 3000); assert.equal(back[1].tries, 1);
  now += 6000; f.sockets[1].emit({ a: 4 });
  assert.deepEqual(got.at(-1), ['quiet', { gapMs: 6000 }]);
});

await t('a refused connect is a "retry" line; the reconnect after it counts both tries', async () => {
  let now = 0; const timers = [];
  let refuse = false;
  const f0 = fakeFetch(), f = async (u, i) => (refuse ? new Response('no', { status: 403 }) : f0(u, i));
  const s = new Socket({ name: 'paradex', url: 'https://x/ws', fetchFn: f, now: () => now, setTimer: (fn, ms) => timers.push({ at: now + ms, fn }) });
  const got = []; s.report = (k, d) => got.push([k, d]);
  await s.start(); f0.sockets[0].emit({}); refuse = true;
  f0.sockets[0].drop(1006);
  timers.shift().fn(); await flush();
  assert.equal(got[1][0], 'retry'); assert.match(got[1][1].why, /HTTP 403/);
  refuse = false; now = 4000; timers.shift().fn(); await flush();
  f0.sockets[1].emit({});
  assert.equal(got.at(-1)[0], 'reconnect'); assert.equal(got.at(-1)[1].tries, 2); assert.equal(got.at(-1)[1].downMs, 4000);
});

await t('busy gauge: a timer 250 ms+ late is a stall, with when it started', () => {
  let now = 0; const st = [];
  const g = new BusyGauge({ now: () => now, every: () => 1, stopEvery: () => {}, onStall: (late, from) => st.push([late, from]) }).start();
  now = 50; g.tick(); now = 150; g.tick(); assert.equal(st.length, 0);
  now = 150 + 50 + 400; g.tick();
  assert.deepEqual(st, [[400, 150]]);
});

await t('desk: start rows are compared with the last heartbeat (deploy vs Cloudflare restart)', async () => {
  const st = fakeStorage();
  await bbBeat(st, { boot: 1, version: 'PR #152' }, 1_000);
  await bbIncidents(st, [[61_000, 'warning', 'start', 'engine', { version: 'PR #153', boot: 2 }], 'junk', [0, 'x']], 61_000);
  await bbIncidents(st, [[62_000, 'warning', 'start', 'engine', { version: 'PR #152', boot: 3 }]], 62_000);
  const { rows } = await bbRead(st, { since: 0, now: 70_000 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0][4].deploy, true); assert.equal(rows[0][4].prevVersion, 'PR #152'); assert.equal(rows[0][4].sinceBeatMs, 60_000);
  assert.equal(rows[1][4].deploy, false);
  assert.match(describeIncident(rows[0]), /NEW CODE \(deploy, was PR #152\)/);
  assert.match(describeIncident(rows[1]), /Cloudflare restarted it/);
  assert.equal(cleanRow([1, 'nonsense', 'k', 'w', 5])[1], 'info');
  // The new copy's heartbeat first, its start row 2 s later (the usual order): still compared with the copy before.
  await bbBeat(st, { boot: 4, version: 'PR #154' }, 100_000);
  await bbIncidents(st, [[100_500, 'warning', 'start', 'engine', { version: 'PR #154', boot: 4 }]], 102_000);
  const last = (await bbRead(st, { since: 0 })).rows.at(-1);
  assert.equal(last[4].deploy, true); assert.equal(last[4].prevVersion, 'PR #152');
});

await t('desk: heartbeat stops -> "silent" with the last state; comes back -> "heard again", restarted or stuck', async () => {
  const st = fakeStorage(); const T = 1_800_000_000_000;
  const snap = { boot: 7, version: 'PR #153', busy: { p99: 3, max: 40 }, feeds: { paradex: { state: 'open', ago: 80 } }, running: [{ path: '/app/data?range=7d', ms: 12_000 }] };
  await bbBeat(st, snap, T);
  assert.ok((await st.getAlarm()) <= T + 60_000, 'the alarm watches the heartbeat');
  await bbAlarm(st, T + 60_000);
  assert.equal((await bbRead(st, { now: T })).rows.length, 0, 'not silent yet at 60 s');
  await bbAlarm(st, T + BB_SILENT_MS);
  await bbAlarm(st, T + BB_SILENT_MS + 60_000);   // written once
  let r = await bbRead(st, { now: T + 200_000 });
  assert.equal(r.rows.length, 1); assert.equal(r.rows[0][2], 'silent');
  assert.match(describeIncident(r.rows[0]), /ENGINE SILENT: no heartbeat since .*\/app\/data\?range=7d \(running 12 s\)/);
  assert.match(describeIncidents(r, { hours: 24 }), /Engine: SILENT, last heartbeat/);
  // Same copy (same boot) comes back by itself.
  await bbBeat(st, { ...snap }, T + 46 * 60_000);
  r = await bbRead(st, { now: T + 46 * 60_000 });
  assert.equal(r.rows.at(-1)[2], 'back'); assert.equal(r.rows.at(-1)[4].restarted, false);
  assert.match(describeIncident(r.rows.at(-1)), /after 46 min silent .*NOT restarted/);
  // A gap the alarm had not seen yet, with a new boot and new code = restart with new code.
  await bbBeat(st, { ...snap, boot: 8, version: 'PR #154' }, T + 50 * 60_000);
  r = await bbRead(st, { now: T + 50 * 60_000 });
  assert.match(describeIncident(r.rows.at(-1)), /restarted with new code PR #154/);
  assert.match(describeIncidents(r, { hours: 24 }), /Engine: alive, last heartbeat 0 ms ago, code PR #154/);
});

await t('desk: rows older than 30 days are cleaned by the alarm', async () => {
  const st = fakeStorage(); const T = 1_800_000_000_000;
  await bbIncidents(st, [[T - BB_KEEP_MS - 1, 'info', 'quiet', 'engine', {}], [T, 'info', 'quiet', 'engine', {}]], T);
  await bbAlarm(st, T);
  assert.equal((await bbRead(st, { now: T })).rows.length, 1);
});

await t('/incidents words: summary counts (with "more"), newest first, plain sentences', () => {
  const T = 1_800_000_000_000;
  const rows = [
    [T, 'warning', 'drop', 'engine', { feed: 'binance perp (relay 1)', why: 'closed 1011', code: 1011, upMs: 3_600_000, lastMsgAgoMs: 40, more: 2 }],
    [T + 1000, 'info', 'reconnect', 'engine', { feed: 'binance perp (relay 1)', downMs: 4200, tries: 3, ageMs: 35 }],
    [T + 2000, 'warning', 'stall', 'engine', { lateMs: 1400, from: T + 600 }],
    [T + 3000, 'warning', 'slow', 'engine', { path: '/app/data?range=7d', ms: 2300, status: 200 }],
    [T + 4000, 'critical', 'freeze', 'engine', { lateMs: 47 * 60_000, from: T - 47 * 60_000 }],
    [T + 5000, 'critical', 'no_answer', 'front door', { error: 'engine: no answer in 15 s', minutes: 10 }],
  ];
  const text = describeIncidents({ rows, last: { beatAt: T + 5000, boot: T - 86_400_000, version: 'PR #153' }, now: T + 6000 }, { hours: 24 });
  assert.match(text, /2 freezes or silences/); assert.match(text, /3 feed drops/); assert.match(text, /1 engine stalls/); assert.match(text, /1 slow requests/);
  assert.match(text, /Binance perp \(relay 1\) connection dropped \(closed 1011, close code 1011 = server error/);
  assert.match(text, /back: data again 4\.2 s after the drop \(3 tries\); first message 35 ms old/);
  assert.match(text, /ENGINE FROZEN or paused 47 min/);
  assert.ok(text.indexOf('NOT ANSWERING') < text.indexOf('connection dropped'), 'newest first');
  assert.match(describeIncidents({ rows: [], last: null, now: T }), /Nothing recorded/);
});

await t('safePath keeps the route and harmless settings only (no token)', () => {
  assert.equal(safePath('https://engine/app/data?range=7d&token=abc&book=rpi'), '/app/data?range=7d&book=rpi');
  assert.equal(safePath('https://engine/feed'), '/feed');
});

await t('/incidents: Telegram and the app read the desk directly (works while the engine is stuck); 7d; off', async () => {
  const asked = [];
  const env = { BLACKBOX: 'on', DESK_RECORDER: { idFromName: (n) => n, get: (id) => ({ readIncidents: async (o) => { asked.push([id, o]); return { rows: [], last: { beatAt: Date.now(), boot: 1, version: 'PR #153' }, now: Date.now() }; } }) },
    ENGINE: { idFromName: () => 'e', get: () => ({ fetch: () => new Promise(() => {}) }) } };   // a stuck engine
  const outs = [];
  const out = { text: async (x) => outs.push(x), pre: async (x) => outs.push(x), to: 'app' };
  await runCommand(env, '/incidents 7d', out);
  assert.equal(asked[0][0], 'blackbox');
  assert.ok(Math.abs(Date.now() - asked[0][1].since - 7 * 86_400_000) < 5000);
  assert.match(outs[0], /Black box, last 7 days/);
  await runCommand({}, '/incidents', out);
  assert.match(outs[1], /Black box: off/);
  assert.ok(APP_COMMANDS.incidents); assert.ok(COMMANDS.some((c) => c.command === 'incidents'));
});

await t('engine: a slow request goes to the desk object "blackbox"; requests running are in the heartbeat (PR #216: the start row is written by ensureFeed, not the constructor)', async () => {
  const { Engine } = await import('../src/engine.js');
  const got = [];
  const stub = { incidents: async (rows) => { got.push(...rows); return { written: rows.length }; }, beat: async () => ({ ok: true }) };
  const st = { get: async () => undefined, put: async () => {}, list: async () => new Map(), getAlarm: async () => 1, setAlarm: async () => {}, delete: async () => {} };
  const e = new Engine({ storage: st, id: { toString: () => 'x' } }, { BLACKBOX: 'on', DESK_RECORDER: { idFromName: (n) => n, get: (id) => { assert.equal(id, 'blackbox'); return stub; } } });
  let release; const slow = new Promise((r) => { release = r; });
  const real = Date.now; let fake = real();
  Date.now = () => fake;
  try {
    const { ROUTES } = await import('../src/engine-routes.js');
    const orig = ROUTES['/version'];
    ROUTES['/version'] = async () => { await slow; return new Response('ok'); };
    const p = e.fetch(new Request('https://engine/version?token=x'));
    await flush();
    assert.deepEqual(e.bbState().running.map((r) => r.path), ['/version']);
    fake += 2500; release(); await p;
    ROUTES['/version'] = orig;
    assert.equal(e.bbState().running.length, 0);
  } finally { Date.now = real; }
  await e.bb().flush();
  assert.equal(got.length, 1, 'no start row from the constructor'); assert.equal(got[0][2], 'slow'); assert.equal(got[0][4].path, '/version'); assert.equal(got[0][4].ms, 2500);
  assert.equal(new Engine({ storage: st, id: { toString: () => 'x' } }, {}).bb(), null, 'off without BLACKBOX');
});

await t('front door 10-min check: "not answering" and "answering again" also go to the black box', async () => {
  const { engineWatch } = await import('../src/watchdog.js');
  let state = null, now = 1_000_000; const notes = [];
  const base = { load: async () => state, save: async (x) => { state = x; }, alert: async () => {}, note: async (k, d) => notes.push([k, d]), now: () => now };
  await engineWatch({ ...base, ping: () => Promise.reject(new Error('engine: no answer in 15 s')) });
  now += 20 * 60_000;
  await engineWatch({ ...base, ping: async () => {} });
  assert.deepEqual(notes.map((n) => n[0]), ['no_answer', 'answer_again']);
  assert.equal(notes[1][1].minutes, 20);
});

await t('PR #216: a start row says how long the old copy ran; engine_reset rows in words; probes no longer write starts', async () => {
  const st = fakeStorage();
  await bbBeat(st, { boot: 1_000, version: 'PR #216' }, 3_600_000);
  await bbIncidents(st, [[7_201_000, 'warning', 'start', 'engine', { version: 'PR #216', boot: 7_201_000 }]], 7_201_000);
  const { rows } = await bbRead(st, { since: 0, now: 7_300_000 });
  assert.equal(rows[0][4].prevUpMs, 7_200_000);
  assert.match(describeIncident(rows[0]), /the old copy ran 2.0 h/);
  assert.match(describeIncident([0, 'warning', 'engine_reset', 'cro', { error: 'Durable Object exceeded its memory limit', prevUpMs: 3 * 3_600_000 }]), /after 3.0 h.*memory limit/);
  assert.match(describeIncident([0, 'warning', 'engine_reset', 'cro', { error: null, prevUpMs: 60_000 }]), /no reason given/);
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  const ctor = src.slice(src.indexOf('  constructor(ctx, env) {'), src.indexOf('  bb() {'));
  assert.doesNotMatch(ctor, /note\('start'/, 'the constructor (also run by /placeprobe copies) writes no start row');
  assert.match(src.slice(src.indexOf('  ensureFeed() {')), /_startNoted[\s\S]*note\('start'/);
});

await t('PR #217: storeSizes lists the biggest lists / maps / texts of an object, apart from binary buffers; mem rows in words', async () => {
  const { storeSizes } = await import('../src/mem-sizes.js');
  const o = { a: { rows: Array.from({ length: 3000 }, (_, i) => ({ i })), small: [1, 2] }, m: new Map(Array.from({ length: 1500 }, (_, i) => [i, i])),
    buf: new Float64Array(200_000), txt: 'x'.repeat(200_000), env: { secret: Array.from({ length: 5000 }) }, deep: { x: { y: { z: [] } } } };
  o.self = o;
  const r = storeSizes(o);
  assert.deepEqual(r.top.map(([p, n, k]) => [p, n, k]), [['txt', 200_000, 'text'], ['a.rows', 3000, 'list'], ['m', 1500, 'map']]);
  assert.equal(r.bufMB, 1.5); assert.equal(r.cut, false);
  assert.equal(storeSizes(o, { budget: 2 }).cut, true, 'a budget stops the count');
  // Gemini review: a 5 ms limit, dictionaries (objects with many keys) listed, small collections looked at whole.
  let clock = 0; const slow = storeSizes({ a: Array.from({ length: 30 }, () => ({ b: Array.from({ length: 30 }, () => ({ c: 1 })) })) }, { now: () => (clock += 1) });
  assert.equal(slow.cut, true, 'the time limit stops the count');
  const dict = {}; for (let i = 0; i < 5000; i++) dict['k' + i] = i;
  assert.deepEqual(storeSizes({ dict }).top, [['dict', 5000, 'keys']]);
  const books = new Map(Array.from({ length: 8 }, (_, i) => [i, { fills: i === 6 ? Array.from({ length: 2000 }) : [] }]));
  assert.deepEqual(storeSizes({ books }).top.map((x) => x[0]), ['books{}.fills'], 'the 7th of 8 books is looked at');
  assert.doesNotThrow(() => storeSizes({ p: new Proxy({}, { get() { throw new Error('x'); } }) }), 'an odd object does not break the count');
  // /incidents: only the newest mem row is listed
  const many = [[1_000, 'info', 'mem', 'engine', { upMs: 1, top: [] }], [2_000, 'warning', 'drop', 'engine', { feed: 'paradex', why: 'x' }], [3_000, 'info', 'mem', 'engine', { upMs: 2, top: [] }]];
  const txt = describeIncidents({ rows: many, now: 4_000 });
  assert.equal((txt.match(/Engine memory stores/g) || []).length, 1);
  assert.match(describeIncident([0, 'info', 'mem', 'engine', { upMs: 7_200_000, top: r.top, bufMB: 1.5, ms: 1 }]), /after 2.0 h up: txt 200000 chars, a.rows 3000, m 1500; buffers 1.5 MB/);
  const src = (await import('node:fs')).readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8');
  assert.match(src, /note\('mem'/, 'the engine writes the mem row');
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\nblackbox: all passed');
