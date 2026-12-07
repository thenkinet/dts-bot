// Binance live-feed check: a fake WebSocket stands in for Binance. No network.
import assert from 'node:assert/strict';
import { listen, describeBinance, STREAMS } from '../src/binance-stream.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.message}`); } };

// A fake socket that sends `msgs` messages, each stamped `age` ms in the past.
function fakeSocket(msgs, age) {
  const h = {};
  return {
    accepted: false, closedWith: null,
    accept() { this.accepted = true; setTimeout(() => { for (let i = 0; i < msgs; i++) h.message?.({ data: JSON.stringify({ e: 'aggTrade', E: Date.now() - age, p: '1' }) }); }, 5); },
    addEventListener(type, fn) { h[type] = fn; },
    close(code) { this.closedWith = code; },
  };
}

await t('Stream accepted: counts messages, measures their age, closes cleanly', async () => {
  const ws = fakeSocket(20, 40);
  let sent;
  const r = await listen(STREAMS[0], { ms: 60, fetchFn: async (url, init) => { sent = { url, init }; return { status: 101, webSocket: ws }; } });
  assert.equal(sent.init.headers.Upgrade, 'websocket');
  assert.ok(sent.url.startsWith('https://fstream.binance.com/'));
  assert.ok(ws.accepted); assert.equal(ws.closedWith, 1000);
  assert.equal(r.ok, true); assert.equal(r.messages, 20);
  assert.ok(r.delayMs >= 40 && r.delayMs < 200, `delay ${r.delayMs}`);
  assert.ok(r.perSec > 0);
});

await t('Refused: the HTTP status and Binance\'s message are kept', async () => {
  const r = await listen(STREAMS[0], { ms: 10, fetchFn: async () => ({ status: 451, text: async () => '{"code":0,"msg":"Service unavailable from a restricted location"}' }) });
  assert.equal(r.ok, false); assert.equal(r.status, 451);
  assert.match(r.error, /restricted location/);
});

await t('Connected but silent: not counted as working', async () => {
  const r = await listen(STREAMS[0], { ms: 20, fetchFn: async () => ({ status: 101, webSocket: fakeSocket(0, 0) }) });
  assert.equal(r.ok, false); assert.match(r.error, /no data/);
});

await t('Network error is reported, not thrown', async () => {
  const r = await listen(STREAMS[0], { ms: 10, fetchFn: async () => { throw new Error('connect failed'); } });
  assert.equal(r.ok, false); assert.match(r.error, /connect failed/);
});

const ok = (name) => ({ name, ok: true, perSec: 42.5, delayMs: 35, delayP90: 60 });
const no = (name) => ({ name, ok: false, status: 403, error: 'Forbidden' });

await t('Verdict YES when the engine receives a perp stream', () => {
  const s = describeBinance({ engine: { location: 'colo=ICN loc=KR', streams: [ok('perp trades'), no('spot trades')] }, here: { location: 'colo=AMS loc=NL', streams: [no('perp trades')] } });
  assert.match(s, /Engine colo=ICN loc=KR/);
  assert.match(s, /✅ perp trades: 42.5\/s, 35 ms old \(p90 60\)/);
  assert.match(s, /❌ spot trades: HTTP 403 Forbidden/);
  assert.match(s, /VERDICT: YES/);
});

await t('Verdict PARTLY with spot only, NO with nothing, and an unreachable engine is said plainly', () => {
  assert.match(describeBinance({ engine: { streams: [no('perp trades'), ok('spot trades')] }, here: { streams: [] } }), /VERDICT: PARTLY/);
  const s = describeBinance({ engine: { error: 'engine down' }, here: { streams: [no('perp trades')] } });
  assert.match(s, /Engine: not reached \(engine down\)/);
  assert.match(s, /VERDICT: NO/);
});

await t('Every stream is public BTCUSDT market data (no key, no private stream)', () => {
  for (const s of STREAMS) {
    assert.match(s.url, /^https:\/\/(fstream\.binance\.com|data-stream\.binance\.vision|stream\.binance\.com)\//);
    assert.match(s.url, /btcusdt@(aggTrade|bookTicker)$/);
  }
});

console.log(fails ? `\n${fails} FAILED` : '\nall binance-stream tests passed');
process.exit(fails ? 1 : 0);

