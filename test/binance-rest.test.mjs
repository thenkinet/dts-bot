// PR #70: Binance REST through the dts-probe relay: open interest for Telegram /oi. Read-only.
import assert from 'node:assert/strict';
import { relayRest, openInterest, describeOi, REST_RELAY_URL } from '../src/binance-rest.js';

const NOW = 1_800_000_000_000;
const calls = [];
const relay = async (url, init) => {
  calls.push({ url, method: init?.method || 'GET' });
  const u = new URL(url);
  const h = { 'x-relay-ms': '6', 'x-relay-slot': 'relay-1', 'x-mbx-used-weight-1m': '15' };
  if (u.pathname.endsWith('/fapi/v1/openInterest')) return Response.json({ symbol: 'BTCUSDT', openInterest: '80000', time: NOW - 2000 }, { headers: h });
  if (u.pathname.endsWith('/fapi/v1/premiumIndex')) return Response.json({ markPrice: '100000.0', lastFundingRate: '0.00010000' }, { headers: h });
  if (u.pathname.endsWith('/futures/data/openInterestHist')) {
    // 13 rows, 5 min apart, newest 3 min ago; OI rose from 78000 to 79200.
    return Response.json(Array.from({ length: 13 }, (_, i) => ({ timestamp: NOW - 3 * 60_000 - (12 - i) * 300_000, sumOpenInterest: String(78000 + i * 100) })).reverse(), { headers: h });
  }
  return Response.json({ error: 'path not allowed' }, { status: 403 });
};

const r = await openInterest(relay, 'BTCUSDT');
assert.ok(calls.every((c) => c.method === 'GET' && c.url.startsWith(REST_RELAY_URL)));
assert.deepEqual(calls.map((c) => new URL(c.url).pathname + new URL(c.url).search).sort(), [
  '/rest/fapi/v1/openInterest?symbol=BTCUSDT', '/rest/fapi/v1/premiumIndex?symbol=BTCUSDT',
  '/rest/futures/data/openInterestHist?symbol=BTCUSDT&period=5m&limit=13'].sort());
const text = describeOi(r, NOW);
console.log(text);
assert.match(text, /Now: 80,000 BTC = \$8000\.0 M at mark 100000\.0 \(2 s old\)/);
assert.match(text, /Funding \(next\): 0\.0100% per 8 h/);
assert.match(text, /Change vs 3 min ago: \+1\.01%   vs 63 min ago: \+2\.56%/);
assert.match(text, /Via relay-1: Binance answered in 6 ms/);
assert.match(text, /Weight used 15\/2400/);

// Refused or broken: says so, never throws.
const bad = await relayRest(async () => Response.json({ error: 'path not allowed' }, { status: 403 }), '/fapi/v1/order');
assert.equal(bad.status, 403);
const down = describeOi({ symbol: 'BTCUSDT', now: { status: 503, body: 'no relay slot answered' }, mark: { status: 503 }, hist: { status: 503 } }, NOW);
assert.match(down, /Now: FAILED HTTP 503 no relay slot answered/);
const noHist = describeOi({ ...r, hist: { status: 429, json: { error: 'more than 10 calls a second' } } }, NOW);
assert.match(noHist, /History: FAILED HTTP 429 more than 10 calls a second/);
console.log('binance-rest tests passed');
