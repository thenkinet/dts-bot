// PR #219: the stability container's own counters and its /status answer (no network: no feeds).
import assert from 'node:assert/strict';
import { FeedStats, FEEDS, main } from './stability.mjs';

const f = new FeedStats('x', 0);
assert.equal(f.quietFor(10), null);
f.open(100); assert.equal(f.quietFor(600), 500, 'silent since the open');
f.message(1000); f.message(1500); f.message(3000); f.message(9000);
assert.equal(f.messages, 4); assert.equal(f.longestQuietMs, 6000); assert.equal(f.quiet1s, 2); assert.equal(f.quiet5s, 1);
f.open(9500); assert.equal(f.reconnects, 1); assert.equal(f.lastMsgAt, null);
assert.deepEqual(Object.keys(FEEDS), ['paradex', 'binancePerp', 'hyperliquid']);
assert.match(FEEDS.paradex.url, /sbeSchemaId=1/);
assert.ok(Object.values(FEEDS).every((c) => c.url.startsWith('wss://')));

const { server, bootId } = main({ port: 18089, feeds: {} });
await new Promise((r) => setTimeout(r, 250));
const j = await (await fetch('http://127.0.0.1:18089/status')).json();
assert.equal(j.bootId, bootId); assert.ok(j.upMs >= 0); assert.deepEqual(j.feeds, {});
server.close();
console.log('stability container tests passed');
process.exit(0);
