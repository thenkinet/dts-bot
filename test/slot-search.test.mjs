// PR #180: the slot search (slot-search.js): venue pings, best slot per venue and overall, the 3-hours-in-a-row warning.
import assert from 'node:assert/strict';
import { tries, venuePings, proprPings, proprPlaces, rankSlots, describeSlotSearch, betterStep, overallOf, BETTER_RUNS, HL_INFO, BINANCE_TIME } from '../src/slot-search.js';
import { PlaceWatch, describePlaces } from '../src/place-watch.js';

// tries: best and typical; failures counted out
{
  let c = 0; const times = [0, 9, 10, 15, 20, 24];
  const r = await tries(async () => {}, 3, () => times[c++]);
  assert.deepEqual(r, { best: 4, median: 5, n: 3 });
  const bad = await tries(async () => { throw new Error('down'); }, 2);
  assert.deepEqual(bad, { best: null, median: null, n: 0, err: 'down' });
}

// venuePings: Hyperliquid (POST), Binance spot, Propr health, relay hop through the private link; read-only calls
{
  const seen = [];
  const fetchFn = async (u, i) => { seen.push([u, i?.method || 'GET']); return new Response('{}'); };
  const hops = [];
  const env = { PERP_RELAY_SLOT: 'small-0', PERP_RELAY: { fetch: async (u) => { hops.push(u); return new Response('ok'); } } };
  const v = await venuePings(env, { fetchFn, n: 2 });
  assert.deepEqual(Object.keys(v).sort(), ['binance', 'hyperliquid', 'propr', 'relay']);
  assert.ok(seen.some(([u, m]) => u === HL_INFO && m === 'POST'));
  assert.ok(seen.some(([u]) => u === BINANCE_TIME));
  assert.ok(seen.some(([u]) => /\/health$/.test(u)), 'Propr public health');
  assert.equal(hops[0], 'https://dts-probe/hop?slot=small-0');
  // no relay link, or "auto": no hop; Propr off
  const v2 = await venuePings({ PERP_RELAY_SLOT: 'auto', PLACE_PROPR: 'off' }, { fetchFn, n: 1 });
  assert.deepEqual(Object.keys(v2).sort(), ['binance', 'hyperliquid']);
}

// ranking
const row = (hint, slot, where, pdx, rly, hl, bin = 3, prp = 30) => ({ kind: 'engine', hint, slot, where, rttMin: pdx, rttMedian: pdx + 1,
  venues: { relay: { best: rly }, hyperliquid: { best: hl }, binance: { best: bin }, propr: { best: prp } } });
const rows = [
  row('apac-ne', 3, 'NRT (JP)', 8, 3, 6),           // engine: 17
  row('apac-ne', 5, 'NRT (JP)', 7, 3, 6, 2, 25),    // standby: 16
  row('apac-ne', 1, 'NRT (JP)', 4, 2, 4),           // best: 10
  row('apac', 2, 'HKG (HK)', 50, 40, 52, 30, 60),
  { kind: 'engine', hint: 'apac', slot: 4, error: 'boom' },
  { kind: 'pause flag', hint: 'apac-ne', slot: 4, where: 'NRT (JP)', rttMin: 7 },
];
assert.equal(overallOf({ venues: { paradex: { best: 8 }, relay: { best: 3 }, hyperliquid: { best: 6 } } }), 17);
assert.equal(overallOf({ venues: { paradex: { best: 8 } } }), null, 'missing a part = not ranked');
const cur = { region: 'apac-ne', engine: '3', standby: '5' };
const r = rankSlots(rows, cur);
assert.equal(r.best.paradex.slot, 'apac-ne ~1'); assert.equal(r.best.paradex.ms, 4);
assert.equal(r.best.binance.slot, 'apac-ne ~5'); assert.equal(r.best.propr.slot, 'apac-ne ~5');
assert.equal(r.top.slot, 'apac-ne ~1'); assert.equal(r.top.score, 10);
assert.equal(r.leaderScore, 17);
assert.deepEqual(r.better, { slot: 'apac-ne ~1', where: 'NRT (JP)', score: 10, leaderScore: 17, gain: 7 });
const { text } = describeSlotSearch(rows, cur);
assert.match(text, /apac-ne ~1 +NRT \(JP\) +4 +4 +2 +3 +30 +10\n/);
assert.match(text, /apac-ne ~3 +NRT \(JP\) +8 +6 +3 +3 +30 +17 ← engine/);
assert.match(text, /apac-ne ~5 [\s\S]* ← standby/);
assert.match(text, /apac ~4 +error: boom/);
assert.match(text, /Best slot per venue:\n  Paradex         apac-ne ~1 \(NRT \(JP\)\), 4 ms/);
assert.match(text, /Best overall: apac-ne ~1 \(NRT \(JP\)\), 10 ms/);
assert.match(text, /▲ apac-ne ~1 beats the engine's slot by 7 ms/);
assert.match(text, /Pause flags: apac-ne ~4 NRT \(JP\)/);
assert.match(text, /Moving the engine is your decision/);
// within 5 ms: no "better"
assert.equal(rankSlots([row('apac-ne', 3, 'NRT', 8, 3, 6), row('apac-ne', 1, 'NRT', 6, 3, 5)], cur).better, null);
assert.match(describeSlotSearch([row('apac-ne', 3, 'NRT', 8, 3, 6)], cur).text, /best or within 5 ms/);

// 3 hourly runs in a row, same slot = one WARNING; same hour counts once; a gap resets
{
  const b = { slot: 'apac-ne ~1' };
  let s = null, w;
  ({ state: s, warn: w } = betterStep(s, b, '2026-12-07T10')); assert.equal(w, false); assert.equal(s.runs, 1);
  ({ state: s, warn: w } = betterStep(s, b, '2026-12-07T10')); assert.equal(s.runs, 1, 'same hour once');
  ({ state: s, warn: w } = betterStep(s, b, '2026-12-07T11')); assert.equal(w, false);
  ({ state: s, warn: w } = betterStep(s, b, '2026-12-07T12')); assert.equal(w, true); assert.equal(BETTER_RUNS, 3);
  ({ state: s, warn: w } = betterStep(s, b, '2026-12-07T13')); assert.equal(w, false, 'said once');
  ({ state: s, warn: w } = betterStep(s, null, '2026-12-07T14')); assert.equal(s.runs, 0);
  ({ state: s, warn: w } = betterStep(s, { slot: 'apac-ne ~2' }, '2026-12-07T15')); assert.equal(s.runs, 1);
}

// the standby engine in the Tokyo check
{
  const alerts = []; const pw = new PlaceWatch({ alert: (l, x) => alerts.push(x) });
  pw.seeColo('standby', 'colo=NRT loc=JP');
  assert.match(describePlaces(pw.status()).join('\n'), /standby engine  NRT ✓ Tokyo/);
  pw.seeColo('standby', 'colo=ICN loc=KR');
  assert.match(alerts[0], /The standby engine runs in ICN, not Tokyo/);
}
// PR #186: probes outside Asia measure Propr only, are listed apart, never ranked for the engine
{
  const seen = [];
  const v = await proprPings({}, { fetchFn: async (u) => { seen.push(u); return new Response('{}'); }, n: 2 });
  assert.deepEqual(Object.keys(v), ['propr']); assert.equal(seen.length, 2); assert.ok(seen.every((u) => /\/health$/.test(u)));
  assert.deepEqual(await proprPings({ PLACE_PROPR: 'off' }), {});
  const far = (hint, slot, where, prp) => ({ kind: 'far', hint, slot, where, venues: { propr: { best: prp } } });
  const rows2 = [...rows, far('weur', 1, 'AMS (NL)', 12), far('weur', 2, 'FRA (DE)', 5), far('enam', 1, 'IAD (US)', 90), { kind: 'far', hint: 'eeur', slot: 3, error: 'nope' }];
  const r2 = rankSlots(rows2, cur);
  assert.equal(r2.top.slot, 'apac-ne ~1', 'far probes never win the engine ranking');
  assert.equal(r2.best.propr.slot, 'apac-ne ~5', 'engine table: Asia only');
  const pp = proprPlaces(rows2);
  assert.deepEqual(pp[0], { slot: 'weur ~2', where: 'FRA (DE)', ms: 5, far: true });
  const t2 = describeSlotSearch(rows2, cur).text;
  assert.match(t2, /Propr from outside Asia, fastest first/);
  assert.match(t2, /weur ~2 +FRA \(DE\) +  5 ms\n  weur ~1 +AMS \(NL\) +12 ms/);
  assert.match(t2, /eeur ~3 +\? +error: nope/);
  assert.match(t2, /Propr is closest from weur ~2 \(FRA \(DE\)\), 5 ms\./);
  assert.match(t2, /Pause flags: apac-ne ~4 NRT \(JP\)\n/, 'far probes are not pause flags');
  assert.doesNotMatch(describeSlotSearch(rows, cur).text, /outside Asia/);
}
console.log('slot-search: all passed');
