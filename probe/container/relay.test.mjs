// Local test of the relay: a fake Binance on port 9101, the container script on 8080, one client.
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
const fake = new WebSocketServer({ port: 9101 });
const paths = [];
fake.on('connection', (ws, req) => {
  paths.push(req.url);
  const e = req.url.includes('bookTicker') ? 'bookTicker' : 'aggTrade';
  // A burst like Binance's: 50 best bid/ask updates at once, or 5 trades.
  setTimeout(() => { for (let u = 0; u < (e === 'bookTicker' ? 50 : 5); u++) ws.send(JSON.stringify({ e, u, s: 'BTCUSDT', E: Date.now(), b: '1', a: '2', p: '1.5' })); }, 50);
});
const child = spawn(process.execPath, ['probe.mjs'], { cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, BINANCE_FSTREAM: 'ws://127.0.0.1:9101' }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 400));
const got = [];
const c = new WebSocket('ws://127.0.0.1:8080/perp?slot=relay-3&symbol=btcusdt');
c.onmessage = (ev) => got.push(JSON.parse(ev.data));
await new Promise((r) => setTimeout(r, 500));
assert.deepEqual(paths.sort(), ['/market/ws/btcusdt@aggTrade', '/public/ws/btcusdt@bookTicker']);
// PR #54: all 5 trades arrive; of the 50 best bid/ask only a few, and the last one is the newest.
const best = got.filter((m) => m.e === 'bookTicker'), trades = got.filter((m) => m.e === 'aggTrade');
// PR #58: a hello first, naming the slot and the place.
assert.equal(got[0].e, 'relayHello'); assert.equal(got[0].slot, 'relay-3'); assert.equal(typeof got[0].where, 'string');
assert.equal(trades.length, 5);
assert.ok(best.length >= 1 && best.length <= 3, `best bid/ask merged, got ${best.length}`);
assert.equal(best.at(-1).u, 49, 'the newest best bid/ask is delivered');
const stats = await (await fetch('http://127.0.0.1:8080/where')).json().catch(() => null);
assert.equal(stats?.relay?.messages, 55);
assert.ok(stats.relay.merged >= 47);
// Binance closes: the client is closed too, so the engine reconnects.
let closed = null; c.onclose = (ev) => { closed = ev.code; };
for (const ws of fake.clients) ws.close();
await new Promise((r) => setTimeout(r, 300));
assert.equal(closed, 1011);
const bad = new WebSocket('ws://127.0.0.1:8080/other');
let badClosed = false; bad.onerror = () => { badClosed = true; }; bad.onclose = () => { badClosed = true; };
await new Promise((r) => setTimeout(r, 300));
assert.ok(badClosed, 'only /perp upgrades');
child.kill(); fake.close();
console.log('relay test passed');
