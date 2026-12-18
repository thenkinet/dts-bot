// PR #176: the place watch (place-watch.js): Tokyo checks for the engine, Control and relay; capped relay re-roll;
// venue round trips; the /feed lines; the relay's city and Hyperliquid's pong reach it.
import assert from 'node:assert/strict';
import { PlaceWatch, describePlaces, coloOf, REROLL_GAP_MS, REROLL_MAX, REROLL_WINDOW_MS, COLO_EVERY_MS, VENUE_EVERY_MS, IN_A_ROW } from '../src/place-watch.js';
import { describeIncident } from '../src/blackbox.js';
import { hyperliquidSocket } from '../src/hyperliquid-ws.js';

assert.equal(coloOf('colo=NRT loc=JP'), 'NRT');
assert.equal(coloOf('NRT'), 'NRT');
assert.equal(coloOf('?'), null);

let t = 10_000_000_000;
const alerts = [], notes = [], asked = [];
const pw = new PlaceWatch({ now: () => t, alert: (l, x) => alerts.push([l, x]), note: (k, d) => notes.push([k, d]),
  reroll: async (slot) => { asked.push(slot); return { done: true, colo: 'HKG' }; } });

// due: both at first, then on their own rhythm
assert.deepEqual(pw.due(), { colo: true, venues: true });

// engine + Control in Tokyo: no alert
pw.seeColo('engine', 'colo=NRT loc=JP'); pw.seeColo('control', 'colo=NRT loc=JP');
assert.equal(alerts.length, 0);
assert.equal(pw.due(t + COLO_EVERY_MS - 1).colo, false);
assert.equal(pw.due(t + COLO_EVERY_MS).colo, true);
// engine elsewhere: one WARNING, never a move; INFO when back
pw.seeColo('engine', 'colo=ICN loc=KR'); pw.seeColo('engine', 'colo=ICN loc=KR');
assert.equal(alerts.length, 1); assert.equal(alerts[0][0], 'warning');
assert.match(alerts[0][1], /The engine runs in ICN, not Tokyo \(NRT\)[\s\S]*not moved automatically/);
pw.seeColo('engine', 'colo=NRT');
assert.equal(alerts.at(-1)[0], 'info'); assert.match(alerts.at(-1)[1], /back in Tokyo/);
assert.equal(asked.length, 0, 'the engine is never re-rolled');

// relay in Tokyo: nothing
pw.seeRelay({ slot: 'small-0', where: 'colo=NRT loc=JP', binanceRttMs: 5 });
assert.equal(asked.length, 0);
// relay lands in HKG: WARNING + re-roll at once
const n0 = alerts.length;
pw.seeRelay({ slot: 'small-0', where: 'colo=HKG loc=HK' });
await new Promise((r) => setImmediate(r));
assert.equal(alerts.length, n0 + 1); assert.match(alerts.at(-1)[1], /relay small-0 runs in HKG, not Tokyo[\s\S]*Restarting it/);
assert.deepEqual(asked, ['small-0']);
assert.equal(pw.status().parts.relay.lastReroll.done, true);
// its health note 30 s later, still HKG: no second try within the gap, no second warning
t += 30_000; pw.seeRelay({ slot: 'small-0', where: 'colo=HKG', binanceRttMs: 60 }); await new Promise((r) => setImmediate(r));
assert.equal(asked.length, 1); assert.equal(alerts.length, n0 + 1);
// after the gap, tries again; at most REROLL_MAX in the window, then one "still there" warning
for (let i = 1; i < REROLL_MAX + 2; i++) { t += REROLL_GAP_MS; pw.seeRelay({ slot: 'small-0', where: 'colo=HKG' }); await new Promise((r) => setImmediate(r)); }
assert.equal(asked.length, REROLL_MAX);
assert.match(alerts.at(-1)[1], /still in HKG after 3 restarts/);
const n1 = alerts.length;
t += REROLL_GAP_MS; pw.seeRelay({ slot: 'small-0', where: 'colo=HKG' }); await new Promise((r) => setImmediate(r));
assert.equal(alerts.length, n1, 'said once');
// window over: tries again
t += REROLL_WINDOW_MS; pw.seeRelay({ slot: 'small-0', where: 'colo=HKG' }); await new Promise((r) => setImmediate(r));
assert.equal(asked.length, REROLL_MAX + 1);
// lands in Tokyo: INFO
pw.seeRelay({ slot: 'small-0', where: 'colo=NRT', binanceRttMs: 4 });
assert.equal(alerts.at(-1)[0], 'info'); assert.match(alerts.at(-1)[1], /relay small-0 is back in Tokyo \(NRT\), 4 ms to Binance/);

// no re-roll function (PLACE_REROLL off): warn only
const quiet = []; const pw2 = new PlaceWatch({ alert: (l, x) => quiet.push(x) });
pw2.seeRelay({ slot: 'small-0', where: 'colo=KIX' });
assert.doesNotMatch(quiet[0], /Restarting/);

// venues: Paradex slower than 30 ms 3 checks in a row = WARNING; Propr has no limit (shown only)
for (let i = 0; i < IN_A_ROW - 1; i++) pw.seeVenue('paradex', { median: 50, best: 45 });
const n2 = alerts.length;
pw.seeVenue('paradex', { median: 50, best: 45 });
assert.equal(alerts.length, n2 + 1); assert.match(alerts.at(-1)[1], /Paradex is 45 ms from the engine at best \(limit 30 ms/);
for (let i = 0; i < IN_A_ROW; i++) pw.seeVenue('paradex', { median: 9, best: 8 });
assert.match(alerts.at(-1)[1], /Paradex is close again, 8 ms/);
const n3 = alerts.length;
for (let i = 0; i < 5; i++) pw.seeVenue('propr', { median: 92, best: 28 });
assert.equal(alerts.length, n3, 'Propr: shown, no alert');
for (let i = 0; i < 5; i++) pw.seeVenue('hyperliquid', { ms: 423 });
assert.equal(alerts.length, n3, 'PR #226: Hyperliquid slow = shown only, no alert');
pw.seeVenue('hyperliquid', { ms: 6 });
assert.equal(alerts.length, n3, 'PR #226: and no "close again" either');
assert.equal(pw.due(t + VENUE_EVERY_MS - 1).venues, false, 'the Hyperliquid pong does not reset the 10 min check');

// /feed lines
const text = describePlaces(pw.status(), t).join('\n');
assert.match(text, /engine          NRT ✓ Tokyo/);
assert.match(text, /perp relay      NRT ✓ Tokyo, slot small-0, 4 ms to Binance, 4 restart\(s\) asked/);
assert.match(text, /Paradex         8 ms \/ 9 ms  · AWS Tokyo/);
assert.match(text, /Hyperliquid     6 ms \/ 6 ms/);
assert.match(text, /Propr           28 ms \/ 92 ms/);
assert.match(describePlaces(new PlaceWatch().status(), t).join('\n'), /pause flag      \?\n[\s\S]*Paradex         not measured yet/);

// black box lines
assert.match(describeIncident([0, 'warning', 'place_off', 'engine', { part: 'relay', slot: 'small-0', colo: 'HKG' }]), /relay small-0 runs in HKG, NOT Tokyo/);
assert.match(describeIncident([0, 'info', 'relay_reroll', 'engine', { slot: 'small-0', colo: 'HKG', done: false, reason: 'already in NRT' }]), /not done, already in NRT/);

// Hyperliquid's pong = a round trip event (the ping is sent anyway)
{
  const events = []; let clock = 0; const sent = [];
  const sock = hyperliquidSocket({ onEvent: (e) => events.push(e), fetchFn: async () => { throw new Error('no net'); }, now: () => clock, setTimer: () => 0 });
  sock.state = 'open'; sock.send = (m) => sent.push(m);
  // the socket's onOpen sets pingAt; drive it the way socket.js does
  sock.onOpen?.(sock);
  clock = 30_000; sock.watch(clock);
  assert.deepEqual(sent.at(-1), { method: 'ping' });
  sock.onText(JSON.stringify({ channel: 'pong' }), 30_007);
  assert.deepEqual(events.at(-1), { kind: 'hlPong', rttMs: 7, at: 30_007 });
}
// PR #186: round-trip history (one row per 10-min check, 7 days, survives a restart) and p50 / p99 / max
{
  const { PlaceWatch: PW, rttStats, describeRtt, RTT_KEEP_MS } = await import('../src/place-watch.js');
  let now = 1_000_000;
  const pw = new PW({ now: () => now });
  pw.seeVenue('paradex', { median: 8, best: 6 });
  pw.seeVenue('hyperliquid', { ms: 5 }); pw.seeVenue('hyperliquid', { ms: 40 }); pw.seeVenue('hyperliquid', { ms: 7 });
  pw.seeVenue('propr', { median: 240, best: 235 });
  pw.seeRelay({ slot: 'small-0', where: 'colo=NRT', binanceRttMs: 4.4 });
  assert.deepEqual(pw.sample(), [now, 6, 7, 40, 235, 4]);
  assert.equal(pw.hlWorst, null, 'worst resets after each row');
  now += 20 * 60_000;   // nothing new for 20 min: stale values stay empty
  assert.deepEqual(pw.sample(), [now, null, null, null, null, null]);
  // restart: saved rows go first, the week is trimmed
  const pw2 = new PW({ now: () => now });
  pw2.seeVenue('paradex', { best: 9 }); pw2.sample();
  assert.equal(pw2.loadHistory([[now - RTT_KEEP_MS - 1, 1, 1, 1, 1, 1], ...pw.history, 'junk']), 3);
  assert.deepEqual(pw2.history.map((r) => r[1]), [6, 9], "rows not older than the first new one are dropped (same check)");
  assert.equal(pw2.loadHistory(null), 0);
  // stats
  const rows = Array.from({ length: 100 }, (_, i) => [now - i * 60_000, i + 1, null, null, 200, 5]);
  const s = rttStats(rows, 3_600_000, now);
  assert.deepEqual(s.paradex, { n: 61, p50: 31, p99: 61, max: 61 });
  assert.deepEqual(s.hyperliquid, { n: 0 });
  const all = rttStats(rows, RTT_KEEP_MS, now);
  assert.deepEqual(all.paradex, { n: 100, p50: 50, p99: 99, max: 100 });
  const txt = describeRtt(rows, now);
  assert.match(txt, /Last 1 h +p50 +p99 +max +n\nParadex +31 +61 +61 +61/);
  assert.match(txt, /Last 7 d[\s\S]*Paradex +50 +99 +100 +100/);
  assert.match(txt, /Hyperliquid +- +- +- +0/);
  assert.match(describeRtt([], now), /Nothing kept yet/);
}
console.log('place-watch: all passed');
