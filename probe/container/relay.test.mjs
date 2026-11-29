// Local test of the relay: a fake Binance on port 9101, the container script on 8080, one client.
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
const fake = new WebSocketServer({ port: 9101 });
const paths = [];
fake.on('connection', (ws, req) => {
  paths.push(req.url);
  const e = req.url.includes('bookTicker') ? 'bookTicker' : 'aggTrade';
  setTimeout(() => ws.send(JSON.stringify({ e, s: 'BTCUSDT', E: Date.now(), b: '1', a: '2', p: '1.5' })), 50);
});
const child = spawn(process.execPath, ['probe.mjs'], { cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, BINANCE_FSTREAM: 'ws://127.0.0.1:9101' }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 400));
const got = [];
const c = new WebSocket('ws://127.0.0.1:8080/perp?symbol=btcusdt');
c.onmessage = (ev) => got.push(JSON.parse(ev.data).e);
await new Promise((r) => setTimeout(r, 500));
assert.deepEqual(paths.sort(), ['/market/ws/btcusdt@aggTrade', '/public/ws/btcusdt@bookTicker']);
assert.deepEqual(got.sort(), ['aggTrade', 'bookTicker']);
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
