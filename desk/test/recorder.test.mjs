// recorder.test.mjs: the desk Recorder (desk/src/recorder.js) on a fake Durable Object storage.
import assert from 'node:assert/strict';
const { Recorder, prefixOf, keyAt, DEFAULT_KEEP_MS } = await import('../src/recorder.js');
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
  assert.equal(st.m.size, 300 + 3);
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
await t('desk Worker /health says which code runs; nothing else is served', async () => {
  const h = await (await desk.fetch(new Request('https://desk/health'))).json();
  assert.equal(h.worker, 'dts-desk');
  assert.match(h.version, /^PR #\d+$/);
  assert.equal((await desk.fetch(new Request('https://desk/h1s'))).status, 404);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
