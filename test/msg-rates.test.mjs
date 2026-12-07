// PR #172: messages a second per feed, and the $ a month they cost (20 messages = 1 request, $0.15 per million).
import assert from 'node:assert/strict';
import { MsgRates, usdPerMonth, describeRates, SAMPLE_MS } from '../src/msg-rates.js';

// 100 messages a second, all month, into one Durable Object = 12.96M requests = ~$1.94.
assert.equal(Math.round(usdPerMonth(100) * 100) / 100, 1.94);

const r = new MsgRates();
assert.equal(r.rates(), null);
assert.match(describeRates(null)[0], /counting/);
assert.equal(r.maybeSample(0, { a: 0, perp: 0 }), true);
assert.equal(r.maybeSample(1000, { a: 5, perp: 5 }), false, 'once a minute only');
r.maybeSample(SAMPLE_MS, { a: 600, perp: 60_000 });          // a: 10/s, perp: 1000/s
let x = r.rates();
assert.equal(x.minutes, 1);
assert.equal(x.feeds.a.perS, 10);
assert.equal(x.feeds.perp.perS, 1000);
assert.equal(x.totalPerS, 1010);
const lines = describeRates(x);
assert.match(lines[0], /1010\/s/);
assert.match(lines[1], /^  perp: 1000\/s .*x2 if the relay box/, 'biggest first, relay note');
// A socket replaced (counter restarts): counted from 0, never negative.
r.maybeSample(2 * SAMPLE_MS, { a: 1200, perp: 30 });
x = r.rates();
assert.ok(x.feeds.perp.perS >= 0);
// Keeps an hour only.
for (let i = 3; i < 100; i++) r.maybeSample(i * SAMPLE_MS, { a: i * 600, perp: 0 });
assert.ok(r.samples.length <= 61);
assert.equal(r.rates().feeds.a.perS, 10);
console.log('msg-rates tests passed');
