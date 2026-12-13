// signals room tests (PR #210). Run from the repository root: node --import ./test/stubs/register.mjs signals/test/room.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { FeedStats, describeRoom, messagesUsdMonth, FEEDS, AWAKE_USD_MONTH } from '../src/feed-stats.js';
import { classify, nextMinute, SignalsRoom, STATUS_PREFIX } from '../src/room.js';
import worker, { room, pickRoom, STATE_KEY as SLOT_KEY } from '../src/index.js';

// 1. Counting: events, trades, ages (arrival - exchange time), messages per minute from socket counters.
{
  const st = new FeedStats();
  st.close(0, { binancePerp: 100, binanceSpot: 50, hyperliquid: 10, paradex: 5 });   // first close sets the base
  for (let i = 0; i < 100; i++) st.event('binancePerp', 1000 + i, 1000 + i - (i < 90 ? 10 : 50), i % 4 === 0);
  st.event('paradex', 5000, null, true);
  st.event('nope', 1, 1);   // unknown feed: ignored
  const row = st.close(60_000, { binancePerp: 340, binanceSpot: 650, hyperliquid: 610, paradex: 65 });
  assert.equal(row.feeds.binancePerp.events, 100); assert.equal(row.feeds.binancePerp.trades, 25);
  assert.equal(row.feeds.binancePerp.ageP50, 10); assert.equal(row.feeds.binancePerp.ageP99, 50);
  assert.equal(row.feeds.binancePerp.messages, 240);
  assert.equal(row.feeds.paradex.ageP50, null, 'no exchange time = no age');
  assert.equal(row.messages, 240 + 600 + 600 + 60);
  const h = st.hour();
  assert.equal(h.minutes, 1); assert.equal(h.perS, 1500 / 60);
  assert.ok(Math.abs(h.usdTotal - (messagesUsdMonth(25) + AWAKE_USD_MONTH)) < 1e-9);
  // the next minute starts empty
  const row2 = st.close(120_000, { binancePerp: 340, binanceSpot: 650, hyperliquid: 610, paradex: 65 });
  assert.equal(row2.feeds.binancePerp.events, 0); assert.equal(row2.messages, 0);
}
// 2. Cost: 50 messages a second = 129.6 M a month = 6.48 M billed requests = ~$0.97.
assert.ok(Math.abs(messagesUsdMonth(50) - 0.972) < 0.001);
// 3. Which feed an event is.
assert.deepEqual(classify({ kind: 'perpTrade' }), ['binancePerp', true]);
assert.deepEqual(classify({ kind: 'bbo' }), ['binanceSpot', false]);
assert.deepEqual(classify({ kind: 'hlTrade' }), ['hyperliquid', true]);
assert.equal(classify({ kind: 'perpRelay' }), null);
// 4. Alarm timing: next minute boundary + 1 s.
assert.equal(nextMinute(Date.parse('2026-12-13T15:00:30Z')), Date.parse('2026-12-13T15:01:01Z'));
// 5. The plain-words status.
{
  const st = new FeedStats();
  st.close(0, {});
  st.event('hyperliquid', 2000, 1900, true);
  const row = st.close(60_000, { hyperliquid: 3 });
  const text = describeRoom({ row, hour: st.hour(), since: 0, version: 'PR #210', where: 'colo=NRT', relay: { cpuPct: 7, loopLagMs: 3 },
    sockets: { hyperliquid: { state: 'open', drops: 0 }, paradex: { state: 'retrying', drops: 2, lastError: 'HTTP 503' } } });
  assert.match(text, /listening only\. It sends nothing to the engine and cannot trade/);
  assert.match(text, /Hyperliquid: 1 updates \(1 trades\), \? messages, age p50 100 ms/);
  assert.match(text, /Paradex: 0 updates.*\[retrying, 2 drops, HTTP 503\]/);
  assert.match(text, /Relay box \(shared with the engine\): CPU 7%/);
  assert.match(text, /colo=NRT/);
}
// 6. The room: switched off = no feeds, no alarm; on = an alarm each minute and a status file in the archive.
{
  const alarms = []; let deleted = 0;
  const storage = { getAlarm: async () => (alarms.length ? alarms.at(-1) : null), setAlarm: async (t) => alarms.push(t), deleteAlarm: async () => { deleted++; } };
  const off = new SignalsRoom({ storage }, { ROOM: 'off' });
  assert.deepEqual(await off.kick(), { room: 'off' });
  assert.equal(off.socks, null); assert.equal(deleted, 1); assert.equal(alarms.length, 0);
  const puts = {};
  const on = new SignalsRoom({ storage }, { ROOM: 'on', ARCHIVE: { put: async (k, v) => { puts[k] = v; } } });
  on.socks = {};   // no real network in the test: pretend the feeds are open
  const k = await on.kick();
  assert.equal(k.room, 'on'); assert.equal(alarms.length, 1);
  await on.alarm();
  assert.match(puts[`${STATUS_PREFIX}latest.txt`], /Signals room/);
  assert.ok(JSON.parse(puts[`${STATUS_PREFIX}latest.json`]).version);
  assert.equal(alarms.length, 2, 'the next minute is planned');
}
// 7. The Worker: the cron wakes the room by name, near Tokyo.
{
  const calls = [];
  const env = { ROOM_DO: { getByName: (n, o) => { calls.push([n, o]); return { kick: async () => 'kicked', status: async () => ({ room: 'on' }) }; } } };
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  assert.equal(await waits[0], 'kicked');
  assert.deepEqual(calls[0], ['room', { locationHint: 'apac-ne' }]);
  assert.equal((await worker.fetch(new Request('https://x/'), env)).status, 404);
  assert.equal((await (await worker.fetch(new Request('https://x/health'), env)).json()).room.room, 'on');
  assert.equal(typeof room, 'function');
}
// 8. Safety: the signals Worker can never trade. No order, key or signing module is imported, no secret is declared.
{
  const dir = new URL('../src/', import.meta.url);
  const src = readdirSync(dir).map((f) => readFileSync(new URL(f, dir), 'utf8')).join('\n');
  for (const bad of ['paradex-client', 'paradex-sign', 'executor', 'live-oms', 'disaster', 'PARADEX_', 'private: true', 'getJwt:']) assert.ok(!src.includes(bad), `signals/src must not use ${bad}`);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.ok(!/secret|PARADEX|KEY/i.test(toml.replace(/^#.*$/gm, '')), 'no key or secret in the signals Worker');
  assert.match(toml, /workers_dev = false/);
  assert.deepEqual(FEEDS, ['binancePerp', 'binanceSpot', 'hyperliquid', 'paradex']);
}
// 9. Gemini review: the relay's "tap items dropped" count reaches the room (it was stripped before).
{
  const { binancePerpSocket } = await import('../../src/binance-ws.js');
  const seen = [];
  const sock = binancePerpSocket({ relayFetch: async () => ({}), slot: 'small-0', onEvent: (e) => seen.push(e), extra: '&tap=1&batch=250', silentMs: 90_000 });
  assert.match(sock.url, /&pack=1&tap=1&batch=250$/); assert.equal(sock.silentMs, 90_000);
  sock.onText(JSON.stringify({ e: 'relayHealth', slot: 'small-0', cpuPct: 5, tap: true, tapDropped: 12 }), 1);
  assert.equal(seen[0].kind, 'perpRelayHealth'); assert.equal(seen[0].tapDropped, 12);
  sock.onText(JSON.stringify({ e: 'relayHealth', slot: 'small-0', cpuPct: 5 }), 2);
  assert.ok(!('tapDropped' in seen[1]), "the engine's own health note is unchanged");
  const engine = binancePerpSocket({ relayFetch: async () => ({}), slot: 'small-0', onEvent: () => {} });
  assert.match(engine.url, /&pack=1$/); assert.equal(engine.silentMs, 10_000, "the engine's socket is unchanged");
  const st = new FeedStats(); st.relay = seen[0];
  assert.match(describeRoom({ row: st.close(0, {}), relay: st.relay }), /12 tap items dropped/);
}
// 10. PR #211: the room is placed in Tokyo once (first candidate that lands in NRT), the Osaka room is retired.
{
  const files = {}; const asked = []; const retired = [];
  const ARCHIVE = { get: async (k) => (files[k] ? { json: async () => JSON.parse(files[k]) } : null), put: async (k, v) => { files[k] = v; } };
  const where = { 'room~1': 'colo=KIX', 'room~2': 'colo=NRT', 'room~3': 'colo=NRT' };
  const ROOM_DO = { getByName: (n, o) => { assert.deepEqual(o, { locationHint: 'apac-ne' }); return {
    whereIs: async () => { asked.push(n); return { where: where[n] }; },
    retire: async () => { retired.push(n); return { retired: true }; },
    kick: async () => `kicked ${n}` }; } };
  const env = { ARCHIVE, ROOM_DO };
  const st = await pickRoom(env, 1);
  assert.equal(st.name, 'room~2'); assert.equal(st.tokyo, true);
  assert.deepEqual(asked, ['room~1', 'room~2'], 'stops at the first Tokyo landing');
  assert.deepEqual(retired, ['room'], 'the Osaka room is closed');
  assert.ok(JSON.parse(files[SLOT_KEY]).retiredFirst);
  await pickRoom(env, 2);
  assert.deepEqual(asked, ['room~1', 'room~2'], 'chosen once: no new search');
  assert.deepEqual(retired, ['room'], 'retired once');
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  assert.equal(await waits[0], 'kicked room~2', 'the cron runs the Tokyo room');
  // none in Tokyo: the first that answered is kept, and the state says so
  const f2 = {}; const env2 = { ARCHIVE: { get: async (k) => (f2[k] ? { json: async () => JSON.parse(f2[k]) } : null), put: async (k, v) => { f2[k] = v; } },
    ROOM_DO: { getByName: (n) => ({ whereIs: async () => ({ where: 'colo=KIX' }), retire: async () => ({ retired: true }) }) } };
  const s2 = await pickRoom(env2, 3);
  assert.equal(s2.name, 'room~1'); assert.equal(s2.tokyo, false); assert.equal(s2.seen.length, 6);
}
// 11. PR #211: a room can say where it is without starting, and be retired.
{
  let deletedAll = 0, delAlarm = 0;
  const r = new SignalsRoom({ storage: { deleteAlarm: async () => { delAlarm++; }, deleteAll: async () => { deletedAll++; } } }, { ROOM: 'on' });
  r.where = 'colo=NRT';
  assert.deepEqual(await r.whereIs(), { where: 'colo=NRT' }); assert.equal(r.socks, null, 'asking where starts nothing');
  r.socks = {};
  assert.deepEqual(await r.retire(), { retired: true });
  assert.equal(r.socks, null); assert.equal(delAlarm, 1); assert.equal(deletedAll, 1);
}
console.log('signals room tests passed');
