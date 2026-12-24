// rules.js: what the brake does, one look at a time. No clock, no network and no memory of its own, so every case can be
// tested. The same rules as the engine's own brake (dts-engine, orders/brake.rs).
//
// It trusts only what Paradex shows, never what it sent. In each look, per market:
//   1. cancel every order that isn't a stop (or a take-profit that can only shrink the position);
//   2. only when none is left, close the position. Closing first could let an old quote open it again;
//   3. only when the position is zero, cancel the stops: until then they protect it.
// Finished means: seen that way twice, 3 seconds apart.

export const LOOK_MS = 500;                // between two looks
export const APART_MS = 3_000;
export const SETTLE_MS = 1_500;            // after a closing or stop order, before we judge its effect
export const GIVE_UP_MS = 3_000;           // an order that survives our cancels this long: Paradex's "cancel all"
export const BARE_MS = 3_000;              // while closing doesn't succeed: a position this long without a full stop gets one
export const MISSING_MS = 30_000;          // when nobody pressed anything: this long, because the engine may be replacing its own
const WORSE = 0.01, WORST = 0.045;         // 1% from the mark price, 1% more each time. Paradex refuses more than 5%.
const abs = (n) => (n < 0n ? -n : n);

// mode: 'cancel' = only take the quotes away; 'close' = close everything.
export const newJob = (mode, by, now) => ({
  mode, by, startedAt: now, done: false, doneAt: null, emptySince: null,
  asked: {},      // order id -> when we first asked to cancel it
  tries: {},      // market -> closing orders sent so far
  asks: 1,        // how often it was asked for
  waitUntil: {},  // market -> no new closing order before this moment
  stopAfter: {},  // market -> no new stop order before this moment
  bareSince: {},  // market -> since when its position has had no full stop
  wiped: {},      // market -> true once "cancel all" was used there: its stops are gone too
  problem: null, left: null,
});

// How much of the position no stop covers.
export function uncovered(position, orders) {
  const side = position.size > 0n ? 'SELL' : 'BUY';
  const covered = orders.filter((o) => o.stop && o.market === position.market && o.side === side).reduce((n, o) => n + o.size, 0n);
  const rest = abs(position.size) - covered;
  return rest > 0n ? rest : 0n;
}

// One look, and what follows from it. Changes `job`; returns what it did, in words. Throws when Paradex can't be read.
export async function step(job, gate, now) {
  const at = now(), mode = job.mode, asks = job.asks, did = [], problems = [];
  const { orders, positions } = await gate.read();
  const quotes = orders.filter((o) => !o.keeps);
  const attempt = async (what, run) => {
    try { await run(); did.push(what); return true; } catch (e) { problems.push(`${what}: ${String(e?.message || e).slice(0, 200)}`); return false; }
  };
  job.left = { quotes: quotes.length, stops: orders.length - quotes.length, positions: positions.length };

  // 1. The quotes, all at once.
  const asked = {};
  for (const o of quotes) asked[o.id] = job.asked[o.id] ?? at;
  job.asked = asked;
  await Promise.all(quotes.map((o) => attempt(`cancel ${o.id}`, () => gate.cancel(o))));
  for (const market of new Set(quotes.filter((o) => at - asked[o.id] >= GIVE_UP_MS).map((o) => o.market))) {
    // Remembered first: if the answer gets lost, the stops may be gone all the same.
    job.wiped[market] = true;
    await attempt(`cancel all in ${market}`, () => gate.cancelAll(market));
  }

  // 2. The positions. Closing never waits for a stop order: when both are due, they leave together.
  let bare = false;
  for (const p of positions) {
    const free = at >= (job.waitUntil[p.market] ?? 0);
    const waits = quotes.some((o) => o.market === p.market);
    const rest = uncovered(p, orders);
    if (rest === 0n) delete job.bareSince[p.market]; else job.bareSince[p.market] ??= at;
    const together = [];
    // Without a full stop: at once when our "cancel all" took it and nothing closes the position yet, else after a moment.
    if (rest > 0n && (job.wiped[p.market] && (mode === 'cancel' || waits) || at - job.bareSince[p.market] >= BARE_MS)) {
      bare = true;
      if (at >= (job.stopAfter[p.market] ?? 0)) {
        job.stopAfter[p.market] = at + SETTLE_MS;
        together.push(attempt(`stop order in ${p.market}`, () => gate.protect(p, rest)));
      }
    }
    if (mode === 'close' && !waits && free) {
      const n = (job.tries[p.market] ?? 0) + 1;
      const worse = Math.min(WORSE * n, WORST);
      // Only an order that Paradex took counts as a try: a maintenance must not make us accept a worse price.
      together.push(attempt(`close ${p.market}, up to ${(worse * 100).toFixed(1)}% from the mark price`, () => gate.shrink(p, worse))
        .then((sent) => { if (sent) job.tries[p.market] = n; job.waitUntil[p.market] = now() + SETTLE_MS; }));
    }
    await Promise.all(together);
  }

  // 3. The stops, where nothing is left to protect.
  if (mode === 'close') {
    const flat = orders.filter((o) => o.keeps && !positions.some((p) => p.market === o.market) && !quotes.some((q) => q.market === o.market));
    await Promise.all(flat.map((o) => attempt(`cancel stop ${o.id}`, () => gate.cancel(o))));
  }

  const ended = mode === 'close' ? !orders.length && !positions.length : !quotes.length && !bare;
  if (!ended) job.emptySince = null;
  else if (job.emptySince === null) job.emptySince = at;
  // Asked again while we were waiting for an answer: this look is older than the question, so it doesn't count.
  if (job.asks !== asks) job.emptySince = null;
  else if (ended && at - job.emptySince >= APART_MS) { job.done = true; job.doneAt = now(); }
  job.problem = problems[0] ?? null;
  return did;
}

// The look once a minute, or when the guard asks, while no job runs. A position that has had no full stop for
// MISSING_MS, seen at least twice, gets one. `missing` (market -> since when) is saved by the caller.
export async function watch(missing, view, gate, at) {
  const did = [], problems = [];
  for (const market of Object.keys(missing)) if (!view.positions.some((p) => p.market === market && uncovered(p, view.orders) > 0n)) delete missing[market];
  for (const p of view.positions) {
    const rest = uncovered(p, view.orders);
    if (rest === 0n) continue;
    missing[p.market] ??= at;
    if (at - missing[p.market] < MISSING_MS) continue;
    // One market's trouble must not leave another without its stop. A failed one is tried again at the next look.
    try { await gate.protect(p, rest); did.push(`stop order placed in ${p.market}`); delete missing[p.market]; }
    catch (e) { problems.push(`stop order in ${p.market}: ${String(e?.message || e).slice(0, 200)}`); }
  }
  return { did, problems };
}
