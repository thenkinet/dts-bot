// PR #203: the race test against a fake Binance. Connection n (in the order they arrive) sends each update n*4 ms
// later than the first one; the third connection skips update 7 on best bid/ask.
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { createRace, describeRace, hist, addTo, pct } from './race.mjs';

// The histogram percentiles.
const h = hist(); for (let i = 1; i <= 100; i++) addTo(h, i * 0.5);
assert.equal(pct(h, 0.5), 25.1); assert.equal(pct(h, 0.99), 49.6); assert.equal(h.max, 50);
addTo(h, 900); assert.equal(pct(h, 1), 900);

const fake = new WebSocketServer({ port: 9111 });
const order = { bookTicker: 0, aggTrade: 0 };
fake.on('connection', (ws, req) => {
  const kind = req.url.includes('bookTicker') ? 'bookTicker' : 'aggTrade';
  const n = order[kind]++;
  setTimeout(() => {
    for (let id = 1; id <= 20; id++) {
      if (kind === 'bookTicker' && n === 2 && id === 7) continue;
      ws.send(JSON.stringify(kind === 'bookTicker' ? { e: 'bookTicker', u: id, b: '1', a: '2' } : { e: 'aggTrade', a: id, p: '1', q: '1' }));
    }
  }, 100 + n * 4);
});
let cpu = 10;
const race = createRace({ fstream: 'ws://127.0.0.1:9111', minutes: 1, cpuPct: () => cpu, busy: () => cpu, vcpu: 1, where: () => 'colo=TEST' });
await new Promise((r) => setTimeout(r, 400));
assert.ok(race.running);
race.stop('test over');
assert.equal(race.running, false);
const r = race.result();
assert.equal(r.status, 'done'); assert.equal(r.stopped, 'test over'); assert.equal(r.sockets, 4);
const bt = r.kinds.bookTicker, at = r.kinds.aggTrade;
assert.equal(bt.updates, 20); assert.equal(bt.matched, 20); assert.equal(at.matched, 20);
assert.deepEqual(bt.perSocket.map((p) => p.missing), [0, 0, 1, 0], 'the skipped update counts as missing on that connection only');
assert.equal(bt.perSocket[0].firstPct, 100, 'the earliest connection wins every update');
assert.equal(bt.perSocket[0].ip, '127.0.0.1');
assert.ok(bt.perSocket[3].behindMs.p50 >= 8, `the last connection is ~12 ms behind, got ${bt.perSocket[3].behindMs.p50}`);
assert.ok(bt.oneSocketBehindMs.p50 > 0 && bt.bestOf2BehindMs.p50 <= bt.oneSocketBehindMs.p90);
assert.equal(bt.bestOf2BehindMs.p50, 0.1, 'best of 2 includes the earliest connection here');
assert.match(describeRace(r), /One connection alone is behind the fastest of 4/);

// It stops itself when the relay gets busy (checked every 10 s; here driven by the guard's own timer).
cpu = 95;
const r2 = createRace({ fstream: 'ws://127.0.0.1:9111', minutes: 1, cpuPct: () => cpu, busy: () => cpu });
await new Promise((res) => setTimeout(res, 10_300));
assert.equal(r2.running, false);
assert.match(r2.result().stopped, /relay busy 95%/);
fake.close();
console.log('race test passed');
process.exit(0);
