// desk-link.test.mjs: the engine's background hand-off to the desk Recorder (src/desk-link.js, PR #123).
import assert from 'node:assert/strict';
import { DeskLink, describeDesk, DESK_QUEUE_MAX } from '../src/desk-link.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const minute = (i) => ({ [`h1s:${String(1_796_000_000_000 + i * 60_000).padStart(15, '0')}`]: { i } });

await t('send never waits: it queues, then the background flush delivers in order', async () => {
  const got = []; let release;
  const gate = new Promise((r) => { release = r; });
  const d = new DeskLink({ call: async (e) => { await gate; got.push(Object.values(e)[0].i); } });
  d.send(minute(1)); d.send(minute(2));
  assert.equal(got.length, 0, 'nothing delivered yet: send returned at once');
  release(); await d.flushing;
  assert.deepEqual(got, [1, 2]);
  assert.equal(d.status().sent, 2);
});
await t('a failed minute stays queued and goes with the next one; nothing lost', async () => {
  const got = []; let down = true;
  const d = new DeskLink({ call: async (e) => { if (down) throw new Error('desk deploying'); got.push(Object.values(e)[0].i); } });
  d.send(minute(1)); await d.flushing;
  assert.equal(d.status().pending, 1);
  assert.match(describeDesk(d.status()), /last error .*desk deploying/);
  down = false;
  d.send(minute(2)); await d.flushing;
  assert.deepEqual(got, [1, 2]);
  assert.equal(d.status().pending, 0);
  assert.doesNotMatch(describeDesk(d.status()), /error/);
});
await t('desk down longer than 1 h: the oldest minutes are dropped and counted', async () => {
  const d = new DeskLink({ call: async () => { throw new Error('down'); } });
  for (let i = 0; i < DESK_QUEUE_MAX + 5; i++) { d.send(minute(i)); await d.flushing; }
  assert.equal(d.status().pending, DESK_QUEUE_MAX);
  assert.equal(d.status().dropped, 5);
  assert.match(describeDesk(d.status()), /5 dropped/);
});
await t('empty minutes are not sent; off = one plain line', async () => {
  let n = 0;
  const d = new DeskLink({ call: async () => { n++; } });
  d.send({}); d.send(null);
  assert.equal(n, 0);
  assert.match(describeDesk(null), /Desk copy: off/);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
