// recorder.test.mjs: the desk Recorder (desk/src/recorder.js) on a fake Durable Object storage.
import assert from 'node:assert/strict';
const { Recorder, prefixOf, timeOf, keyAt, keepFor, DEFAULT_KEEP_MS, PERP_BBO_KEEP_MS } = await import('../src/recorder.js');
const { PERP_BBO_KEEP_MS: ENGINE_PERP_BBO_KEEP_MS } = await import('../../src/recorder.js');
const { deskCovers, JOB_PREFIXES } = await import('../../src/data-run.js');
const { default: desk } = await import('../src/index.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

function fakeStorage() {
  const m = new Map(); let alarm = null; let puts = 0;
  return {
    m, get puts() { return puts; },
    get: async (k) => m.get(k),
    put: async (k, v) => { puts++; if (typeof k === 'object') { assert.ok(Object.keys(k).length <= 128, 'at most 128 keys a write'); for (const [a, b] of Object.entries(k)) m.set(a, b); } else m.set(k, v); },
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
const make = () => { const st = fakeStorage(); return { st, r: new Recorder({ storage: st }, {}) }; };
const now = Date.now();

await t('keys: prefix and time', () => {
  assert.equal(prefixOf(keyAt('h1s:', 1_796_000_000_000)), 'h1s:');
  assert.equal(prefixOf('h1qr:001796000000000'), 'h1qr:');
  assert.equal(prefixOf('meta:prefixes'), null);
  assert.equal(prefixOf('h1s:12'), null);
});
await t('put keeps the entries under the same keys, refuses keys without a time, sets the clean-up alarm', async () => {
  const { st, r } = make();
  const out = await r.put({ [keyAt('h1s:', now)]: { rows: [1] }, [keyAt('h1t:', now)]: { rows: [2] }, bad: 1 }, { keepMs: 3_600_000 });
  assert.deepEqual(out, { written: 2, refused: 1 });
  assert.deepEqual(st.m.get(keyAt('h1s:', now)), { rows: [1] });
  assert.equal(st.m.has('bad'), false);
  assert.deepEqual(st.m.get('meta:prefixes'), ['h1s:', 'h1t:']);
  assert.ok(await st.getAlarm());
});
await t('a big minute is written 128 keys at a time', async () => {
  const { st, r } = make();
  const e = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [keyAt('h1bp:', now + i), i]));
  assert.equal((await r.put(e)).written, 300);
  assert.equal(st.m.size, 300 + 5);   // + meta: prefixes, keep, lastPutAt, coverFrom, newest
});
await t('list reads like storage.list, only recording prefixes', async () => {
  const { r } = make();
  await r.put({ [keyAt('h1s:', 1000)]: 'a', [keyAt('h1s:', 2000)]: 'b', [keyAt('h1s:', 3000)]: 'c' });
  assert.deepEqual((await r.list({ prefix: 'h1s:', start: keyAt('h1s:', 2000) })).map(([, v]) => v), ['b', 'c']);
  assert.deepEqual((await r.list({ prefix: 'h1s:', limit: 1, reverse: true })).map(([, v]) => v), ['c']);
  await assert.rejects(() => r.list({ prefix: 'meta:' }));
  assert.equal(await r.get('meta:keep'), null);
});
await t('clean-up drops what the engine no longer keeps; Binance trades on their shorter clock', async () => {
  const { st, r } = make();
  const old = now - DEFAULT_KEEP_MS - 60_000, mid = now - 3 * 3_600_000;
  await r.put({ [keyAt('h1s:', old)]: 1, [keyAt('h1s:', mid)]: 2, [keyAt('h1bp:', mid)]: 3, [keyAt('h1bp:', now)]: 4 }, { keepMs: DEFAULT_KEEP_MS, shortKeepMs: 3_600_000 });
  await r.alarm();
  assert.deepEqual([...st.m.keys()].filter((k) => !k.startsWith('meta:')).sort(), [keyAt('h1bp:', now), keyAt('h1s:', mid)].sort());
  const s = await r.status();
  assert.equal(s.prefixes['h1s:'].oldest, mid);
  assert.equal(s.prefixes['h1bp:'].newest, now);
});
await t('PR #125: keys split over a busy minute (":n") and the per-account records are kept too', async () => {
  const t0 = 1_796_000_000_000;
  assert.equal(prefixOf(`${keyAt('h1bp:', t0)}:3`), 'h1bp:');
  assert.equal(timeOf(`${keyAt('h1bp:', t0)}:3`), t0);
  assert.equal(prefixOf(keyAt('h1r:paradex:', t0)), 'h1r:paradex:');
  assert.equal(prefixOf(keyAt('h1r:rpinohang:', t0)), 'h1r:rpinohang:');
  assert.equal(prefixOf(`${keyAt('h1e:', t0)}:1`), 'h1e:');
  assert.equal(prefixOf('mw:001796000000000'), null);
  const { r } = make();
  assert.deepEqual(await r.put({ [keyAt('h1bp:', t0)]: 1, [`${keyAt('h1bp:', t0)}:1`]: 2, [keyAt('h1r:paradex:', t0)]: 3 }), { written: 3, refused: 0 });
  assert.deepEqual((await r.list({ prefix: 'h1bp:', start: keyAt('h1bp:', t0), end: keyAt('h1bp:', t0 + 60_000) })).map(([, v]) => v), [1, 2]);
  assert.equal((await r.status()).prefixes['h1bp:'].oldest, t0);
});
await t('PR #125: coverage = complete from the first minute received; a gap restarts it; depth rows on their own clock', async () => {
  const { r } = make();
  const m = (k) => now - (now % 60_000) - k * 60_000;
  assert.equal((await r.coverage()).coverFrom, null);
  assert.equal(deskCovers(await r.coverage(), JOB_PREFIXES, m(30)), false, 'nothing received yet');
  for (let k = 30; k >= 10; k--) await r.put({ [keyAt('h1s:', m(k))]: k, [keyAt('h1t:', m(k))]: k });
  let c = await r.coverage();
  assert.equal(c.coverFrom, m(30));
  assert.equal(c.newest, m(10));
  assert.equal(deskCovers(c, JOB_PREFIXES, m(30)), true);
  assert.equal(deskCovers(c, JOB_PREFIXES, m(31)), false, 'a minute before the copy started');
  assert.equal(deskCovers(c, ['h1a:'], m(20)), false, 'a prefix the desk never gets: read the engine');
  assert.equal(deskCovers(c, ['h1s:'], m(20), m(11)), true, 'an archive slice that ended before the newest minute');
  assert.equal(deskCovers(c, ['h1s:'], m(20), m(9)), false, 'not received yet');
  await r.put({ [keyAt('h1s:', m(5))]: 5 }, { gap: true });   // minutes 9..6 were dropped by the engine
  c = await r.coverage();
  assert.equal(c.coverFrom, m(5));
  assert.equal(deskCovers(c, ['h1s:'], m(20)), false);
  assert.equal(keepFor('h1d:', { keepMs: 7, depthKeepMs: 2 }), 2);
  assert.equal(keepFor('h1bs:', { keepMs: 7, shortKeepMs: 3 }), 3);
  assert.equal(keepFor('h1s:', { keepMs: 7, shortKeepMs: 3, depthKeepMs: 2 }), 7);
  // PR #190: the Binance perp best bid/ask is kept 6 h (as the engine), never longer than the other short rows.
  assert.equal(PERP_BBO_KEEP_MS, ENGINE_PERP_BBO_KEEP_MS);
  assert.equal(keepFor('h1pb:', { keepMs: 7 * 86_400_000, shortKeepMs: 48 * 3_600_000 }), 6 * 3_600_000);
  assert.equal(keepFor('h1pb:', {}), 6 * 3_600_000);
  assert.equal(keepFor('h1k:', { keepMs: 7, shortKeepMs: 3 }), 3, 'PR #194: venue clocks kept like the other venue rows');
  assert.equal(keepFor('h1pb:', { shortKeepMs: 2 * 3_600_000 }), 2 * 3_600_000);
  // A prefix kept a shorter time is complete only over that time.
  const { r: r2 } = make();
  await r2.put({ [keyAt('h1d:', now - 3 * 3_600_000)]: 1 }, { keepMs: DEFAULT_KEEP_MS, depthKeepMs: 3_600_000 });
  assert.ok((await r2.coverage(now)).prefixes['h1d:'] >= now - 3_600_000);
});
await t('PR #125: job() runs /export in the desk over its own copy, one at a time', async () => {
  const { r } = make();
  const m0 = now - (now % 60_000);
  for (let k = 3; k >= 0; k--) await r.put({ [keyAt('h1t:', m0 - k * 60_000)]: { rows: [[m0 - k * 60_000, m0, 90_000, 0.001, 1]] } });
  const out = await r.job({ kind: 'file', fileKind: 'trades', from: m0 - 3 * 60_000, to: m0 + 60_000 });
  assert.equal(out.where, 'desk');
  assert.equal(out.files[0].lines, 4);
  assert.equal(out.files[0].minutes, 4);
  await assert.rejects(() => r.job({ kind: 'trade', from: 1, to: 2 }), /bad job/);
  const a = r.job({ kind: 'file', from: m0 - 60_000, to: m0 + 60_000 });
  await assert.rejects(() => r.job({ kind: 'file', from: m0 - 60_000, to: m0 + 60_000 }), /already running/);
  await a;
});
await t('PR #128/#131: live hub: frames go to every page of the book, at most 4 per book, quiet engine = sockets closed so pages reconnect', async () => {
  const { LiveHub, MAX_PER_BOOK, STALE_MS } = await import('../src/live-hub.js');
  let t0 = 1000;
  const hub = new LiveHub({ now: () => t0 });
  const sock = () => ({ got: [], closed: null, send(m) { this.got.push(m); }, close(c) { this.closed = c; }, addEventListener() {} });
  const a = sock(), b = sock(), c = sock();
  hub.add('pro', a); hub.add('pro', b); hub.add('rpi', c);
  assert.equal(hub.frame('pro', 'x'), 2);
  assert.deepEqual(a.got, ['x']); assert.deepEqual(c.got, []);
  assert.equal(hub.frame('nohang', 'y'), 0, 'nobody watches that book');
  const many = Array.from({ length: MAX_PER_BOOK + 1 }, () => { t0 += 1; return sock(); });
  for (const s of many) { t0 += 1; hub.add('rpi', s); }
  assert.equal(hub.count('rpi'), MAX_PER_BOOK);
  assert.equal(c.closed, 1013, 'the oldest page made room');
  t0 += STALE_MS + 1; hub.frame('pro', 'z');
  assert.equal(hub.check(), 2, 'two pages still watch');
  assert.equal(hub.count('rpi'), 0, 'no frame for the rpi book for 6 s: closed');
  assert.equal(many[1].closed, 1012);
  assert.equal(hub.count('pro'), 2, 'pro got a frame just now: kept');
  hub.drop('pro', a); hub.drop('pro', b);
  assert.equal(hub.check(), 0, 'no page left');
  const { r } = make();
  assert.equal((await r.fetch(new Request('https://desk/h1s:'))).status, 404);
  assert.equal((await r.fetch(new Request('https://desk/live'))).status, 426);
  assert.equal(await r.frame('pro', 'x'), 0);
});
await t('PR #131: hibernation: Cloudflare holds the sockets, the object forgets everything between frames and still works', async () => {
  const { LiveHub, hibernationSockets, STALE_MS, CHECK_MS } = await import('../src/live-hub.js');
  // A fake of Cloudflare's hibernation API: the runtime's list of sockets survives the object's memory.
  const held = [];
  const ctx = {
    acceptWebSocket(ws, tags) { ws.tags = tags; held.push(ws); },
    getWebSockets(tag) { return held.filter((w) => !w.gone && (tag == null || w.tags.includes(tag))); },
  };
  const sock = () => ({ got: [], att: null, send(m) { this.got.push(m); }, close(c) { this.closed = c; this.gone = true; }, serializeAttachment(v) { this.att = structuredClone(v); }, deserializeAttachment() { return this.att; } });
  let t0 = 5000;
  const a = sock();
  new LiveHub({ now: () => t0, sockets: hibernationSockets(ctx) }).add('pro', a);
  assert.deepEqual(a.att, { book: 'pro', at: 5000 });
  // The object slept: a new hub (empty memory) still reaches the page.
  const woke = new LiveHub({ now: () => t0, sockets: hibernationSockets(ctx) });
  assert.equal(woke.frame('pro', 'x'), 1);
  assert.deepEqual(a.got, ['x']);
  // Slept again, no frame since: the socket's connect time counts, so a quiet engine still closes it.
  const again = new LiveHub({ now: () => t0 + STALE_MS + 1, sockets: hibernationSockets(ctx) });
  assert.equal(again.check(), 0);
  assert.equal(a.closed, 1012);
  // The Recorder: a page connects, the alarm comes within CHECK_MS, no interval timer anywhere.
  const st = fakeStorage();
  const r = new Recorder({ storage: st, acceptWebSocket: ctx.acceptWebSocket, getWebSockets: ctx.getWebSockets }, {});
  const before = Date.now();
  const hadPair = globalThis.WebSocketPair;
  globalThis.WebSocketPair = function () { this[0] = sock(); this[1] = sock(); };
  // Node refuses a 101 Response; Cloudflare does not. What matters is what happened before it.
  await r.fetch(new Request('https://desk/live?book=rpi', { headers: { upgrade: 'websocket' } })).catch((e) => assert.match(String(e), /status/));
  globalThis.WebSocketPair = hadPair;
  assert.equal(ctx.getWebSockets('rpi').length, 1, 'the page socket is held by Cloudflare');
  const at = await st.getAlarm();
  assert.ok(at >= before + CHECK_MS - 5 && at <= Date.now() + CHECK_MS, 'check alarm set');
  // The alarm: clean-up time kept, next check soon while pages watch, back to 10 min when none.
  held.length = 0;
  const b = sock(); r.hub().add('pro', b);
  await r.alarm();
  const cleanAt = await st.get('meta:cleanAt');
  assert.ok(cleanAt > Date.now() + 60_000, 'clean-up done, next one in 10 min');
  assert.ok((await st.getAlarm()) <= Date.now() + CHECK_MS, 'a page watches: next check in 5 s');
  b.gone = true;
  await r.alarm();
  assert.equal(await st.getAlarm(), cleanAt, 'nobody watches: only the clean-up');
  assert.equal(await st.get('meta:cleanAt'), cleanAt, 'the clean-up did not run again early');
});
await t('desk Worker /health says which code runs; nothing else is served', async () => {
  const h = await (await desk.fetch(new Request('https://desk/health'))).json();
  assert.equal(h.worker, 'dts-desk');
  assert.match(h.version, /^PR #\d+$/);
  assert.equal((await desk.fetch(new Request('https://desk/h1s'))).status, 404);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
