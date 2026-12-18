// PR #219: the stability container's own counters and its /status answer (no network: no feeds).
import assert from 'node:assert/strict';
import { FeedStats, FEEDS, main, Rtt, measureRtt } from './stability.mjs';

const f = new FeedStats('x', 0);
assert.equal(f.quietFor(10), null);
f.open(100); assert.equal(f.quietFor(600), 500, 'silent since the open');
f.message(1000); f.message(1500); f.message(3000); f.message(9000);
assert.equal(f.messages, 4); assert.equal(f.longestQuietMs, 6000); assert.equal(f.quiet1s, 2); assert.equal(f.quiet5s, 1);
f.open(9500); assert.equal(f.reconnects, 1); assert.equal(f.lastMsgAt, null);
assert.deepEqual(Object.keys(FEEDS), ['paradex', 'binancePerp', 'hyperliquid']);
assert.match(FEEDS.paradex.url, /sbeSchemaId=1/);
assert.ok(Object.values(FEEDS).every((c) => c.url.startsWith('wss://')));

// PR #223: Paradex round trip, best of 3; a failed set counts as an error.
const rt = new Rtt(); let clock = 0, n = 0;
await measureRtt(rt, { fetchFn: async () => { clock += [9, 4, 6][n++ % 3]; return { ok: true, arrayBuffer: async () => {} }; }, now: () => clock });
assert.equal(rt.last, 4);
await measureRtt(rt, { fetchFn: async () => { throw new Error('down'); } });
assert.equal(rt.errors, 1);
for (const ms of [7, 8, 6]) rt.add(ms);
assert.deepEqual(rt.view(), { lastMs: 6, bestEverMs: 4, medianHourMs: 7, samples: 4, errors: 1 });   // [4,6,7,8]: upper middle

const { server, bootId } = main({ port: 18089, feeds: {}, rttMs: 0 });
await new Promise((r) => setTimeout(r, 250));
const j = await (await fetch('http://127.0.0.1:18089/status')).json();
assert.equal(j.bootId, bootId); assert.ok(j.upMs >= 0); assert.deepEqual(j.feeds, {}); assert.equal(j.paradexRtt.samples, 0);
server.close();
console.log('stability container tests passed');
process.exit(0);
