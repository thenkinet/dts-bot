// cro.js: the CRO (chief risk officer). Thierry, 6 Dec: it has a veto over EVERY strategy (paper books, strategy
// slots, the portfolio account, later the live order path) and it can only REDUCE risk, never add any.
//
// Two halves, so the check on the trading path is a local read (no network, no waiting):
//   CroDesk   the referee. It owns the limit table's bookkeeping per scope (an account, a slot, a book): the
//             starting equity, the start-of-day equity (00:00 UTC) and the equity peak. Once a minute it gets
//             each scope's equity and answers with a TICKET per scope: the equity floors at which the CRO
//             shrinks, pauses and flattens, valid TICKET_MS. It runs in its own Durable Object (cro-do.js), and
//             in-process in /replay (same code).
//   CroGate   the engine's copy of the tickets. Every 100 ms step a book or slot asks it veto(): one comparison of
//             its equity with the ticket's floors. No ticket, or an expired one (the CRO down or frozen) = PAUSE:
//             no new risk. So the CRO failing can never let a strategy trade more.
//
// The rules (Propr's metrics, Thierry 6 Dec; PLANS below; CRO_PLAN in wrangler.toml picks one):
//   daily loss      equity vs the start-of-day equity, resets 00:00 UTC (1-Step 3%, 2-Step 5%)
//   max drawdown    equity vs the starting balance (1-Step 6% static) or vs the equity peak (2-Step 8% trailing)
//   share of a limit used:  under 60% allow | 60% shrink | 80% pause | 90% flatten
//   shrink  = half size, quotes 1.5x wider, q* at most half      pause = no new orders     flatten = close the position
// The worse of the two rules decides. Equity "touching" a floor counts (Propr: touch = breach).
//
// Nothing here talks to Paradex. The runner (runner.js) and the market maker (maker.js) apply the veto, so a
// strategy file never sees it and cannot skip it.

const DAY = 86_400_000;
export const CRO_STEPS = { shrink: 0.6, pause: 0.8, flatten: 0.9 };
export const LEVELS = ['allow', 'shrink', 'pause', 'flatten'];
export const TICKET_MS = 180_000;              // a ticket lasts 3 min; the engine asks for new ones every minute
export const SHRINK = { size: 0.5, widen: 1.5, qstarCap: 0.5 };
const DD_PER_DAILY = 2;                        // croLimits() with no drawdown given: 2x the daily loss (Propr 1-Step's ratio)

const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const rank = (l) => Math.max(0, LEVELS.indexOf(l));
const worse = (a, b) => (rank(a) >= rank(b) ? a : b);

// Propr's plans (propr.xyz/rules, read 6 Dec 2026), Thierry 6 Dec: "use Propr metrics". Percent of the balance,
// on equity (balance + unrealized PnL):
//   daily loss    dailyPct of the start-of-day equity (resets 00:00 UTC)
//   max drawdown  static: ddPct of the starting balance, below the starting balance (the floor never moves)
//                 trailing: ddPct of the starting balance below the equity PEAK; the floor stops rising once it
//                 reaches the starting balance (Propr 2-Step)
export const PLANS = {
  'propr-1step': { label: 'Propr 1-Step', dailyPct: 3, ddPct: 6, trailing: false },
  'propr-2step': { label: 'Propr 2-Step', dailyPct: 5, ddPct: 8, trailing: true },
};
export const DEFAULT_PLAN = 'propr-1step';
export const planOf = (name) => PLANS[name] || PLANS[DEFAULT_PLAN];

// A scope's limits in USD from its plan, for its bookkeeping now. capUsd: an extra dollar cap on the daily loss (the
// real account keeps MAX_DAILY_LOSS on top of the plan's percent: the smaller one wins).
export function planLimits(plan, book, capUsd = 0) {
  const pct = plan.dailyPct / 100 * Math.max(0, book.dayStart);
  const cap = Number(capUsd) > 0 ? Number(capUsd) : Infinity;
  return { dailyLossUsd: Math.min(pct, cap), maxDrawdownUsd: plan.ddPct / 100 * Math.max(0, book.start), trailing: Boolean(plan.trailing), plan: plan.label };
}

// A paper account has no balance of its own (its PnL starts at 0): it gets the balance at which the plan's daily
// percent equals its dollar daily stop (slots.js budget), so today's dollar stops stay as they are.
export const paperBalance = (dailyLossUsd, plan) => (Number(dailyLossUsd) > 0 ? Number(dailyLossUsd) / (plan.dailyPct / 100) : 0);

// Dollar limits given directly (tests, a scope with no plan). A missing or zero limit = that rule is off.
export function croLimits(dailyLossUsd, maxDrawdownUsd = null) {
  const d = Number(dailyLossUsd), m = maxDrawdownUsd == null || maxDrawdownUsd === '' ? DD_PER_DAILY * d : Number(maxDrawdownUsd);
  return { dailyLossUsd: d > 0 ? d : 0, maxDrawdownUsd: m > 0 ? m : 0 };
}

// A scope's bookkeeping after a new equity reading. session: when that equity series started (a paper account
// restarts from 0 at each engine restart, so its CRO bookkeeping restarts with it; the real account has no session).
export function roll(book, equity, t, session = null) {
  const day = Math.floor(t / DAY);
  if (!book || (session != null && book.session !== session)) {
    return { start: equity, day, dayStart: equity, peak: equity, session, since: t, level: 'allow', levelSince: t };
  }
  const b = { ...book };
  if (day !== b.day) { b.day = day; b.dayStart = equity; }
  b.peak = Math.max(b.peak, equity);
  return b;
}

// Where the drawdown is measured from: the starting equity (static), or the peak, capped so the floor
// (reference - limit) never rises above the starting equity (trailing, Propr 2-Step).
export const ddRef = (book, limits) => (limits.trailing ? Math.min(book.peak, book.start + limits.maxDrawdownUsd) : book.start);

// How much of each limit is used (0 = none, 1 = all of it).
export function usage(book, equity, limits) {
  const daily = limits.dailyLossUsd > 0 ? Math.max(0, book.dayStart - equity) / limits.dailyLossUsd : 0;
  const drawdown = limits.maxDrawdownUsd > 0 ? Math.max(0, ddRef(book, limits) - equity) / limits.maxDrawdownUsd : 0;
  return { daily, drawdown, used: Math.max(daily, drawdown), rule: drawdown > daily ? 'max drawdown' : 'daily loss' };
}

export function levelFor(used) {
  if (used >= CRO_STEPS.flatten) return 'flatten';
  if (used >= CRO_STEPS.pause) return 'pause';
  if (used >= CRO_STEPS.shrink) return 'shrink';
  return 'allow';
}

// The equity at or below which each level starts: the higher (stricter) of the two rules' floors.
export function floors(book, limits) {
  const at = (p) => Math.max(
    limits.dailyLossUsd > 0 ? book.dayStart - p * limits.dailyLossUsd : -Infinity,
    limits.maxDrawdownUsd > 0 ? ddRef(book, limits) - p * limits.maxDrawdownUsd : -Infinity);
  return { shrink: at(CRO_STEPS.shrink), pause: at(CRO_STEPS.pause), flatten: at(CRO_STEPS.flatten) };
}

// What a level means for quoting (quoter.js applyVeto): only ever less risk.
export function vetoFor(level, why = null) {
  if (level === 'flatten') return { level, pause: true, flatten: true, why };
  if (level === 'pause') return { level, pause: true, why };
  if (level === 'shrink') return { level, ...SHRINK, why };
  return null;
}

// The level a ticket gives for an equity now. Fail-safe: no ticket, an expired one, or no equity = pause.
export function levelFromTicket(ticket, equity, t) {
  if (!ticket) return { level: 'pause', why: 'no CRO ticket yet' };
  if (!(t <= ticket.until)) return { level: 'pause', why: 'CRO ticket expired (CRO not answering)' };
  let level = ticket.hold || 'allow', why = ticket.hold ? ticket.holdWhy || 'held by the CRO' : null;
  if (!fin(equity)) return { level: worse(level, 'pause'), why: 'no equity reading' };
  equity += ticket.base || 0;
  const f = ticket.floors;
  const byEq = equity <= f.flatten ? 'flatten' : equity <= f.pause ? 'pause' : equity <= f.shrink ? 'shrink' : 'allow';
  if (rank(byEq) > rank(level)) { level = byEq; why = `${Math.round(100 * CRO_STEPS[byEq])}% of a loss limit used`; }
  return { level, why };
}

// The strictest of several vetoes (a portfolio slot answers to its own scope AND its account's).
export function mergeVetoes(list) {
  const vs = list.filter(Boolean);
  if (!vs.length) return null;
  const out = { level: 'allow', why: null };
  for (const v of vs) {
    if (rank(v.level) > rank(out.level)) { out.level = v.level; out.why = v.why; }
    if (v.pause) out.pause = true;
    if (v.flatten) out.flatten = true;
    if (v.size != null) out.size = Math.min(out.size ?? 1, v.size);
    if (v.widen != null) out.widen = Math.max(out.widen ?? 1, v.widen);
    if (v.qstarCap != null) out.qstarCap = Math.min(out.qstarCap ?? 1, v.qstarCap);
  }
  return out;
}

// ---- The referee ----------------------------------------------------------------------------------------------
// books: { [scope]: book } (the Durable Object keeps it in storage; /replay in memory). holds: { [scope]: {level, why} }
// = a level the CRO keeps whatever the equity (later: Thierry's own pause per scope, Face ID).
export class CroDesk {
  constructor(books = {}, holds = {}) { this.books = books; this.holds = holds; }

  // reports: [{ scope, equity, limits, session, label }]. Returns { tickets, changes }.
  report(reports, t) {
    const tickets = {}, changes = [];
    for (const r of reports || []) {
      if (!r?.scope || !fin(r.equity)) continue;
      const before = this.books[r.scope];
      const b = roll(before, r.equity, t, r.session ?? null);
      // A plan (Propr's percents of this scope's balance) or dollar limits given as they are.
      const limits = r.plan ? planLimits(planOf(r.plan), b, r.capUsd)
        : { dailyLossUsd: Math.max(0, Number(r.limits?.dailyLossUsd) || 0), maxDrawdownUsd: Math.max(0, Number(r.limits?.maxDrawdownUsd) || 0), trailing: Boolean(r.limits?.trailing) };
      const u = usage(b, r.equity, limits), h = this.holds[r.scope];
      const level = worse(levelFor(u.used), h?.level || 'allow');
      if (!before || before.session !== b.session) changes.push({ scope: r.scope, t, from: null, to: level, equity: r.equity, start: true });
      else if (level !== b.level) changes.push({ scope: r.scope, t, from: b.level, to: level, equity: r.equity, used: u.used, rule: u.rule });
      if (level !== b.level) b.levelSince = t;
      Object.assign(b, { level, equity: r.equity, used: u.used, daily: u.daily, drawdown: u.drawdown, rule: u.rule, limits, at: t, label: r.label ?? b.label ?? null });
      this.books[r.scope] = b;
      // base: what the engine's own reading lacks to be this equity (a paper account reads its PnL; its balance is the base).
      tickets[r.scope] = { scope: r.scope, t, until: t + TICKET_MS, floors: floors(b, limits), limits, level, base: Number(r.base) || 0, ...(h ? { hold: h.level, holdWhy: h.why } : {}) };
    }
    return { tickets, changes };
  }
}

// ---- The engine's local copy ---------------------------------------------------------------------------------
export class CroGate {
  constructor() { this.tickets = {}; this.receivedAt = null; this.stats = { checks: 0, byLevel: { allow: 0, shrink: 0, pause: 0, flatten: 0 }, stale: 0 }; this.last = {}; }
  set(tickets, t) { if (tickets && typeof tickets === 'object') { this.tickets = { ...this.tickets, ...tickets }; this.receivedAt = t; } }
  // parts: [{ scope, equity }] (the slot's own scope, and its account's when it shares one). One veto, the strictest.
  veto(parts, t) {
    const vs = [];
    for (const p of parts) {
      if (!p) continue;
      const { level, why } = levelFromTicket(this.tickets[p.scope], p.equity, t);
      if (why && why.startsWith('CRO ticket expired')) this.stats.stale++;
      this.last[p.scope] = { level, why, t };
      vs.push(vetoFor(level, why ? `${p.scope}: ${why}` : null));
    }
    const v = mergeVetoes(vs);
    this.stats.checks++;
    this.stats.byLevel[v?.level || 'allow']++;
    return v;
  }
  status(t) {
    return { receivedAt: this.receivedAt, ageMs: this.receivedAt == null ? null : t - this.receivedAt,
      scopes: Object.fromEntries(Object.entries(this.tickets).map(([k, x]) => [k, { level: this.last[k]?.level ?? x.level, why: this.last[k]?.why ?? null, until: x.until, floors: x.floors, limits: x.limits }])),
      stats: this.stats };
  }
}

// A veto function for a runner or the market maker: reads its equity at call time (veto({ t, pnl, account })).
// scope: its own scope; accountScope: the shared account's (portfolio slots).
export function gateVeto(gate, scope, accountScope = null) {
  const fn = (x = {}) => gate.veto([{ scope, equity: x.pnl }, accountScope ? { scope: accountScope, equity: x.account } : null], x.t ?? Date.now());
  fn.cro = { scope, accountScope };
  return fn;
}

// /replay: the referee and the gate in-process, the referee asked once a simulated minute (as the engine does).
export class ReplayCro {
  constructor() { this.desk = new CroDesk(); this.gate = new CroGate(); this.nextAt = null; this.changes = []; this.sources = []; }
  // source(): { scope, equity, limits, label } at the time of the call.
  add(source) { this.sources.push(source); }
  tick(t) {
    if (this.nextAt != null && t < this.nextAt) return;
    this.nextAt = t - (t % 60_000) + 60_000;
    const reports = this.sources.map((s) => s()).filter(Boolean);
    const { tickets, changes } = this.desk.report(reports, t);
    this.gate.set(tickets, t);
    // A scope with no equity yet (no price at the start) is asked again at the next step, not a minute later.
    if (reports.length < this.sources.length || reports.some((r) => !tickets[r.scope])) this.nextAt = t;
    for (const c of changes) if (!c.start) { this.changes.push(c); if (this.changes.length > 50) this.changes.shift(); }
  }
  summary() {
    const s = this.gate.stats, n = s.checks || 1, pct = (k) => `${((100 * s.byLevel[k]) / n).toFixed(1)}%`;
    return `CRO (Propr plan; 60% shrink, 80% pause, 90% flatten of the daily loss or max drawdown): shrink ${pct('shrink')}, pause ${pct('pause')}, flatten ${pct('flatten')} of steps; ${this.changes.length} level changes`;
  }
}

// Default when nobody wired the CRO: the engine refuses to start such a slot or book (engine.js), tests may pass it.
export const NO_CRO = () => null;
