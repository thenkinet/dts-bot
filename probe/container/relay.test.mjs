// Local test of the relay: a fake Binance on port 9101, the container script on 8080, one client.
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import assert from 'node:assert/strict';
import http from 'node:http';
const fake = new WebSocketServer({ port: 9101 });
const paths = [];
const wave = {}, lastConn = {};
let frozen = 0; const conns = {}, froze = {};   // PR #206: this many connections of the next wave stay silent
let refuse = false;   // PR #203: a Binance that accepts and closes at once
fake.on('connection', (ws, req) => {
  paths.push(req.url);
  if (refuse) { ws.close(); return; }
  const e = req.url.includes('bookTicker') ? 'bookTicker' : 'aggTrade';
  // PR #206: the relay opens 3 copies of each stream; copies opened together get the SAME update numbers (as on
  // Binance's servers), and a later wave of connections continues with higher numbers (Binance's never go back).
  const t = Date.now();
  if (t - (lastConn[e] ?? 0) > 200) wave[e] = (wave[e] ?? -1) + 1;
  lastConn[e] = t;
  const base = wave[e] * 1000;
  if (frozen > 0 && (conns[e] = (conns[e] ?? 0) + 1) && t - (lastConn[e] ?? 0) <= 200 && froze[e] !== wave[e]) { froze[e] = wave[e]; return; }
  // A burst like Binance's: 50 best bid/ask updates at once, or 5 trades.
  setTimeout(() => { for (let n = 0; n < (e === 'bookTicker' ? 50 : 5); n++) ws.send(JSON.stringify(e === 'bookTicker' ? { e, u: base + n, s: 'BTCUSDT', E: Date.now(), b: '1', a: '2' } : { e, a: base + n, s: 'BTCUSDT', E: Date.now(), p: '1.5', q: '1' })); }, 50);
});
// PR #70: a fake Binance REST on port 9102 that records what reaches it.
const restSeen = [];
const fakeRest = http.createServer((req, res) => { restSeen.push({ url: req.url, key: req.headers['x-mbx-apikey'] || null }); res.writeHead(200, { 'content-type': 'application/json', 'x-mbx-used-weight-1m': '7' }); res.end(JSON.stringify({ symbol: 'BTCUSDT', openInterest: '81234.5', time: 1 })); }).listen(9102);
const child = spawn(process.execPath, ['probe.mjs'], { cwd: new URL('.', import.meta.url).pathname, env: { ...process.env, BINANCE_FSTREAM: 'ws://127.0.0.1:9101', BINANCE_REST: 'http://127.0.0.1:9102', REST_PER_S: '3', RELAY_HEALTH_MS: '200', RELAY_VCPU: '1', RELAY_UP_GIVE_UP_MS: '800', RELAY_UP_RETRY_MS: '100', RELAY_COPIES: '3' }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 400));
const got = [];
const c = new WebSocket('ws://127.0.0.1:8080/perp?slot=relay-3&symbol=btcusdt');
c.onmessage = (ev) => got.push(JSON.parse(ev.data));
await new Promise((r) => setTimeout(r, 500));
// PR #206: 3 raced connections per stream.
assert.deepEqual(paths.sort(), ['/market/ws/btcusdt@aggTrade', '/market/ws/btcusdt@aggTrade', '/market/ws/btcusdt@aggTrade', '/public/ws/btcusdt@bookTicker', '/public/ws/btcusdt@bookTicker', '/public/ws/btcusdt@bookTicker']);
// PR #54: all 5 trades arrive; of the 50 best bid/ask only a few, and the last one is the newest.
const best = got.filter((m) => m.e === 'bookTicker'), trades = got.filter((m) => m.e === 'aggTrade');
// PR #58: a hello first, naming the slot and the place.
assert.equal(got[0].e, 'relayHello'); assert.equal(got[0].slot, 'relay-3'); assert.equal(typeof got[0].where, 'string');
assert.equal(trades.length, 5);
// PR #161: a health note to the engine every RELAY_HEALTH_MS (30 s in real life), with the container's CPU share.
const health = got.filter((m) => m.e === 'relayHealth');
assert.ok(health.length >= 1, 'a relay health note arrives');
assert.equal(health[0].slot, 'relay-3'); assert.equal(health[0].vcpu, 1); assert.ok('cpuPct' in health[0] && 'loopLagMs' in health[0]);
// PR #176: the relay's city and its round trip to Binance ride in the same note (city may be null until known).
assert.ok('where' in health[0] && 'binanceRttMs' in health[0]);
assert.ok(best.length >= 1 && best.length <= 3, `best bid/ask merged, got ${best.length}`);
assert.equal(best.at(-1).u, 49, 'the newest best bid/ask is delivered');
const stats = await (await fetch('http://127.0.0.1:8080/where')).json().catch(() => null);
assert.equal(stats?.relay?.messages, 165, 'every copy is read');
assert.equal(stats.relay.unique, 55, 'but each update goes on once');
assert.equal(stats.relay.dupes, 110, 'the 2 later copies are dropped');
assert.ok(stats.relay.merged >= 47);
// PR #181: the small box's idle check asks how many relay sockets are open.
assert.equal((await (await fetch('http://127.0.0.1:8080/clients')).json()).clients, 1);
// PR #136: pack=1: a trade takes the waiting best bid/ask along as [best, trade]; nothing is lost, the newest
// best bid/ask still arrives, every trade arrives once, in Binance's order.
const gotP = [];
const cp = new WebSocket('ws://127.0.0.1:8080/perp?slot=relay-3&symbol=btcusdt&pack=1');
cp.onmessage = (ev) => gotP.push(JSON.parse(ev.data));
await new Promise((r) => setTimeout(r, 500));
const flat = gotP.flatMap((m) => (Array.isArray(m) ? m : [m]));
assert.equal(flat.filter((m) => m.e === 'aggTrade').length, 5);
assert.equal(flat.filter((m) => m.e === 'bookTicker').at(-1).u % 1000, 49, 'the newest best bid/ask is delivered');
for (const m of gotP) if (Array.isArray(m)) { assert.equal(m.length, 2); assert.equal(m[0].e, 'bookTicker'); assert.equal(m[1].e, 'aggTrade'); }
assert.ok(gotP.length <= flat.length);
cp.close();
await new Promise((r) => setTimeout(r, 100));
// PR #206: one copy freezes (sends nothing), the other two still deliver every update once, at once.
{
  const fz = []; frozen = 1;
  const cf = new WebSocket('ws://127.0.0.1:8080/perp?slot=relay-3&symbol=btcusdt');
  cf.onmessage = (ev) => fz.push(JSON.parse(ev.data));
  await new Promise((r) => setTimeout(r, 500));
  frozen = 0;
  assert.equal(fz.filter((m) => m.e === 'aggTrade').length, 5, 'all trades arrive although one connection is frozen');
  assert.equal(fz.filter((m) => m.e === 'bookTicker').at(-1).u % 1000, 49);
  cf.close();
  await new Promise((r) => setTimeout(r, 100));
}
// PR #210: a signals-room tap opens no Binance connection, is not counted as a client, and receives the engine
// connection's data in bundles: every trade once, only the newest best bid/ask of each bundle.
{
  const tp = []; const pathsBefore = paths.length;
  const tap = new WebSocket('ws://127.0.0.1:8080/perp?slot=small-0&symbol=btcusdt&tap=1&batch=100');
  tap.onmessage = (ev) => tp.push(JSON.parse(ev.data));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(paths.length, pathsBefore, 'a tap opens no Binance connection');
  assert.equal(tp[0].e, 'relayHello'); assert.equal(tp[0].tap, true);
  assert.equal((await (await fetch('http://127.0.0.1:8080/clients')).json()).clients, 1, 'a tap is not a client (never keeps the box awake)');
  // A second engine-style client brings a fresh burst through the race; the tap gets a copy.
  const c2 = new WebSocket('ws://127.0.0.1:8080/perp?slot=relay-3&symbol=btcusdt');
  await new Promise((r) => setTimeout(r, 500));
  const bundles = tp.filter(Array.isArray);
  assert.ok(bundles.length >= 1, 'bundles arrive');
  const flatT = bundles.flat();
  assert.equal(flatT.filter((m) => m.e === 'aggTrade').length, 5, 'every trade once (late race copies dropped)');
  for (const bnd of bundles) assert.ok(bnd.filter((m) => m.e === 'bookTicker').length <= 1, 'at most one best bid/ask per bundle');
  assert.equal(flatT.filter((m) => m.e === 'bookTicker').at(-1).u % 1000, 49, 'the newest best bid/ask arrives');
  const w = await (await fetch('http://127.0.0.1:8080/where')).json();
  assert.equal(w.relay.taps, 1); assert.ok(w.relay.tapSent >= 1);
  // Gemini review: at most 4 taps at once; a fifth is closed at once (code 1013).
  const extra = [1, 2, 3].map(() => new WebSocket('ws://127.0.0.1:8080/perp?slot=small-0&symbol=btcusdt&tap=1'));
  await new Promise((r) => setTimeout(r, 200));
  let fifth = null; const t5 = new WebSocket('ws://127.0.0.1:8080/perp?slot=small-0&symbol=btcusdt&tap=1');
  t5.onclose = (ev) => { fifth = ev.code; };
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fifth, 1013, 'a fifth tap is refused');
  assert.equal((await (await fetch('http://127.0.0.1:8080/where')).json()).relay.taps, 4);
  for (const x of extra) x.close();
  c2.close(); tap.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await (await fetch('http://127.0.0.1:8080/where')).json()).relay.taps, 0);
}
// PR #203: Binance closes one connection: the relay reopens it and the engine's feed stays open (no reconnect).
let closed = null; c.onclose = (ev) => { closed = ev.code; };
const before = paths.length, gotBefore = got.length;
for (const ws of fake.clients) ws.close();
await new Promise((r) => setTimeout(r, 700));
assert.equal(closed, null, 'the engine feed stays open while the relay reopens Binance');
assert.equal(paths.length - before, 6, 'all 6 Binance connections reopened');
assert.ok(got.slice(gotBefore).some((m) => m.e === 'aggTrade'), 'data flows again on the same engine socket');
const st2 = await (await fetch('http://127.0.0.1:8080/where')).json();
assert.equal(st2.relay.upLost, 6); assert.equal(st2.relay.upReopened, 6);
// ...but if Binance keeps refusing for RELAY_UP_GIVE_UP_MS (0.8 s here), the engine's feed is closed as before.
refuse = true;
for (const ws of fake.clients) ws.close();
await new Promise((r) => setTimeout(r, 2500));
assert.equal(closed, 1011, 'gives up after the limit and closes the engine feed');
refuse = false;
const bad = new WebSocket('ws://127.0.0.1:8080/other');
let badClosed = false; bad.onerror = () => { badClosed = true; }; bad.onclose = () => { badClosed = true; };
await new Promise((r) => setTimeout(r, 300));
assert.ok(badClosed, 'only /perp upgrades');
// PR #70: REST pass-through: allowed path and query reach Binance, no caller header does; others refused.
let r = await fetch('http://127.0.0.1:8080/rest/fapi/v1/openInterest?symbol=BTCUSDT', { headers: { 'x-mbx-apikey': 'should-not-pass' } });
assert.equal(r.status, 200);
assert.equal((await r.json()).openInterest, '81234.5');
assert.equal(r.headers.get('x-mbx-used-weight-1m'), '7');
assert.ok(Number(r.headers.get('x-relay-ms')) >= 0);
assert.deepEqual(restSeen, [{ url: '/fapi/v1/openInterest?symbol=BTCUSDT', key: null }]);
assert.equal((await fetch('http://127.0.0.1:8080/rest/fapi/v1/order?symbol=BTCUSDT')).status, 403, 'orders are not on the list');
assert.equal((await fetch('http://127.0.0.1:8080/rest/fapi/v2/account')).status, 403);
assert.equal((await fetch('http://127.0.0.1:8080/rest/fapi/v1/openInterest', { method: 'POST' })).status, 405);
assert.equal(restSeen.length, 1, 'refused calls never reach Binance');
await new Promise((res) => setTimeout(res, 1000 - (Date.now() % 1000) + 20));   // a fresh second
const burst = await Promise.all([1, 2, 3, 4].map(() => fetch('http://127.0.0.1:8080/rest/fapi/v1/time').then((x) => x.status)));
assert.deepEqual(burst.sort(), [200, 200, 200, 429], 'at most REST_PER_S a second');
const st = await (await fetch('http://127.0.0.1:8080/where')).json();
assert.equal(st.rest.calls, 4); assert.equal(st.rest.refused, 3); assert.equal(st.rest.limited, 1); assert.equal(st.rest.lastWeight, '7');
// PR #209: a client that breaks the WebSocket protocol (here: an unmasked frame, which 'ws' rejects with an
// 'error' event) must not crash the container. Before the fix this threw and killed the process.
{
  const net = await import('node:net');
  const sock = net.connect(8080, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  sock.write('GET /perp?slot=relay-3&symbol=btcusdt HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  await new Promise((r) => setTimeout(r, 200));
  sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));   // a text frame "hi" WITHOUT the mask a client must set
  await new Promise((r) => setTimeout(r, 300));
  sock.destroy();
  assert.equal(child.exitCode, null, 'the relay is still running after a bad client');
  const w = await (await fetch('http://127.0.0.1:8080/where')).json();
  assert.ok(w.relay.clientErrors >= 1, `the bad client was counted (${w.relay.clientErrors})`);
}
// PR #158: Cloudflare's stop is a SIGTERM; the relay must really exit on it (it used to ignore it as PID 1).
const exited = new Promise((res) => child.once('exit', (code, sig) => res({ code, sig })));
child.kill('SIGTERM');
const ex = await Promise.race([exited, new Promise((res) => setTimeout(() => res(null), 3000))]);
assert.ok(ex && ex.code === 0, `relay exits cleanly on SIGTERM (got ${JSON.stringify(ex)})`);
fake.close(); fakeRest.close();
console.log('relay test passed');
