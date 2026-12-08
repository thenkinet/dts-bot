// slot-search.js (PR #180): the search for the best engine slot, per venue. Thierry (7 Dec 2026): "a measure is nice
// but can you also perform a search for a better location". /placeprobe already woke a probe object for each region
// hint and slot (the names a new engine would use) and asked where it landed and how far Paradex is. Now each ENGINE
// probe also measures, from where it sits:
//   Paradex       REST round trip (best of 5, as before)
//   Hyperliquid   REST round trip (POST /info, best of 3)
//   Propr         its public health check (best of 3)
//   Binance spot  REST round trip (api-gcp.binance.com, the host that answers Workers; best of 3)
//   perp relay    the hop to the Binance perp relay container (dts-probe /hop, best of 3). The relay's own distance to
//                 Binance is shown by /feed ("Where things run"); it does not depend on the engine's slot.
// Then: the best slot per venue, the best overall, and the engine and standby slots in use for comparison.
// Read-only: no order, no alarm, nothing on the trading path (the probes are separate objects, except the engine and
// standby, which answer like any read). Runs hourly from the 10-min cron (lookups.js), saved to the archive.
// A slot better than the leader by BETTER_MS overall, 3 hourly runs in a row = one WARNING. Never a move.
import { BASES } from './paradex-client.js';
import { ProprClient } from './propr-client.js';

export const VENUE_ORDER = ['paradex', 'hyperliquid', 'relay', 'binance', 'propr'];
export const VENUE_NAMES = { paradex: 'Paradex', hyperliquid: 'Hyperliquid', relay: 'perp relay hop', binance: 'Binance spot', propr: 'Propr' };
// "Overall" = what the trading path pays: Paradex (orders), the relay hop (Binance perp, the reference price) and
// Hyperliquid (the backup price). Binance spot and Propr are shown but not counted (cross-check, trend only).
export const OVERALL = ['paradex', 'relay', 'hyperliquid'];
export const BETTER_MS = 5;
export const BETTER_RUNS = 3;
export const HL_INFO = 'https://api.hyperliquid.xyz/info';
export const BINANCE_TIME = 'https://api-gcp.binance.com/api/v3/time';

// Best and typical of n tries of one async call (each returns nothing; we time it). Never throws.
export async function tries(fn, n = 3, now = () => Date.now()) {
  const ms = []; let err = null;
  for (let i = 0; i < n; i++) {
    const t0 = now();
    try { await fn(); ms.push(now() - t0); } catch (e) { err = String(e?.message || e).slice(0, 80); }
  }
  ms.sort((a, b) => a - b);
  return ms.length ? { best: ms[0], median: ms[Math.floor(ms.length / 2)], n: ms.length } : { best: null, median: null, n: 0, err };
}

const ok = async (r) => { await r.arrayBuffer(); if (r.status >= 500) throw new Error(`HTTP ${r.status}`); };

// The other venues from here (Paradex is measured by placeProbe). fetchFn = the plain fetch; relay = the private link.
export async function venuePings(env, { fetchFn = (u, i) => fetch(u, i), n = 3 } = {}) {
  const out = {};
  out.hyperliquid = await tries(async () => ok(await fetchFn(HL_INFO, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'l2Book', coin: 'BTC', nSigFigs: 2 }) })), n);
  out.binance = await tries(async () => ok(await fetchFn(BINANCE_TIME)), n);
  if (env.PLACE_PROPR !== 'off') {
    const c = new ProprClient({ base: env.PROPR_API, fetcher: fetchFn });
    out.propr = await tries(() => c.health(), n);
  }
  const slot = env.PERP_RELAY_SLOT;
  if (env.PERP_RELAY && slot && slot !== 'off' && slot !== 'auto') {
    out.relay = await tries(async () => { const r = await env.PERP_RELAY.fetch(`https://dts-probe/hop?slot=${encodeURIComponent(slot)}`); await r.arrayBuffer(); if (!r.ok) throw new Error(`HTTP ${r.status}`); }, n);
  }
  return out;
}

// PR #186: Propr only, for the probes outside Asia (FAR_PROBES in common.js).
export async function proprPings(env, { fetchFn = (u, i) => fetch(u, i), n = 3 } = {}) {
  if (env.PLACE_PROPR === 'off') return {};
  const c = new ProprClient({ base: env.PROPR_API, fetcher: fetchFn });
  return { propr: await tries(() => c.health(), n) };
}

// PR #186: Propr from every probe (Asia and the far ones), fastest first: [{ slot, where, ms, far }].
export function proprPlaces(rows) {
  return rows.filter((r) => (r.kind === 'engine' || r.kind === 'far') && !r.error && r.venues?.propr?.best != null)
    .map((r) => ({ slot: `${r.hint} ~${r.slot}`, where: r.where || null, ms: r.venues.propr.best, far: r.kind === 'far' }))
    .sort((a, b) => a.ms - b.ms);
}

// Each engine row as { hint, slot, where, venues: { paradex: {best, median}, ... } }.
export function engineRows(rows) {
  return rows.filter((r) => r.kind === 'engine' && !r.error).map((r) => ({
    hint: r.hint, slot: r.slot, where: r.where || null,
    venues: { paradex: { best: r.rttMin ?? null, median: r.rttMedian ?? null }, ...(r.venues || {}) },
  }));
}
export const overallOf = (row) => {
  const parts = OVERALL.map((v) => row.venues[v]?.best).filter((x) => x != null);
  return parts.length === OVERALL.length ? parts.reduce((a, b) => a + b, 0) : null;
};

// The search's result: best slot per venue, best overall, and the slots in use. current = { region, engine, standby }.
export function rankSlots(rows, current = {}) {
  const eng = engineRows(rows);
  const id = (r) => `${r.hint} ~${r.slot}`;
  const best = {};
  for (const v of VENUE_ORDER) {
    const has = eng.filter((r) => r.venues[v]?.best != null).sort((a, b) => a.venues[v].best - b.venues[v].best);
    if (has.length) best[v] = { slot: id(has[0]), where: has[0].where, ms: has[0].venues[v].best };
  }
  const scored = eng.map((r) => ({ row: r, score: overallOf(r) })).filter((x) => x.score != null).sort((a, b) => a.score - b.score);
  const find = (k) => (k == null || k === '' ? null : eng.find((r) => r.hint === current.region && String(r.slot) === String(k)) || null);
  const leader = find(current.engine), standby = find(current.standby);
  const top = scored[0] || null;
  const leaderScore = leader ? overallOf(leader) : null;
  const better = top && leaderScore != null && id(top.row) !== id(leader) && leaderScore - top.score >= BETTER_MS
    ? { slot: id(top.row), where: top.row.where, score: top.score, leaderScore, gain: leaderScore - top.score } : null;
  return { eng, best, top: top ? { slot: id(top.row), where: top.row.where, score: top.score } : null, leader, standby, leaderScore, better };
}

// The /placeprobe answer, in plain words.
export function describeSlotSearch(rows, current = {}) {
  const r = rankSlots(rows, current);
  const ms = (x) => (x == null ? '  ?' : String(Math.round(x)).padStart(3));
  const cols = VENUE_ORDER.map((v) => ({ paradex: 'Pdx', hyperliquid: ' HL', relay: 'Rly', binance: 'Bin', propr: 'Prp' })[v]);
  const tag = (row) => (row === r.leader ? ' ← engine' : row === r.standby ? ' ← standby' : '');
  const flags = rows.filter((x) => x.kind === 'pause flag');
  const far = rows.filter((x) => x.kind === 'far');
  const pp = proprPlaces(rows);
  const L = [
    `Slot search: where would an engine be fastest? (read-only; engine ${current.region || '-'} ~${current.engine || '-'}, standby ~${current.standby || '-'})`,
    'Best round trip from each candidate slot, ms. Pdx Paradex, HL Hyperliquid, Rly hop to the Binance perp relay, Bin Binance spot, Prp Propr. All = Pdx + Rly + HL.',
    `slot          place     ${cols.join('  ')}   All`,
    ...r.eng.slice().sort((a, b) => (overallOf(a) ?? 1e9) - (overallOf(b) ?? 1e9))
      .map((row) => `${`${row.hint} ~${row.slot}`.padEnd(14)}${String(row.where || '?').padEnd(10)}${VENUE_ORDER.map((v) => ms(row.venues[v]?.best)).join('  ')}  ${ms(overallOf(row))}${tag(row)}`),
    ...rows.filter((x) => x.kind === 'engine' && x.error).map((x) => `${`${x.hint} ~${x.slot}`.padEnd(14)}error: ${String(x.error).slice(0, 60)}`),
    '',
    'Best slot per venue:',
    ...VENUE_ORDER.filter((v) => r.best[v]).map((v) => `  ${VENUE_NAMES[v].padEnd(15)} ${r.best[v].slot} (${r.best[v].where || '?'}), ${Math.round(r.best[v].ms)} ms`),
    r.top ? `Best overall: ${r.top.slot} (${r.top.where || '?'}), ${Math.round(r.top.score)} ms.` : 'Best overall: not enough answers.',
    r.better ? `▲ ${r.better.slot} beats the engine's slot by ${Math.round(r.better.gain)} ms (${Math.round(r.better.score)} vs ${Math.round(r.better.leaderScore)}). One run is noisy: a WARNING comes only after ${BETTER_RUNS} hourly runs in a row.`
      : r.leader ? `The engine's slot is the best or within ${BETTER_MS} ms of it.` : 'The engine\'s own slot did not answer.',
    ...(far.length ? ['', 'Propr from outside Asia, fastest first (Europe 6 slots per hint, US 1; these measure Propr only and are never ranked for the engine):',
      ...far.slice().sort((a, b) => (a.venues?.propr?.best ?? 1e9) - (b.venues?.propr?.best ?? 1e9)).map((x) => `  ${`${x.hint} ~${x.slot}`.padEnd(12)}${String(x.where || '?').padEnd(10)}${x.error ? `error: ${String(x.error).slice(0, 60)}` : `${ms(x.venues?.propr?.best)} ms`}`),
      pp.length ? `Propr is closest from ${pp[0].slot} (${pp[0].where || '?'}), ${Math.round(pp[0].ms)} ms.` : 'Propr: no answer.'] : []),
    `Pause flags: ${flags.map((f) => `${f.hint} ~${f.slot} ${f.where || (f.error ? 'error' : '?')}`).join(' · ') || 'none'}`,
    'Moving the engine is your decision: a separate PR, done while flat (a new pause flag starts paused).',
  ];
  return { text: L.join('\n'), rank: r };
}

// After an hourly run: one WARNING when the same better slot has led BETTER_RUNS hourly runs in a row.
// state = { hour, slot, runs, warned } (kept in the archive). Runs within the same hour count once.
export function betterStep(state, better, hour) {
  const s = { hour: null, slot: null, runs: 0, warned: false, ...(state || {}) };
  if (s.hour === hour) return { state: s, warn: false };
  if (!better) return { state: { hour, slot: null, runs: 0, warned: false }, warn: false };
  const runs = s.slot === better.slot ? s.runs + 1 : 1;
  const warn = runs >= BETTER_RUNS && !(s.warned && s.slot === better.slot);
  return { state: { hour, slot: better.slot, runs, warned: warn || (s.warned && s.slot === better.slot) }, warn };
}
