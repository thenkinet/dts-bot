// cro.test.mjs: the CRO (cro.js, cro-do.js). It can only reduce risk; no fresh ticket = no new risk; every engine book
// and slot obeys it; at 60 / 80 / 90% of a loss limit it shrinks, pauses, flattens.
import assert from 'node:assert/strict';
import { CRO_STEPS, TICKET_MS, SHRINK, PLANS, DEFAULT_PLAN, planOf, planLimits, paperBalance, croLimits, roll, usage, levelFor, floors, levelFromTicket, vetoFor, mergeVetoes, CroDesk, CroGate, gateVeto, ReplayCro, NO_CRO } from '../src/cro.js';
import { Cro, croName, croMessage, describeCro, resetRow, isRestartSilence, ALIVE_WHAT } from '../src/cro-do.js';
import { applyVeto } from '../src/quoter.js';
import { StrategyRunner } from '../src/runner.js';
import { PaperOms } from '../src/paper-oms.js';
import { Portfolio } from '../src/portfolio.js';
import { STRATEGY_SLOTS } from '../src/slots.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { assertCro, Engine } from '../src/engine.js';
import { Maker } from '../src/maker.js';
import { quoteConfig } from '../src/quoter.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const DAY = 86_400_000, T0 = 20_000 * DAY + 3_600_000;   // 01:00 UTC on some day
const LIM = croLimits(10, 20);
const byId = (id) => STRATEGY_SLOTS.find((s) => s.id === id);

await t('limits: daily loss as given, max drawdown 2x the daily loss unless set; 0 = rule off', () => {
  assert.deepEqual(croLimits(10), { dailyLossUsd: 10, maxDrawdownUsd: 20 });
  assert.deepEqual(croLimits('10', '15'), { dailyLossUsd: 10, maxDrawdownUsd: 15 });
  assert.deepEqual(croLimits(0), { dailyLossUsd: 0, maxDrawdownUsd: 0 });
});

await t('levels (Thierry, 6 Dec): under 60% allow, 60% shrink, 80% pause, 90% flatten; touching counts', () => {
  assert.equal(levelFor(0.59), 'allow'); assert.equal(levelFor(0.6), 'shrink'); assert.equal(levelFor(0.79), 'shrink');
  assert.equal(levelFor(0.8), 'pause'); assert.equal(levelFor(0.9), 'flatten'); assert.equal(levelFor(3), 'flatten');
  assert.deepEqual(CRO_STEPS, { shrink: 0.6, pause: 0.8, flatten: 0.9 });
});

await t('daily loss vs the start-of-day equity (resets 00:00 UTC); max drawdown vs the starting equity (never resets)', () => {
  let b = roll(null, 1000, T0);
  b = roll(b, 990, T0 + 3_600_000);
  let u = usage(b, 990, LIM);
  assert.equal(u.daily, 1); assert.equal(u.drawdown, 0.5); assert.equal(levelFor(u.used), 'flatten'); assert.equal(u.rule, 'daily loss');
  b = roll(b, 990, T0 + DAY);   // next UTC day: the day starts again at 990
  u = usage(b, 990, LIM);
  assert.equal(u.daily, 0); assert.equal(u.drawdown, 0.5); assert.equal(levelFor(u.used), 'allow');
  b = roll(b, 984, T0 + DAY + 60_000);
  u = usage(b, 984, LIM);
  assert.equal(u.rule, 'max drawdown'); assert.equal(levelFor(u.used), 'pause', '16 of 20 drawdown (80%) beats 6 of 10 daily (60%)');
  assert.equal(b.peak, 1000);
});

await t('a paper scope restarted (new session) starts its bookkeeping again; the real account (no session) never does', () => {
  const b = roll(roll(null, 0, T0, 's1'), -9, T0 + 1);
  assert.equal(roll(b, 0, T0 + 2, 's2').start, 0);
  assert.equal(roll(b, -9, T0 + 2, 's1').start, 0);
  const a = roll(roll(null, 500, T0), 480, T0 + 1);
  assert.equal(roll(a, 480, T0 + 2).start, 500);
});

await t('floors: the equity where each level starts gives the same level as the usage rule, for any equity', () => {
  let x = 7;
  for (let i = 0; i < 5000; i++) {
    x = (x * 16807) % 2147483647;
    const start = 1000, dayStart = 990 + (x % 20), eq = 975 + (x % 3000) / 100;
    const b = { start, dayStart, day: 0, peak: 1000 };
    const f = floors(b, LIM);
    const byFloor = eq <= f.flatten ? 'flatten' : eq <= f.pause ? 'pause' : eq <= f.shrink ? 'shrink' : 'allow';
    assert.equal(byFloor, levelFor(usage(b, eq, LIM).used), `eq ${eq} dayStart ${dayStart}`);
  }
});

await t('Propr plans: 1-Step 3% daily / 6% static, 2-Step 5% daily / 8% trailing; the dollar cap wins when smaller', () => {
  const one = planOf('propr-1step'), two = planOf('propr-2step');
  assert.deepEqual([one.dailyPct, one.ddPct, one.trailing, two.dailyPct, two.ddPct, two.trailing], [3, 6, false, 5, 8, true]);
  assert.equal(planOf('junk'), PLANS[DEFAULT_PLAN]); assert.equal(DEFAULT_PLAN, 'propr-1step');
  const b = { start: 1000, dayStart: 1000, peak: 1000 };
  assert.deepEqual(planLimits(one, b), { dailyLossUsd: 30, maxDrawdownUsd: 60, trailing: false, plan: 'Propr 1-Step' });
  assert.equal(planLimits(one, b, 10).dailyLossUsd, 10, 'MAX_DAILY_LOSS $10 under 3% of $1,000');
  assert.equal(planLimits(one, { ...b, start: 100, dayStart: 100 }, 10).dailyLossUsd, 3, '3% of $100 under $10');
  assert.equal(paperBalance(10, one), 10 / 0.03);
  // Trailing (2-Step): 8% below the peak, the floor stops at the starting balance.
  const L = planLimits(two, b);
  assert.equal(floors({ ...b, peak: 1050 }, L).flatten, 1050 - 0.9 * 80);
  assert.equal(floors({ ...b, peak: 1500 }, { ...L, dailyLossUsd: 0 }).flatten, 1080 - 0.9 * 80, 'peak far up: the floor (reference - limit) stops at the start');
  const d = new CroDesk();
  d.report([{ scope: 'a', equity: 1000, plan: 'propr-2step' }], T0);
  d.report([{ scope: 'a', equity: 1050, plan: 'propr-2step' }], T0 + 60_000);
  const r = d.report([{ scope: 'a', equity: 1000, plan: 'propr-2step' }], T0 + 120_000);
  assert.ok(Math.abs(d.books.a.drawdown - 50 / 80) < 1e-12, 'trailing: 50 below the peak of an 80 limit');
  assert.equal(d.books.a.level, 'shrink'); assert.ok(r.tickets.a);
});

await t('fail-safe: no ticket, an expired ticket or no equity = pause (no new risk)', () => {
  assert.equal(levelFromTicket(null, 0, T0).level, 'pause');
  const desk = new CroDesk();
  const { tickets } = desk.report([{ scope: 'a', equity: 100, limits: LIM }], T0);
  assert.equal(levelFromTicket(tickets.a, 100, T0 + TICKET_MS).level, 'allow');
  const late = levelFromTicket(tickets.a, 100, T0 + TICKET_MS + 1);
  assert.equal(late.level, 'pause'); assert.match(late.why, /expired/);
  assert.equal(levelFromTicket(tickets.a, NaN, T0).level, 'pause');
  assert.equal(levelFromTicket(tickets.a, null, T0).level, 'pause');
  const g = new CroGate();
  assert.equal(g.veto([{ scope: 'nobody', equity: 5 }], T0).pause, true, 'a scope the CRO never answered for is paused');
});

await t('the veto only ever reduces risk: shrink = half size, 1.5x wider, q* at most half; pause; flatten', () => {
  const p = { qstar: 1, omega: 0.5, kappa: 5 };
  const s = applyVeto(p, vetoFor('shrink'));
  assert.deepEqual([s.qstar, s.sizeMult, s.widen, s.paused], [SHRINK.qstarCap, SHRINK.size, SHRINK.widen, false]);
  assert.equal(applyVeto(p, vetoFor('pause')).paused, true);
  assert.equal(vetoFor('flatten').flatten, true);
  assert.equal(vetoFor('allow'), null);
  const m = mergeVetoes([vetoFor('shrink'), null, vetoFor('pause')]);
  assert.equal(m.level, 'pause'); assert.equal(m.pause, true); assert.equal(m.size, 0.5);
  assert.equal(mergeVetoes([vetoFor('flatten'), vetoFor('allow')]).flatten, true);
});

await t('the desk: one ticket per scope, level changes recorded, a hold keeps a level whatever the equity', () => {
  const d = new CroDesk({}, { b: { level: 'pause', why: 'Thierry' } });
  let r = d.report([{ scope: 'a', equity: 0, limits: croLimits(10) }, { scope: 'b', equity: 0, limits: croLimits(10) }, { scope: 'x', equity: NaN }], T0);
  assert.deepEqual(Object.keys(r.tickets).sort(), ['a', 'b']);
  assert.equal(r.tickets.a.until, T0 + TICKET_MS);
  assert.equal(levelFromTicket(r.tickets.b, 5, T0).level, 'pause', 'held');
  r = d.report([{ scope: 'a', equity: -6, limits: croLimits(10) }], T0 + 60_000);
  assert.equal(r.changes.length, 1); assert.equal(r.changes[0].to, 'shrink'); assert.equal(d.books.a.level, 'shrink');
  // Between reports the engine's gate sees the equity move at once (no waiting for the next minute).
  assert.equal(levelFromTicket(r.tickets.a, -9.5, T0 + 61_000).level, 'flatten');
});

await t('the CRO object keeps its bookkeeping in storage and answers tickets (RPC report, state)', async () => {
  const m = new Map();
  let alarm = null;
  const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
  const cro = new Cro({ storage }, {});
  const r1 = await cro.report([{ scope: 'account', equity: 100, limits: LIM }], T0);
  assert.ok(r1.tickets.account);
  const cro2 = new Cro({ storage }, {});   // a restart: the same bookkeeping
  await cro2.report([{ scope: 'account', equity: 92, limits: LIM }], T0 + 60_000);   // $8 of $10 today: 80%
  const s = await cro2.state();
  assert.equal(s.books.account.start, 100); assert.equal(s.books.account.level, 'pause');
  assert.equal(s.events.at(-1).to, 'pause');
  assert.equal(croName({ ENGINE_REGION: 'apac-ne', CONTROL_SLOT: '4' }), 'cro@apac-ne~4');
});

// A slot on a fake market whose price we move. The fixed-spread quoter (fsq) wants 1 lot each side.
function fakeMarket(fair = 60_000) {
  const mk = { fair };
  mk.view = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.fair - 10, apiAsk: mk.fair + 10, reference: { price: mk.fair } }) };
  return mk;
}

await t('a slot obeys its ticket: allow quotes, shrink halves its room, pause pulls everything, expiry pauses', () => {
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: 'fsq' }), gate = new CroGate(), desk = new CroDesk();
  const slot = { ...byId('fsq'), budget: { ...byId('fsq').budget, maxLots: 2 }, cycleMs: 100 };
  const r = new StrategyRunner(slot, { strategy: fixedSpread, market: mk.view, oms, veto: gateVeto(gate, 'slot:fsq') });
  let now = T0;
  assert.equal(r.tick(now).trading, false, 'no ticket yet: no trading');
  assert.match(r.last.reasons[0], /CRO pause/);
  gate.set(desk.report([{ scope: 'slot:fsq', equity: 0, limits: croLimits(10) }], now).tickets, now);
  now += 100; r.tick(now);
  assert.equal(r.last.trading, true); assert.equal(oms.resting().length, 2);
  oms.cash = -6.5; now += 100;   // lost $6.5 of its $10 day: 65% used -> shrink
  r.tick(now);
  assert.equal(r.last.trading, true);
  assert.equal(r.budget(applyVeto({ qstar: 0, omega: 0, kappa: 5 }, gate.veto([{ scope: 'slot:fsq', equity: -6.5 }], now))).maxPos, 0.0002, 'room halved (2 lots -> 1)');
  oms.cash = -8.2; now += 100;   // 82%: pause
  r.tick(now);
  assert.equal(r.last.trading, false); assert.match(r.last.reasons[0], /CRO pause/); assert.equal(oms.resting().length, 0);
  oms.cash = 0; now += TICKET_MS + 1;   // the CRO stopped answering: its last ticket expires
  r.tick(now);
  assert.equal(r.last.trading, false); assert.match(r.last.reasons[0], /expired/);
});

await t('flatten (90%): every quote pulled and the position closed by one taker order, never two at once', () => {
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: 'fsq' }), gate = new CroGate(), desk = new CroDesk();
  const r = new StrategyRunner({ ...byId('fsq'), cycleMs: 100 }, { strategy: fixedSpread, market: mk.view, oms, veto: gateVeto(gate, 'slot:fsq') });
  let now = T0;
  gate.set(desk.report([{ scope: 'slot:fsq', equity: 0, limits: croLimits(10) }], now).tickets, now);
  oms.take({ side: 'BUY', size: 0.0004, limitPx: 70_000 }, now); oms.onTakes(now + 1000, mk.fair - 10, mk.fair + 10);
  assert.equal(oms.position, 0.0004);
  now += 1000; r.tick(now); assert.ok(oms.resting().length > 0);
  oms.cash -= 9.5; now += 100;   // 95% of the day's loss used
  r.tick(now);
  assert.match(r.last.reasons[0], /CRO flatten/);
  assert.equal(oms.resting().length, 0);
  assert.equal(oms.pendingTakes(), -0.0004, 'one closing sell on its way');
  now += 5; r.tick(now);
  assert.equal(oms.pendingTakes(), -0.0004, 'not a second one while the first travels');
  now += 1000; r.tick(now);
  assert.equal(oms.position, 0, 'closed');
  assert.equal(r.stats.croFlattens, 1);
});

await t('a portfolio slot answers to its own scope AND its account: the stricter wins', () => {
  const mk = fakeMarket(), pf = new Portfolio(), gate = new CroGate(), desk = new CroDesk();
  const oms = new PaperOms({ idPrefix: 'pfa' });
  const r = new StrategyRunner({ ...byId('pfa'), cycleMs: 100 }, { strategy: fixedSpread, market: mk.view, oms, account: pf, veto: gateVeto(gate, 'slot:pfa', pf.id) });
  gate.set(desk.report([{ scope: 'slot:pfa', equity: 0, limits: croLimits(4) }, { scope: pf.id, equity: 0, limits: croLimits(10) }], T0).tickets, T0);
  r.tick(T0 + 100); assert.equal(r.last.trading, true);
  // The slot itself is fine, but the account's ticket is gone: paused.
  gate.tickets[pf.id].until = T0;
  r.tick(T0 + 200); assert.equal(r.last.trading, false); assert.match(r.last.reasons[0], new RegExp(`${pf.id}: CRO ticket expired`));
});

await t('the engine refuses a book or slot started without the CRO veto', () => {
  assert.throws(() => assertCro({ veto: NO_CRO }, 'slot x'), /without the CRO veto/);
  assert.throws(() => assertCro({ veto: () => null }, 'slot x'), /without the CRO veto/);
  assert.doesNotThrow(() => assertCro({ veto: gateVeto(new CroGate(), 'slot:x') }, 'slot x'));
});

await t('/replay: the referee runs in-process once a simulated minute; a scope with no price yet is asked again at once', () => {
  const rc = new ReplayCro();
  let eq = null;
  rc.add(() => (eq == null ? null : { scope: 's', equity: eq, limits: croLimits(10) }));
  rc.tick(T0); assert.equal(rc.gate.tickets.s, undefined);
  eq = 0; rc.tick(T0 + 100); assert.ok(rc.gate.tickets.s, 'asked again at the next step');
  eq = -7; rc.tick(T0 + 200); assert.equal(rc.desk.books.s.level, 'allow', 'not before the next minute');
  rc.tick(T0 - (T0 % 60_000) + 60_000); assert.equal(rc.desk.books.s.level, 'shrink');
  assert.match(rc.summary(), /CRO \(Propr plan; 60% shrink, 80% pause, 90% flatten/);
});

await t('a paper market-making book (maker.js) obeys too: pause pulls its quotes and exits, flatten closes its position', () => {
  let clock = T0;
  const m = { ref: 100_000, level: 100_030, bid: 99_950, ask: 100_110 };
  const market = {
    gate: () => ({ ok: true, reasons: [], reference: { src: 'perp', price: m.ref } }),
    snapshot: () => ({ reference: { src: 'perp', price: m.ref }, apiVamp: m.level, apiBid: m.bid, apiAsk: m.ask, apiSpreadBps: ((m.ask - m.bid) / m.level) * 1e4, retailMid: m.level, retailVamp: m.level }),
  };
  const oms = new PaperOms({ now: () => clock }), gate = new CroGate(), desk = new CroDesk();
  const mk = new Maker(quoteConfig({ QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' }), { market, oms, now: () => clock, veto: gateVeto(gate, 'book:pro') });
  assert.equal(mk.tick(clock += 100).quoting, false, 'no ticket: no quotes');
  gate.set(desk.report([{ scope: 'book:pro', equity: 0, limits: LIM }], clock).tickets, clock);
  assert.equal(mk.tick(clock += 100).quoting, true);
  assert.ok(oms.resting().length > 0);
  oms.take({ side: 'BUY', size: 0.0002, limitPx: 200_000 }, clock); oms.onTakes(clock + 1000, m.bid, m.ask); clock += 1000;
  oms.cash = oms.position * -m.level - 8.5;   // equity -8.5 of a $10 day: pause
  mk.tick(clock += 100);
  assert.equal(mk.last.quoting, false); assert.match(mk.last.reasons[0], /CRO pause/); assert.equal(oms.resting().length, 0);
  oms.cash -= 1;   // -9.5: flatten
  mk.tick(clock += 100);
  assert.match(mk.last.reasons[0], /CRO flatten/);
  assert.equal(oms.pendingTakes(), -0.0002);
  mk.tick(clock += 1000);
  assert.equal(oms.position, 0, 'closed');
});

await t('engine: reports every book, slot, the portfolio and the real account to the CRO object in the background; no CRO bound = no tickets (all paused)', async () => {
  const mkMarket = fakeMarket();
  const oms = new PaperOms({ idPrefix: 'fsq' }), pf = new Portfolio();
  const runner = new StrategyRunner({ ...byId('fsq') }, { strategy: fixedSpread, market: mkMarket.view, oms, veto: () => null });
  const seen = [];
  const desk = new CroDesk();
  const env = { MAX_DAILY_LOSS: '10', CRO_PLAN: 'propr-1step', ENGINE_REGION: 'apac-ne', CONTROL_SLOT: '4',
    CRO: { idFromName: (n) => n, get: () => ({ report: async (r, tt) => { seen.push(r); return desk.report(r, tt); } }) } };
  const e = Object.create(Engine.prototype);
  Object.assign(e, { env, _cro: new CroGate(), _croSession: 1, _croNext: 0, _croBusy: false, _makers: { pro: { market: mkMarket.view, oms: new PaperOms() } }, _runners: { fsq: runner }, _portfolio: pf, _acctValue: 123 });
  e.croTick(T0);
  assert.equal(e._croBusy, true);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seen[0].map((x) => x.scope).sort(), ['account', 'book:pro', 'pf', 'slot:fsq']);
  const acct = seen[0].find((x) => x.scope === 'account');
  assert.deepEqual([acct.equity, acct.plan, acct.capUsd], [123, 'propr-1step', 10]);
  // $123 account: 3% = $3.69 a day (smaller than the $10 cap), 6% = $7.38 drawdown.
  assert.deepEqual([e._cro.tickets.account.limits.dailyLossUsd, e._cro.tickets.account.limits.maxDrawdownUsd].map((x) => +x.toFixed(2)), [3.69, 7.38]);
  const fsq = seen[0].find((x) => x.scope === 'slot:fsq');
  assert.equal(fsq.base, byId('fsq').budget.dailyLossUsd / 0.03, 'paper balance: its dollar daily stop is 3% of it');
  assert.ok(Math.abs(e._cro.tickets['slot:fsq'].limits.dailyLossUsd - byId('fsq').budget.dailyLossUsd) < 1e-9, 'so its daily stop in dollars is unchanged');
  assert.equal(e._cro.veto([{ scope: 'slot:fsq', equity: 0 }], T0 + 1), null, 'flat PnL (base added from the ticket): allowed');
  e.croTick(T0 + 1000); assert.equal(seen.length, 1, 'not again before 30 s');
  const bare = Object.create(Engine.prototype);
  Object.assign(bare, { env: {}, _cro: new CroGate(), _croNext: 0, _croBusy: false });
  bare.croTick(T0);
  assert.equal(bare._cro.veto([{ scope: 'slot:fsq', equity: 0 }], T0).pause, true);
});

await t('PR #164: the CRO object alerts on the real account, pauses the bot itself at flatten, and says when the engine goes silent', async () => {
  const m = new Map(), halts = [];
  let alarm = null;
  const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { halts.push(String(u)); return Response.json({ halted: { by: 'cro' } }); } }) };
  const cro = new Cro({ storage }, { CONTROL });
  const said = []; cro.say = async (x) => { said.push(x); };
  const rep = (eq, tt) => cro.report([{ scope: 'account', equity: eq, plan: 'propr-1step', capUsd: 10 }, { scope: 'slot:a', equity: 333 + (eq - 1000) / 3, base: 333, plan: 'propr-1step', session: 1 }], tt);
  await rep(1000, T0);
  assert.equal(said.length, 0, 'the first reading says nothing'); assert.ok(alarm, 'its own minute alarm runs');
  await rep(993, T0 + 60_000);   // $7 of $10 (cap under 3% of $1,000): shrink
  assert.equal(said.at(-1).level, 'warning'); assert.match(said.at(-1).text, /CRO SHRINK \(real account\)/);
  await rep(990.5, T0 + 120_000);   // 95%: flatten
  assert.equal(said.at(-1).level, 'critical'); assert.match(said.at(-1).text, /CRO FLATTEN[\s\S]*PAUSED the bot/);
  assert.equal(halts.length, 1); assert.match(halts[0], /\/halt\?by=cro/);
  assert.ok(!said.some((x) => /paper slot:a/.test(x.text) && x.level !== 'info'), 'paper scopes never WARN or CRITICAL');
  // The engine stops reporting: after 3 min the CRO says every ticket has expired, once; and when it is back.
  const real = Date.now; Date.now = () => T0 + 120_000 + TICKET_MS + 1;
  try { await cro.alarm(); await cro.alarm(); } finally { Date.now = real; }
  assert.equal(said.filter((x) => /ENGINE SILENT: no report to the CRO/.test(x.text)).length, 1);
  assert.equal(said.find((x) => /ENGINE SILENT/.test(x.text)).level, 'critical', 'PR #173: a silent engine is CRITICAL');
  await rep(990.5, T0 + 600_000);
  assert.match(said.at(-1).text, /reports again/);
  const text = describeCro(await cro.state(), null, T0 + 600_000);
  assert.match(text, /account\s+flatten/); assert.match(text, /Plan: Propr 1-Step/); assert.match(text, /account: shrink -> flatten/);
});

await t('PR #164: alert texts: real account shrink/pause WARNING, flatten CRITICAL, back INFO; paper only its flatten (INFO)', () => {
  const b = { used: 0.65, rule: 'daily loss', limits: { dailyLossUsd: 10, maxDrawdownUsd: 60, plan: 'Propr 1-Step' } };
  assert.equal(croMessage({ scope: 'account', to: 'pause', equity: 1 }, b).level, 'warning');
  assert.equal(croMessage({ scope: 'account', to: 'allow', equity: 1 }, b).level, 'info');
  assert.equal(croMessage({ scope: 'slot:x', to: 'pause', equity: 1 }, b), null);
  assert.equal(croMessage({ scope: 'slot:x', to: 'flatten', equity: 1 }, b).level, 'info');
  assert.equal(croMessage({ scope: 'account', start: true, to: 'allow' }, b), null);
});

await t('PR #175: the guardian acts once per silence, after 60 s, only when the bot is not paused', async () => {
  const mk = (halted) => {
    const m = new Map(); let alarm = null; const flags = [];
    const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
    const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { flags.push(String(u)); return Response.json({ halted: halted || /halt/.test(String(u)) ? { by: 'x' } : null }); } }) };
    const cro = new Cro({ storage }, { CONTROL, PARADEX_ACCOUNT: '0xabc', MARKET: 'BTC-USD-PERP' });
    const said = []; cro.say = async (x) => { said.push(x); };
    const cancelled = [];
    cro.px = () => ({ openOrders: async () => ({ results: cancelled.length ? [] : [{ id: 'q1', market: 'BTC-USD-PERP', type: 'LIMIT', status: 'OPEN' }] }), cancelOrder: async (id) => { cancelled.push(id); },
      market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }), positions: async () => ({ results: [] }) });
    return { cro, said, cancelled, flags };
  };
  const real = Date.now;
  try {
    const a = mk(false);
    Date.now = () => T0; await a.cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + 50_000; await a.cro.alarm();
    assert.equal(a.cancelled.length, 0, 'not before 60 s');
    Date.now = () => T0 + 61_000; await a.cro.alarm(); await a.cro.alarm();
    assert.deepEqual(a.cancelled, ['q1'], 'once per silence');
    assert.ok(a.flags.some((u) => /halt\?by=guardian/.test(u)), 'the pause flag is set');
    assert.equal(a.said.filter((x) => /GUARDIAN/.test(x.text)).length, 1); assert.equal(a.said.find((x) => /GUARDIAN/.test(x.text)).level, 'critical');
    const b = mk(true);
    Date.now = () => T0; await b.cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + 61_000; await b.cro.alarm();
    assert.equal(b.cancelled.length, 0, 'a paused bot has no live quotes: nothing touched');
  } finally { Date.now = real; }
});

await t('PR #209: a guardian try that fails is tried again at the next alarm, at most 3 times per silence', async () => {
  const mk = (failFirst) => {
    const m = new Map(); let alarm = null; const flags = [];
    const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
    let halted = false;
    const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { flags.push(String(u)); if (/halt/.test(String(u))) halted = true; return Response.json({ halted: halted ? { by: 'guardian' } : null }); } }) };
    const cro = new Cro({ storage }, { CONTROL, PARADEX_ACCOUNT: '0xabc', MARKET: 'BTC-USD-PERP' });
    const said = []; cro.say = async (x) => { said.push(x); };
    const cancelled = []; let reads = 0;
    cro.px = () => ({
      openOrders: async () => { reads++; if (reads <= failFirst) throw new Error('Paradex 503'); return { results: cancelled.length ? [] : [{ id: 'q1', market: 'BTC-USD-PERP', type: 'LIMIT', status: 'OPEN' }] }; },
      cancelOrder: async (id) => { cancelled.push(id); },
      market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }), positions: async () => ({ results: [] }) });
    return { cro, said, cancelled, m };
  };
  const real = Date.now;
  try {
    const a = mk(1);   // the first try fails on Paradex, after setting the pause flag
    Date.now = () => T0; await a.cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + 61_000; await a.cro.alarm();
    assert.equal(a.cancelled.length, 0, 'first try failed');
    Date.now = () => T0 + 81_000; await a.cro.alarm();
    assert.deepEqual(a.cancelled, ['q1'], 'the second try (20 s later) takes the quote off, even though the bot is now paused');
    Date.now = () => T0 + 101_000; await a.cro.alarm();
    assert.deepEqual(a.cancelled, ['q1'], 'then done for this silence');
    const b = mk(99);  // Paradex down the whole time
    Date.now = () => T0; await b.cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    for (let i = 0; i < 6; i++) { Date.now = () => T0 + 61_000 + i * 20_000; await b.cro.alarm(); }
    assert.equal(b.m.get('guardTries'), 3, 'at most 3 tries');
    assert.ok(b.m.get('guardedAt'), 'then it stops for this silence');
    assert.equal(b.said.filter((x) => /3 tries to take our quotes off Paradex failed/.test(x.text) && x.level === 'critical').length, 1, 'and says so once, CRITICAL');
    Date.now = () => T0 + 300_000; await b.cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0 + 300_000);
    assert.equal(b.m.get('guardTries'), undefined, 'a report gives the next silence its tries back');
  } finally { Date.now = real; }
});

await t('PR #209 (Gemini review): a try that leaves quotes open is retried WITHOUT an alert; one CRITICAL alert per silence', async () => {
  const m = new Map(); let alarm = null; let halted = false;
  const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { if (/halt/.test(String(u))) halted = true; return Response.json({ halted: halted ? { by: 'guardian' } : null }); } }) };
  const cro = new Cro({ storage }, { CONTROL, PARADEX_ACCOUNT: '0xabc', MARKET: 'BTC-USD-PERP' });
  const said = []; cro.say = async (x) => { said.push(x); };
  let cancels = 0; let open = true;
  cro.px = () => ({ openOrders: async () => ({ results: open ? [{ id: 'q1', market: 'BTC-USD-PERP', type: 'LIMIT', status: 'OPEN' }] : [] }),
    cancelOrder: async () => { cancels++; if (cancels === 1) throw new Error('Paradex 500'); open = false; },
    market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }), positions: async () => ({ results: [] }) });
  const real = Date.now;
  try {
    Date.now = () => T0; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + 61_000; await cro.alarm();
    assert.equal(said.filter((x) => /GUARDIAN/.test(x.text)).length, 0, 'try 1 left the quote open: retried quietly');
    assert.equal(m.get('guardedAt'), undefined);
    Date.now = () => T0 + 81_000; await cro.alarm();
    assert.equal(open, false, 'try 2 took it off');
    const g = said.filter((x) => /GUARDIAN/.test(x.text));
    assert.equal(g.length, 1, 'exactly one alert'); assert.equal(g[0].level, 'critical'); assert.match(g[0].text, /still open: 0/);
    Date.now = () => T0 + 101_000; await cro.alarm();
    assert.equal(said.filter((x) => /GUARDIAN/.test(x.text)).length, 1, 'nothing more for this silence');
  } finally { Date.now = real; }
});

await t('PR #209 (Gemini review): if the engine reports while a guardian try waits on Paradex, the next silence still gets its guardian', async () => {
  const m = new Map(); let alarm = null;
  const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ halted: null }) }) };
  const cro = new Cro({ storage }, { CONTROL, PARADEX_ACCOUNT: '0xabc', MARKET: 'BTC-USD-PERP' });
  cro.say = async () => {};
  const real = Date.now;
  try {
    Date.now = () => T0; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    // guard() is slow; while it waits the engine comes back and reports.
    cro.guard = async () => { await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0 + 62_000); return { halted: true, left: 0 }; };
    Date.now = () => T0 + 61_000; await cro.alarm();
    assert.equal(m.get('guardedAt'), undefined, 'no stale "already acted" mark left behind');
  } finally { Date.now = real; }
});

await t('PR #183: once per silence (after 60 s) the CRO takes one CPU profile of the silent engine, in the background', async () => {
  const m = new Map(); let alarm = null; const jobs = [];
  const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
  const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ halted: { by: 'x' }, leader: null }) }) };
  const ENGINE = { idFromName: (n) => ({ toString: () => `id:${n}` }) };
  const cro = new Cro({ storage, waitUntil: (p) => jobs.push(p) }, { CONTROL, ENGINE, MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', ENGINE_SLOT: '3' });
  cro.say = async () => {};
  const caught = []; cro.capture = async (x) => { caught.push(x); return { skipped: 'test' }; };
  const real = Date.now;
  try {
    Date.now = () => T0; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0);
    Date.now = () => T0 + 50_000; await cro.alarm(); await Promise.all(jobs);
    assert.equal(caught.length, 0, 'not before 60 s');
    Date.now = () => T0 + 61_000; await cro.alarm(); await cro.alarm(); await Promise.all(jobs);
    assert.equal(caught.length, 1, 'once per silence');
    assert.equal(caught[0].actor, 'id:BTC-USD-PERP@apac-ne~3', 'the leading engine');
    assert.ok(caught[0].silentMs >= 60_000);
    Date.now = () => T0 + 120_000; await cro.report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }], T0 + 120_000);
    Date.now = () => T0 + 190_000; await cro.alarm(); await Promise.all(jobs);
    assert.equal(caught.length, 2, 'the next silence gets its own profile');
  } finally { Date.now = real; }
});

await t('PR #205: restart guard: a new engine boot pauses a running bot and cancels left-over quotes, once; stops untouched', async () => {
  const mk = (halted) => {
    const m = new Map(); let alarm = null; const flags = []; const jobs = [];
    const storage = { get: async (k) => m.get(k), put: async (o, v) => { if (typeof o === 'string') m.set(o, v); else for (const [k, x] of Object.entries(o)) m.set(k, x); }, delete: async (k) => m.delete(k), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; } };
    const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { flags.push(String(u)); return Response.json({ halted: halted || /halt/.test(String(u)) ? { by: 'x' } : null }); } }) };
    const cro = new Cro({ storage, waitUntil: (p) => jobs.push(p) }, { CONTROL, PARADEX_ACCOUNT: '0xabc', MARKET: 'BTC-USD-PERP' });
    const said = []; cro.say = async (x) => { said.push(x); };
    const cancelled = [];
    cro.px = () => ({ openOrders: async () => ({ results: cancelled.length ? [{ id: 's1', market: 'BTC-USD-PERP', type: 'STOP_MARKET', status: 'UNTRIGGERED' }] : [{ id: 'q1', market: 'BTC-USD-PERP', type: 'LIMIT', status: 'OPEN' }, { id: 's1', market: 'BTC-USD-PERP', type: 'STOP_MARKET', status: 'UNTRIGGERED' }] }),
      cancelOrder: async (id) => { cancelled.push(id); },
      market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }), positions: async () => ({ results: [] }) });
    return { cro, said, cancelled, flags, jobs };
  };
  const rep = [{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 10 }];
  const a = mk(false);
  await a.cro.report(rep, T0, { boot: 111 });
  await a.cro.report(rep, T0 + 30_000, { boot: 111 });
  await Promise.all(a.jobs);
  assert.equal(a.cancelled.length, 0, 'the first boot the CRO sees, and the same boot again: nothing');
  await a.cro.report(rep, T0 + 45_000, { boot: 222 });   // the engine restarted
  await Promise.all(a.jobs);
  assert.deepEqual(a.cancelled, ['q1'], 'the left-over quote is cancelled, the stop loss is not');
  assert.ok(a.flags.some((u) => /halt\?by=restart/.test(u)), 'the pause flag is set first');
  const msg = a.said.find((x) => /RESTART GUARD/.test(x.text));
  assert.equal(msg.level, 'critical'); assert.match(msg.text, /15 s since its last report[\s\S]*cancelled: 1[\s\S]*Stop losses untouched/);
  await a.cro.report(rep, T0 + 75_000, { boot: 222 });
  await Promise.all(a.jobs);
  assert.equal(a.cancelled.length, 1, 'once per restart');
  const b = mk(true);
  await b.cro.report(rep, T0, { boot: 1 }); await b.cro.report(rep, T0 + 30_000, { boot: 2 }); await Promise.all(b.jobs);
  assert.equal(b.cancelled.length, 0, 'a paused bot: nothing touched');
  const c = mk(false);
  await c.cro.report(rep, T0); await c.cro.report(rep, T0 + 30_000); await Promise.all(c.jobs);
  assert.equal(c.cancelled.length, 0, 'an engine that sends no boot (before PR #205): nothing');
});

await t('PR #216: the CRO watches the engine copy (/alive on a kept stub) and records why it was replaced', async () => {
  assert.equal(resetRow({ was: null, boot: 5 }), null, 'first answer: only remembered');
  assert.equal(resetRow({ was: 5, boot: 5, pending: 'x' }), null, 'same copy after a stub error = a broken link only');
  const r = resetRow({ was: 1_000, boot: 3_601_000, pending: 'memory limit', now: 3_620_000 });
  assert.equal(r[2], 'engine_reset'); assert.equal(r[4].error, 'memory limit'); assert.equal(r[4].prevUpMs, 3_600_000);
  assert.equal(isRestartSilence({ last: 100, now: 70_000, aliveAt: 60_000, boot: 50_000 }), true, 'new copy answered: a restart');
  assert.equal(isRestartSilence({ last: 100, now: 70_000, aliveAt: 60_000, boot: 50 }), false, 'same old copy: a freeze');
  assert.equal(isRestartSilence({ last: 100, now: 99_000, aliveAt: 60_000, boot: 50_000 }), false, 'no recent answer: a freeze');
  // A fake engine namespace: copy 1, then Cloudflare resets it (the kept stub throws), then copy 2.
  let boot = 1_000, broken = false, stubs = 0, slow = false;
  const rows = [];
  const env = { ENGINE: { idFromName: (n) => ({ toString: () => n }), get: () => { stubs++; const mine = boot; return { fetch: async () => {
    if (slow) return new Promise(() => {});
    if (broken && mine !== boot) throw new Error('Durable Object exceeded its memory limit and was reset.');
    return { json: async () => ({ boot }) }; } }; } },
    BLACKBOX: 'on', DESK_RECORDER: { idFromName: () => 'bb', get: () => ({ incidents: async (r) => { rows.push(...r); } }) } };
  const cro = Object.create(Cro.prototype); cro.env = env;
  assert.equal(await cro.watchEngine(10_000), null);
  boot = 9_000; broken = true;
  assert.equal(await cro.watchEngine(30_000), null, 'the stub error alone writes nothing yet');
  const row = await cro.watchEngine(50_000);
  assert.equal(row[4].error, 'Durable Object exceeded its memory limit and was reset.');
  assert.equal(row[4].prevUpMs, 8_000); assert.equal(rows.length, 1); assert.equal(stubs, 2, 'a new stub after the broken one');
  assert.equal(await cro.watchEngine(70_000), null, 'same copy: nothing');
  assert.ok(ALIVE_WHAT);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
