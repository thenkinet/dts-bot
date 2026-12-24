// rules.js: everything the guard decides. No clock, no network and no storage of its own, so every case can be tested.
// S is the guard's whole memory, one plain object that guard.js saves after every change.
//
// The engine asks every second whether it may trade. A yes is worth HOLD_MS, counted by the engine from the moment it
// sent the question. The guard counts from the moment the question arrived, and waits GONE_MS before it believes that a
// silent engine's permission has ended. So two engines never hold one together.
//
// A pause is a list of reasons, and the engine trades only when the list is empty. Two of them end by themselves
// ("brake", and "money" once Paradex lists the transfer). All others wait for Thierry's Resume.
import { planOf, planLimits, usage, levelFor, floors, LEVELS } from '../../src/cro.js';
import { PLAN, DAY_CAP_USD } from './limits.js';

export const HOLD_MS = 15_000;
export const SILENT_MS = 10_000;           // by then the engine has pulled its own quotes: trading waits for Resume
export const GONE_MS = 20_000;             // the brake cancels
export const PULL_MS = 5_000;              // after a no: the engine's time to take its quotes back
export const LOOK_MS = 60_000, HOT_MS = 10_000;   // between two looks at the account; HOT from 80% of a limit on
export const NO_BRAKE_MS = 180_000;        // no good look for this long: no trading
const RETRY_MS = 2_000;                    // the brake did not take our order: again
const FRESH_MS = 3_000;                    // an engine that answers was heard this recently
const PAST_MS = 15_000;                    // the engine's positions we remember, to compare them with a look
const APART_MS = 2_500;                    // a look and a report this far apart may show the same moment
const SLOW_MS = 60_000;                    // the brake is still at work after this: say so
const EVENTS = 200, KNOWN = 300, DAY = 86_400_000;
const WORDS = { allow: 'normal', shrink: 'smaller', pause: 'closing', flatten: 'stopped' };
const rank = (level) => LEVELS.indexOf(level);
const worse = (a, b) => (rank(a) >= rank(b) ? a : b);
const usd = (n) => `$${n.toFixed(2)}`;
const limitsKey = `${PLAN} ${DAY_CAP_USD}`;

// mode 'paper': the engine trades on paper. The guard then never calls the brake, because the brake's account is real.
export function newState(mode, now) {
  const S = {
    mode, n: 0, reasons: {}, run: null, granted: false, noAt: now, pullBy: null,
    book: null, last: null, known: [], odd: 0, settled: [], dayLevel: 'allow', totalLevel: 'allow', limitsKey, claim: 'allow', claimAt: null, held: 0,
    brake: null, brakeOkAt: null, lookedAt: null, lookSoon: null, look: null, missed: 0,
    want: null, job: null, events: [],
  };
  if (mode !== 'paper') raise(S, 'brake', 'the brake has not looked at the account yet', now);
  return S;
}

export function say(S, now, level, text) { S.events = [...S.events, { at: now, level, text }].slice(-EVENTS); }

function raise(S, key, text, now) { S.reasons[key] = { text, at: now, n: ++S.n }; revoke(S, now); }

// From yes to no: the engine gets PULL_MS to take its quotes back.
function revoke(S, now) {
  if (!S.granted) return;
  Object.assign(S, { granted: false, noAt: now, pullBy: now + PULL_MS });
  if (S.run) S.run.noN = null;
}

function wantBrake(S, mode, why, now) {
  if (S.mode === 'paper') return say(S, now, 'info', `on paper: the brake would ${mode === 'close' ? 'close everything' : 'cancel the quotes'} now (${why})`);
  if (S.want?.mode === 'close') return;
  S.want = { mode, why, at: now, tryAt: now, told: false };
}

export const levelOf = (S) => worse(worse(S.dayLevel, S.totalLevel), S.claim);
const stopped = (S) => levelOf(S) === 'flatten';
const may = (S) => !Object.keys(S.reasons).length && !stopped(S) && S.book !== null;
const working = (S) => Boolean(S.want || (S.brake?.job && !S.brake.job.done));

// ---- The engine's question ----

// q: { run, n, mode, market, position, exposureUsd, quotes, strangers, value, result, halt, leaving }; see README.md.
export function ask(S, q, now) {
  const wrong = check(q);
  if (wrong) return no(S, q, [`the question is wrong: ${wrong}`]);
  if (q.mode !== S.mode) return no(S, q, [`this guard works for an engine in "${S.mode}" mode`]);
  let R = S.run;
  if (R && !R.left && !R.gone && now - R.heardAt >= GONE_MS) lost(S, now);
  if (!R || R.id !== q.run) {
    if (R && !R.left && !R.gone) { R.next = true; return no(S, q, ['an earlier start of the engine may still hold its permission']); }
    R = S.run = { id: q.run, since: now, n: -1, heardAt: now, left: false, gone: false, next: false, noN: null, lift: 0, past: [], maxExposure: 0 };
    raise(S, 'restart', 'the engine has started', now);
  } else if (q.n <= R.n) return answer(S, q);                             // an old question that took a detour: nothing new in it
  else if (R.left) raise(S, 'restart', 'the engine has started again', now);
  else if (now - R.heardAt >= SILENT_MS) raise(S, 'silence', `the engine was silent for ${Math.round((now - R.heardAt) / 1000)} seconds`, now);
  R.past = [...R.past.filter((p) => now - p.at < PAST_MS), { at: now, size: Number(q.position) }];
  Object.assign(R, {
    n: q.n, heardAt: now, left: false, gone: false, market: q.market, position: Number(q.position), quotes: q.quotes, strangers: q.strangers,
    value: q.value ?? null, result: q.result ?? null, halt: q.halt ?? null, maxExposure: Math.max(R.maxExposure, Math.abs(q.exposureUsd ?? 0)),
  });
  compare(S, now);
  if (q.halt && q.halt.n > R.lift && S.reasons.halt?.halt !== q.halt.n) {
    raise(S, 'halt', `the engine stopped itself: ${String(q.halt.why).slice(0, 200)}`, now);
    S.reasons.halt.halt = q.halt.n;
    say(S, now, 'critical', S.reasons.halt.text);
  }
  if (q.leaving) {
    revoke(S, now);
    Object.assign(S, { pullBy: null });
    R.left = true;
    say(S, now, 'info', 'the engine has left and gave its permission back');
    if (q.quotes) wantBrake(S, 'cancel', 'the engine left quotes behind', now);
    return no(S, q, ['the engine is leaving']);
  }
  if (S.mode === 'paper') { if (R.value !== null) reading(S, { value: R.value, moves: [], exposure: 0, trust: true }, now); } else claimed(S, now);
  if (may(S)) Object.assign(S, { granted: true, pullBy: null });
  else {
    revoke(S, now);
    // Only a report that follows a no tells whether the quotes are gone.
    if (R.noN === null) R.noN = q.n; else if (q.quotes === 0) S.pullBy = null;
  }
  return answer(S, q);
}

function check(q) {
  if (!q || typeof q !== 'object') return 'empty';
  if (typeof q.run !== 'string' || !/^[\w.:-]{1,64}$/.test(q.run)) return 'run';
  if (!Number.isSafeInteger(q.n) || q.n < 0) return 'n';
  if (typeof q.market !== 'string' || !q.market) return 'market';
  if (typeof q.position !== 'string' || !/^-?\d+(\.\d+)?$/.test(q.position)) return 'position';
  for (const k of ['quotes', 'strangers']) if (!Number.isSafeInteger(q[k]) || q[k] < 0) return k;
  for (const k of ['value', 'result', 'exposureUsd']) if (q[k] != null && !Number.isFinite(q[k])) return k;
  if (q.halt && (!Number.isSafeInteger(q.halt.n) || q.halt.n < 1)) return 'halt';
  return null;
}

const no = (S, q, why) => ({ ok: false, n: q?.n ?? null, forMs: 0, level: WORDS[levelOf(S)], why, lift: S.run?.id === q?.run ? S.run?.lift ?? 0 : 0, flat: false, stops: null });

function answer(S, q) {
  const ok = may(S);
  return {
    ok, n: q.n, forMs: ok ? HOLD_MS : 0, level: WORDS[levelOf(S)], why: why(S),
    lift: S.run.lift,                      // the engine may lift its own halts up to this number
    flat: Boolean(S.reasons.limit),        // everything has to be closed (on paper, the engine does that itself)
    stops: stops(S),                       // account values at which the levels start: the engine compares at every step
  };
}

function why(S) {
  const list = Object.values(S.reasons).map((r) => r.text);
  if (!S.book) list.push('the account value is not known yet');
  if (stopped(S) && !S.reasons.limit) list.push('90% of a loss limit is used, by the engine\'s own count');
  return list;
}

function stops(S) {
  if (!S.book) return null;
  const f = floors(S.book, limitsOf(S.book));
  return { smaller: f.shrink + S.odd, closing: f.pause + S.odd, stopped: f.flatten + S.odd };
}

// ---- Loss limits ----

const limitsOf = (book) => planLimits(planOf(PLAN), book, DAY_CAP_USD);
const shift = (book, by) => { for (const k of ['start', 'dayStart', 'peak', 'dayHigh', 'value']) book[k] += by; };
const small = (value) => Math.max(1, 0.01 * Math.abs(value));

// A reading of the account's value. moves: deposits and withdrawals as Paradex lists them (null = could not be read).
// trust: this value counts as it is, because it is the engine's own count, which knows no transfers.
// S.odd: a jump that nothing explains yet. It is kept apart, so that it neither closes a position nor hides a loss.
function reading(S, { value, moves, exposure, trust = false }, now) {
  if (S.limitsKey !== limitsKey) Object.assign(S, { limitsKey, dayLevel: 'allow', totalLevel: 'allow' });
  const day = Math.floor(now / DAY), fresh = (moves ?? []).filter((m) => !S.known.includes(m.id));
  S.known = [...S.known, ...fresh.map((m) => m.id)].slice(-KNOWN);
  if (!S.book) {
    S.book = { start: value, since: now, day, dayStart: value, dayHigh: value, dayDrawdown: 0, peak: value, value };
  } else {
    const B = S.book, moved = fresh.filter((m) => !answered(S, m)).reduce((n, m) => n + m.usd, 0);
    shift(B, moved);
    const before = S.last.value + moved, change = value - before;
    const byEngine = S.run && S.last.run === S.run.id && S.run.result !== null && S.last.result !== null ? S.run.result - S.last.result : null;
    const explained = trust || Math.abs(change) <= small(before) + 0.1 * exposure || (byEngine !== null && Math.abs(change - byEngine) <= small(before));
    if (!explained) S.odd += change;
    if (S.odd && Math.abs(S.odd) <= small(value)) S.odd = 0;
    if (S.odd && !S.reasons.money) {
      raise(S, 'money', `the account changed by ${S.odd < 0 ? '-' : '+'}${usd(Math.abs(S.odd))} and nothing explains it`, now);
      say(S, now, 'critical', `${S.reasons.money.text}. Was it money that you moved, or a loss?`);
    } else if (!S.odd && S.reasons.money) { delete S.reasons.money; say(S, now, 'info', 'the change of the account is explained by a transfer'); }
    judge(S, value, day, now);
  }
  S.last = { value, at: now, run: S.run?.id ?? null, result: S.run?.result ?? null };
  if (S.run) S.run.maxExposure = 0;
}

// Thierry already said that this was moved money, before Paradex listed it: the limits have moved with it then.
function answered(S, m) {
  const i = S.settled.findIndex((s) => m.at <= s.at && Math.abs(m.usd - s.usd) <= small(s.usd));
  if (i < 0) return false;
  S.settled.splice(i, 1);
  return true;
}

function judge(S, value, day, now) {
  const B = S.book, counts = value - S.odd, was = worse(S.dayLevel, S.totalLevel);
  // A loss from the minute around midnight counts for the new day: the stricter of the two.
  if (day !== B.day) { Object.assign(B, { day, dayStart: Math.max(B.value, counts), dayHigh: counts, dayDrawdown: 0 }); Object.assign(S, { dayLevel: 'allow', claim: 'allow', claimAt: null }); }
  B.value = counts;
  B.peak = Math.max(B.peak, counts);
  B.dayHigh = Math.max(B.dayHigh, counts);
  B.dayDrawdown = Math.max(B.dayDrawdown, B.dayHigh - counts);
  const limits = limitsOf(B), u = usage(B, counts, limits);
  B.used = { day: u.daily, total: u.drawdown };
  // A level never goes back down during the day, and the total one only when the limits change.
  S.dayLevel = worse(S.dayLevel, levelFor(u.daily));
  S.totalLevel = worse(S.totalLevel, levelFor(u.drawdown));
  const level = worse(S.dayLevel, S.totalLevel);
  if (level === 'flatten' && !S.reasons.limit) {
    const text = rank(S.totalLevel) >= rank(S.dayLevel) ? `90% of the total limit is used (${usd(limits.maxDrawdownUsd)})` : `90% of the day's limit is used (${usd(limits.dailyLossUsd)})`;
    raise(S, 'limit', text, now);
    say(S, now, 'critical', `${text}: closing everything`);
    wantBrake(S, 'close', text, now);
  } else if (level !== was && level !== 'flatten') say(S, now, rank(level) > rank(was) ? 'warning' : 'info', `level: ${WORDS[level]}`);
}

// The engine's own count, every second. It can stop us at once. Closing waits for Paradex's own figure, because a wrong
// number must not lock the total limit; only when Paradex's figure can't be read for HOT_MS does the engine's count decide.
function claimed(S, now) {
  const { value } = S.run;
  if (value === null || !S.book) { S.claim = 'allow'; S.claimAt = null; return; }
  const u = usage(S.book, value - S.odd, limitsOf(S.book)), level = levelFor(u.used);
  if (rank(level) > rank(levelOf(S)) && rank(level) >= rank('pause')) S.lookSoon = now;
  S.claim = level;
  if (level !== 'flatten') { S.claimAt = null; return; }
  if (S.claimAt === null) { S.claimAt = now; say(S, now, 'warning', '90% of a loss limit is used, by the engine\'s own count: checking with Paradex'); }
  if (!S.reasons.limit && now - S.claimAt >= HOT_MS && !(S.last?.at >= S.claimAt)) {
    reading(S, { value, moves: [], exposure: 0, trust: true }, now);
    S.claimAt = now;
  }
}

// Thierry's answer to an unexplained jump. 'moved': it was money. 'loss': it counts.
export function settle(S, what, by, now) {
  if (!S.reasons.money) return { ok: false, why: ['there is nothing to explain'] };
  if (!['moved', 'loss'].includes(what)) return { ok: false, why: ['say "moved" or "loss"'] };
  if (what === 'moved') { shift(S.book, S.odd); S.settled = [...S.settled, { usd: S.odd, at: now }].slice(-20); }
  say(S, now, 'info', `${by}: the change of ${usd(S.odd)} was ${what === 'moved' ? 'money that was moved' : 'a loss'}`);
  S.odd = 0;
  delete S.reasons.money;
  judge(S, S.last.value, Math.floor(now / DAY), now);
  return { ok: true };
}

// ---- What the brake saw ----

// st: the brake's status after a look; null when it didn't answer.
export function seen(S, st, now) {
  S.lookedAt = now;
  S.lookSoon = null;
  if (!st) return;
  const a = st.account, good = st.ready && a?.at > (S.brake?.account?.at ?? 0) && Number.isFinite(a.value)
    // The limits start from a known list of transfers: else an old deposit would look like a new one later.
    && (S.book || Array.isArray(a.moves));
  follow(S, st.job, now);
  S.brake = { ready: st.ready, version: st.version, account: a ?? null, job: st.job ?? null };
  if (!good) return;
  S.brakeOkAt = now;
  if (S.reasons.brake) { delete S.reasons.brake; say(S, now, 'info', 'the brake looks at the account again'); }
  const held = a.positions.reduce((n, p) => n + Math.abs(Number(p.size) * p.entry), 0);
  reading(S, { value: a.value, moves: a.moves, exposure: Math.max(held, S.held, S.run?.maxExposure ?? 0) }, now);
  S.held = held;
  S.look = { at: a.at, sizes: Object.fromEntries(a.positions.map((p) => [p.market, Number(p.size)])) };
  compare(S, now);
  if (working(S)) return;
  // What nobody of ours may have open any more. A quote that was on its way can still arrive after the first job.
  if (S.reasons.limit && (a.quotes || a.positions.length)) wantBrake(S, 'close', 'something is open after the loss limit', now);
  else if (!S.granted && a.quotes && now - S.noAt > 2 * PULL_MS) wantBrake(S, 'cancel', 'quotes without permission', now);
}

// Is the position the same on both sides? A trade reaches the engine and Paradex's list at slightly different moments, so
// one look is compared with every report from APART_MS before it to APART_MS after it.
function compare(S, now) {
  const R = S.run, L = S.look;
  if (!L || !R || R.left || R.gone || R.market === undefined) return;
  if (R.past.some((p) => Math.abs(p.at - L.at) <= APART_MS && Math.abs(p.size - (L.sizes[R.market] ?? 0)) < 1e-9)
    && Object.entries(L.sizes).every(([market, size]) => market === R.market || !size)) { S.look = null; S.missed = 0; return; }
  if (now - L.at < APART_MS) return;
  S.look = null;
  S.missed++;
  if (S.missed === 1) S.lookSoon = now + HOT_MS;
  else if (!S.reasons.difference) {
    raise(S, 'difference', `the engine says ${R.position}, Paradex shows ${Object.entries(L.sizes).map(([m, n]) => `${n} ${m}`).join(', ') || 0}`, now);
    say(S, now, 'critical', S.reasons.difference.text);
  }
}

// The brake took our order (r), or didn't.
export function braked(S, r, now) {
  if (!S.want) return;
  if (r?.ok) { say(S, now, 'info', `the brake ${S.want.mode === 'close' ? 'closes everything' : 'cancels the quotes'} (${S.want.why})`); follow(S, r.job, now); S.brake = { ...S.brake, job: r.job }; S.want = null; S.lookSoon = now + RETRY_MS; return; }
  if (!S.want.told) say(S, now, 'critical', `the brake does not answer our order to ${S.want.mode}: ${r?.why ?? 'no answer'}. Trying again`);
  Object.assign(S.want, { told: true, tryAt: now + RETRY_MS });
}

function follow(S, job, now) {
  if (!job) return;
  if (S.job?.id !== job.startedAt) S.job = { id: job.startedAt, done: false, told: false };
  if (job.done && !S.job.done) { S.job.done = true; say(S, now, 'info', job.mode === 'close' ? 'closed: the account was seen empty twice' : 'the quotes are gone: seen twice'); }
  else if (!job.done && !S.job.told && now - job.startedAt >= SLOW_MS) { S.job.told = true; say(S, now, 'critical', `the brake is still at work after a minute: ${job.problem ?? 'something is left'}`); }
}

// ---- Time passing ----

function lost(S, now) {
  const R = S.run;
  R.gone = true;
  raise(S, 'silence', R.next ? 'the engine restarted without leaving properly' : 'the engine is silent', now);
  S.pullBy = null;
  say(S, now, 'critical', `${S.reasons.silence.text}: its quotes are cancelled, the stop order stays`);
  wantBrake(S, 'cancel', S.reasons.silence.text, now);
}

export function tick(S, now) {
  const R = S.run;
  if (R && !R.left && !R.gone && now - R.heardAt >= GONE_MS) lost(S, now);
  if (S.pullBy !== null && now >= S.pullBy) { S.pullBy = null; wantBrake(S, 'cancel', 'the engine did not take its quotes back', now); }
  if (S.mode !== 'paper' && S.brakeOkAt !== null && !S.reasons.brake && now - S.brakeOkAt >= NO_BRAKE_MS) {
    raise(S, 'brake', 'the brake has not seen the account for 3 minutes', now);
    say(S, now, 'critical', `${S.reasons.brake.text}: no brake, no trading`);
  }
}

export const lookDue = (S) => {
  if (S.mode === 'paper') return null;
  if (S.lookedAt === null) return 0;
  const hot = rank(levelOf(S)) >= rank('pause') || working(S) || S.reasons.brake;
  const next = S.lookedAt + (hot ? HOT_MS : LOOK_MS);
  // Never more than one look in RETRY_MS, however often somebody asks.
  return S.lookSoon === null ? next : Math.min(next, Math.max(S.lookSoon, S.lookedAt + RETRY_MS));
};

// The next moment something has to happen by itself, looks and orders to the brake aside.
export function due(S) {
  const R = S.run, at = [];
  if (R && !R.left && !R.gone) at.push(R.heardAt + GONE_MS);
  if (S.pullBy !== null) at.push(S.pullBy);
  if (S.mode !== 'paper' && S.brakeOkAt !== null && !S.reasons.brake) at.push(S.brakeOkAt + NO_BRAKE_MS);
  return at.length ? Math.min(...at) : null;
}

// ---- Thierry's buttons ----

export function pause(S, by, now) {
  raise(S, 'you', `paused by ${by}`, now);
  say(S, now, 'info', S.reasons.you.text);
  return { ok: true };
}

// from: S.n when Resume was pressed; since: that moment. A reason that came later stays.
export function resume(S, by, { from, since }, now) {
  const R = S.run, a = S.brake?.account, not = [];
  if (!R || R.left || R.gone || now - R.heardAt > FRESH_MS) not.push('the engine does not answer');
  else if (R.strangers) not.push(`the engine sees ${R.strangers} unknown order${R.strangers > 1 ? 's' : ''}`);
  if (S.mode !== 'paper') {
    if (!(S.brakeOkAt >= since)) not.push('the brake does not see the account');
    else {
      if (S.missed || S.look) not.push('the engine and Paradex show different positions');
      if (a.bare?.length) not.push('the stop order does not cover the whole position');
    }
    if (working(S)) not.push('the brake is still at work');
  }
  if (stopped(S)) not.push(S.totalLevel === 'flatten' ? 'the total loss limit is reached' : 'a loss limit is reached; the day starts again at 00:00 UTC');
  if (S.reasons.money) not.push(S.reasons.money.text);
  if (!S.book) not.push('the account value is not known yet');
  if (not.length) return { ok: false, why: not };
  if (S.reasons.halt?.n <= from) R.lift = S.reasons.halt.halt;
  for (const [key, r] of Object.entries(S.reasons)) if (r.n <= from) delete S.reasons[key];
  say(S, now, 'info', `resumed by ${by}`);
  return { ok: may(S), why: why(S) };
}

// What the terminal shows.
export function view(S, now) {
  const R = S.run;
  return {
    mode: S.mode, mayTrade: may(S) && Boolean(R && !R.left && !R.gone), why: why(S), level: WORDS[levelOf(S)],
    reasons: Object.entries(S.reasons).map(([key, r]) => ({ key, text: r.text, at: r.at })),
    engine: R && { run: R.id, heardMsAgo: now - R.heardAt, left: R.left, gone: R.gone, market: R.market, position: R.position, quotes: R.quotes, value: R.value },
    account: S.book && { ...S.book, limits: limitsOf(S.book), stops: stops(S) },
    brake: S.brake && { ...S.brake, okAt: S.brakeOkAt }, wants: S.want, events: S.events,
  };
}
