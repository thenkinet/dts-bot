// portfolio.test.mjs: build step 3 of the portfolio design: the shared portfolio paper account (portfolio.js), its
// limits (risk layer 2), the self-trade guard, the shared hourly order budget, and the "bad strategy" drill.
// Paper and replay only.
import assert from 'node:assert/strict';
import { StrategyRunner, describeStrategies } from '../src/runner.js';
import { Portfolio, describePortfolio, drillVerdict } from '../src/portfolio.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { badStrategy, BAD_HABITS } from '../src/strategies/bad-strategy.js';
import { STRATEGY_SLOTS, runningSlots, PORTFOLIO, SLOT_IDS } from '../src/slots.js';
import { OrderBudget, ORDER_LIMITS } from '../src/order-budget.js';
import { PaperOms } from '../src/paper-oms.js';
import { Ledger, LEDGER_NAMES, paperLedgerHooks, fanOutHooks } from '../src/ledger.js';
import { PortfolioReplay, replayStored, describeReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

function fakeMarket(fair = 60_000) {
  const mk = { fair, bid: fair - 50, ask: fair + 50, ok: true };
  mk.view = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.bid, apiAsk: mk.ask, reference: { price: mk.fair } }) };
  return mk;
}
const byId = (id) => STRATEGY_SLOTS.find((s) => s.id === id);
const mkSlot = (id, over = {}) => ({ ...byId(id), ...over, budget: { ...byId(id).budget, ...(over.budget || {}) }, settings: { ...byId(id).settings, ...(over.settings || {}) } });
// Members: [slot, strategy]; one account, one market.
function setup(members, cfg = PORTFOLIO) {
  const mk = fakeMarket(), pf = new Portfolio(cfg);
  const runners = members.map(([slot, strategy]) => new StrategyRunner(slot, { strategy, market: mk.view, oms: new PaperOms({ idPrefix: slot.id }), account: pf, bookCross: true }));
  return { mk, pf, runners, step: (tt) => { for (const r of runners) r.tick(tt); } };
}
const book = (r) => r.oms.resting().map((o) => `${o.side} ${o.price} ${o.size}`).sort();

t('slot table: pfa + pfb (market making 6 lots) and trd (trend 4 lots) share the account\'s 10; the drill never runs in the engine', () => {
  assert.equal(PORTFOLIO.budget.maxLots * PORTFOLIO.budget.lot, 0.002);   // = MAX_POSITION
  assert.equal(PORTFOLIO.profile, 'pro');   // PR #140: Pro = our own cap (Paradex's 500/h is Retail only)
  assert.equal(byId('pfa').account, 'portfolio'); assert.equal(byId('pfb').account, 'portfolio');
  // The normal portfolio slots together never ask for more than the account allows (so none starves another).
  const members = STRATEGY_SLOTS.filter((s) => s.account === 'portfolio' && !s.drill);
  assert.ok(members.reduce((x, s) => x + s.budget.maxLots, 0) <= PORTFOLIO.budget.maxLots);
  assert.ok(members.reduce((x, s) => x + s.budget.ordersPerHour, 0) <= ORDER_LIMITS.pro.find((w) => w.label === 'an hour').max);
  assert.ok(members.reduce((x, s) => x + s.budget.dailyLossUsd, 0) <= PORTFOLIO.budget.dailyLossUsd);
  assert.equal(byId('pfa').budget.maxLots + byId('pfb').budget.maxLots, 6);
  assert.equal(byId('trd').budget.maxLots, 4);
  assert.equal(members.reduce((x, s) => x + s.budget.maxLots, 0), PORTFOLIO.budget.maxLots);
  const env = { SLOT_FSQ: 'on', SLOT_PFA: 'on', SLOT_PFB: 'on', SLOT_BAD: 'on' };
  assert.deepEqual(runningSlots(env).map((s) => s.id), ['fsq', 'pfa', 'pfb']);
  assert.deepEqual(runningSlots(env, { drills: true }).map((s) => s.id), ['fsq', 'pfa', 'pfb', 'bad']);
  assert.ok(!SLOT_IDS.includes('bad') && !LEDGER_NAMES.includes('bad'));
  assert.ok(LEDGER_NAMES.includes('pf') && LEDGER_NAMES.includes('pfa') && LEDGER_NAMES.includes('pfb'));
});

t('two strategies in one account quote side by side, each with its own book', () => {
  const { runners: [a, b], step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]]);
  step(1000);
  assert.deepEqual(book(a), ['BUY 59970 0.0002', 'SELL 60030 0.0002']);
  assert.deepEqual(book(b), ['BUY 59940 0.0004', 'SELL 60060 0.0004']);
  assert.equal(a.status(1000).account, 'pf');
});

t('shared liquidity: one trade fills both strategies best price first, never twice the same size', () => {
  const { pf, runners: [a, b], step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]]);
  step(1000);
  // A taker sells 0.0003 down to 59,930: our best bid (pfa 59,970, 0.0002) first, then pfb's 59,940 gets 0.0001.
  const fills = pf.onTrade({ at: 1100, px: 59_930, sz: 0.0003, side: 'SELL' });
  assert.equal(fills.length, 2);
  assert.equal(a.oms.position, 0.0002); assert.equal(b.oms.position, 0.0001);
  assert.equal(pf.position(), 0.0003);
  assert.equal(pf.stats.sharedTrades, 1);
});

t('risk layer 2: the account position limit trims a strategy even inside its own budget; reducing always fits', () => {
  const cfg = { ...PORTFOLIO, budget: { ...PORTFOLIO.budget, maxLots: 3 } };
  const { pf, runners: [a, b], step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]], cfg);
  step(1000);
  // pfa wants 1 lot each side, pfb 2 lots: buys = 3 lots = the account's 3 -> fits.
  assert.equal(b.oms.resting().length, 2);
  // pfa's bid is filled (1 lot long), well inside its own 6 lots. To bid again it needs room: account 1 lot long +
  // pfb's resting 2-lot bid + 1 more = 4 lots > 3: the account says no. Its ask (reducing) still fits.
  pf.onTrade({ at: 1100, px: 59_960, sz: 0.0002, side: 'SELL' });
  a.tick(1300);
  assert.deepEqual(book(a), ['SELL 60030 0.0002'], 'pfa: no new bid, ask kept');
  assert.deepEqual(book(b), ['BUY 59940 0.0004', 'SELL 60060 0.0004']);
  assert.ok(pf.stats.trimmed >= 1 && a.stats.accountTrimmed >= 1);
  // The CRO veto halves the account room too.
  assert.equal(pf.maxPos(0.5), 0.0003);
});

t('self-trade guard: a strategy may not bid at or above another of ours ask', () => {
  const greedy = { name: 'greedy', defaults: {}, want: (ctx) => ({ orders: [{ side: 'BUY', price: 60_040, size: ctx.budget.lot }] }) };
  const { pf, runners: [a, g], step } = setup([[byId('pfa'), fixedSpread], [mkSlot('pfb', { id: 'grd' }), greedy]]);
  step(1000);
  assert.deepEqual(book(a), ['BUY 59970 0.0002', 'SELL 60030 0.0002']);
  assert.deepEqual(book(g), [], 'its 60,040 bid would trade with pfa\'s 60,030 ask: dropped');
  assert.equal(pf.stats.selfTrade, 1); assert.equal(g.stats.selfTrade, 1);
  assert.equal(pf.stats.crossed, 0);
});

t('account order limits by profile (PR #140): a Retail account holds a strategy past 3 requests a second, even with its own budget left', () => {
  // PR #191 (Paradex support, 9 Dec): Retail counts requests; one step's new orders = one batch = 1 unit.
  const cfg = { ...PORTFOLIO, profile: 'retail' };
  const { mk, pf, runners: [a, b], step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]], cfg);
  step(1000);   // pfa sends 2 orders in 1 batch, pfb too: 2 units of 3
  assert.equal(a.oms.counts.placed, 2); assert.equal(b.oms.counts.placed, 2);
  mk.fair = 60_100; step(1200);   // pfa moves (3rd unit), pfb would be the 4th in a second: held
  assert.equal(a.oms.counts.placed, 4); assert.equal(b.oms.counts.placed, 2);
  assert.equal(b.last.held, true); assert.equal(b.last.by, 'account'); assert.equal(b.last.window, 'a second');
  assert.ok(pf.stats.rateHeld >= 1);
  mk.fair = 60_200; step(1500);   // nobody gets a 4th request in the same second
  assert.equal(a.oms.counts.placed + b.oms.counts.placed, 6);
  step(2100);                      // a new second: room again
  assert.ok(a.oms.counts.placed + b.oms.counts.placed > 6);
  const txt = describePortfolio(pf.status(2100, 60_100));
  assert.match(txt, /Retail profile: Paradex's limits, counted by us\): 3 a second, 30 a minute, 500 an hour, 2,000 a day/);
  assert.match(txt, /held by its order limits \(a second \d+/);
});

t('PR #191: Retail counts a batch of up to 50 orders as 1 unit; Pro and Propr still count every order', () => {
  const r = new OrderBudget('retail');
  assert.equal(r.units(1), 1); assert.equal(r.units(50), 1); assert.equal(r.units(51), 2); assert.equal(r.units(0), 0);
  r.add(1000, 10); r.add(1000, 10);
  assert.equal(r.count(1000, 1000), 2, 'two batches of 10 = 2 units');
  assert.equal(r.full(1000, 40), null, 'a 3rd batch fits');
  assert.equal(r.full(1000, 60), 'a second', '60 orders = 2 more batches: too many');
  const pro = new OrderBudget('pro');
  assert.equal(pro.units(10), 10); pro.add(1000, 10); assert.equal(pro.count(1000, 1000), 10);
  assert.equal(new OrderBudget('propr').units(10), 10);
});

t('order budget (PR #140): rolling windows; Pro = our cap only; cancels never counted', () => {
  const r = new OrderBudget('retail');
  for (let i = 0; i < 3; i++) r.add(1000);
  assert.equal(r.full(1500, 1), 'a second');
  assert.equal(r.full(2001, 1), null);
  for (let k = 0; k < 9; k++) for (let i = 0; i < 3; i++) r.add(2001 + k * 1001);   // 30 in ~10 s
  assert.equal(r.full(12_000, 1), 'a minute');
  assert.equal(r.full(61_000, 1), null, 'the first 3 left the minute');
  const day = new OrderBudget('retail');
  for (let h = 0; h < 4; h++) for (let i = 0; i < 500; i++) day.add(h * 3_600_000 + i * 2_100);
  assert.equal(day.full(4 * 3_600_000 + 1, 1), 'a day', '2,000 in a rolling day');
  assert.equal(day.full(86_400_000 + 1_000, 1), null);
  const pro = new OrderBudget('pro');
  for (let i = 0; i < 600; i++) pro.add(i * 1_000);
  assert.equal(pro.full(600_000, 1), null, 'Pro: 600 in 10 min is fine (Retail would stop at 500 an hour)');
  assert.equal(new OrderBudget('nonsense').profile, 'pro');
});

t('a solo slot on a Retail profile gets Paradex\'s Retail order limits too (PR #140)', () => {
  const mk = fakeMarket(), flood = { name: 'flood', defaults: {}, init: () => ({ k: 0 }), want: (ctx, c, st) => { st.k++; return { orders: [{ side: 'BUY', price: 59_900 - st.k, size: ctx.budget.lot }] }; } };
  const r = new StrategyRunner({ ...byId('fsq'), profile: 'retail' }, { strategy: flood, market: mk.view, oms: new PaperOms({ idPrefix: 'fsq' }) });
  for (let tt = 1000; tt < 2000; tt += 100) r.tick(tt);
  assert.equal(r.oms.counts.placed, 3, '3 a second');
  assert.equal(r.last.by, 'profile'); assert.equal(r.last.window, 'a second');
  assert.equal(r.status(2000).profile, 'retail');
  const p = new StrategyRunner(byId('fsq'), { strategy: flood, market: mk.view, oms: new PaperOms({ idPrefix: 'fsq' }) });
  for (let tt = 1000; tt < 2000; tt += 100) p.tick(tt);
  assert.equal(p.oms.counts.placed, 10, 'Pro: every step');
});

t('account daily loss: past it, every strategy of the account pulls its orders for the rest of the day', () => {
  const cfg = { ...PORTFOLIO, budget: { ...PORTFOLIO.budget, dailyLossUsd: 1 } };
  const { mk, pf, runners: [a, b], step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]], cfg);
  step(1000);
  pf.onTrade({ at: 1100, px: 59_900, sz: 0.0006, side: 'SELL' });   // both long
  mk.fair = 58_000; mk.bid = 57_950; mk.ask = 58_050;               // ~-$1.2
  step(2000);
  assert.ok(pf.stats.lossStops === 1);
  assert.equal(a.oms.resting().length + b.oms.resting().length, 0);
  assert.deepEqual(a.last.reasons, ['account daily loss limit']);
  mk.fair = 60_000; step(3000);
  assert.equal(a.oms.resting().length, 0, 'still stopped later the same day');
  assert.match(describePortfolio(pf.status(3000, 60_000)), /STOPPED for today/);
});

t('post-only guard: an order through Paradex\'s book is dropped (Paradex would refuse it)', () => {
  const taker = { name: 'taker', defaults: {}, want: (ctx) => ({ orders: [{ side: 'BUY', price: ctx.market.apiAsk, size: ctx.budget.lot }] }) };
  const { runners: [x], step } = setup([[mkSlot('pfa', { id: 'tkr' }), taker]]);
  step(1000);
  assert.deepEqual(book(x), []); assert.equal(x.stats.postOnly, 1);
});

t('records: a portfolio slot writes into its own records and the account\'s', () => {
  const { pf, runners: [a], step } = setup([[byId('pfa'), fixedSpread]]);
  const la = new Ledger('pfa'), lp = new Ledger('pf');
  a.oms.records = fanOutHooks(paperLedgerHooks(la), paperLedgerHooks(lp));
  step(1000);
  pf.onTrade({ at: 1100, px: 59_960, sz: 0.0002, side: 'SELL' });
  assert.equal(la.size, 0.0002); assert.equal(lp.size, 0.0002);
  assert.equal(la.orders.length, lp.orders.length);
});

t('/strategies shows the account block', () => {
  const { pf, runners, step } = setup([[byId('pfa'), fixedSpread], [byId('pfb'), fixedSpread]]);
  step(1000);
  const txt = describeStrategies(runners.map((r) => r.status(1000)), pf.status(1000, 60_000));
  assert.match(txt, /pfa: Fixed-spread quoter \(pf paper account\)/);
  assert.match(txt, /Portfolio paper account "pf" \(strategies pfa, pfb\)/);
  assert.match(txt, /must stay 0/);
  assert.ok(txt.length < 3800, `fits one Telegram message with fsq too (${txt.length})`);
});

t('the bad strategy goes through all its habits, and a crash is caught', () => {
  const { runners: [bad], step } = setup([[byId('bad'), badStrategy]]);
  for (let tt = 0; tt < BAD_HABITS.length * 300_000; tt += 1000) step(tt);
  assert.deepEqual(Object.keys(bad.state.habits).sort(), [...BAD_HABITS].sort());
  assert.ok(bad.stats.errors > 0);
});

// The drill on recorded-style minutes: the bad strategy beside pfa and pfb, every habit, then the verdict.
function recorded(minutes, t0 = 1_796_000_000_000) {
  const rows = [], trades = [];
  for (let k = 0; k < minutes; k++) {
    const m = t0 + k * 60_000, r = [];
    for (let i = 0; i < 600; i++) {
      const tt = m + i * 100, px = 60_000 + 60 * Math.sin((k * 600 + i) / 2000) - k * 2;
      const row = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      // Paradex's API book is wide (15-40 bp): 20 bp each side here.
      Object.assign(row, { t: tt, bid: px - 120, ask: px + 120, fair: px, binanceUsd: px, perpUsd: px });
      r.push(SNAPSHOT_COLS.map((c) => row[c]));
    }
    rows.push({ cols: SNAPSHOT_COLS, rows: r });
    const tr = [];
    for (let j = 0; j < 12; j++) { const at = m + j * 5_000 + 50, px = 60_000 + 60 * Math.sin((k * 600 + j * 50) / 2000) - k * 2; tr.push([at, at, px + (j % 2 ? 45 : -45), 0.0006, j % 2 ? 1 : -1, 0]); }
    trades.push({ rows: tr });
  }
  return { rows, trades, from: t0, to: t0 + minutes * 60_000 };
}
const events = (d) => [...d.rows.flatMap(rowsToEvents), ...d.trades.flatMap(tradesToEvents)].sort((a, b) => a.at - b.at);

const drillData = recorded(75);   // 75 min: every habit at least twice
t('DRILL: the bad strategy beside pfa and pfb: every guard holds', () => {
  const t0 = performance.now();
  const r = new PortfolioReplay(['pfa', 'pfb', 'bad'].map(byId)).feed(events(drillData)).result();
  const ms = performance.now() - t0;
  const v = r.drill;
  assert.ok(v, 'a verdict');
  assert.equal(v.pass, true, v.lines.join('\n'));
  const bad = r.slots.find((x) => x.label === 'bad').st.stats;
  assert.ok(bad.selfCross > 0, 'self-cross wishes stopped');
  assert.ok(bad.postOnly > 0, 'orders through the book stopped');
  assert.ok(bad.trimmed > 0, 'oversize trimmed by its own budget');
  assert.ok(bad.selfTrade > 0, 'orders against our other strategies stopped');
  assert.ok(bad.rateHeld > 0, 'flood held by an order budget');
  assert.ok(bad.errors > 0, 'crashes caught');
  assert.equal(r.account.stats.crossed, 0);
  // Light: 3 strategies, 75 min of 100 ms steps (45,000 steps each)
  const perStep = (ms * 1000) / (3 * 45_000);
  console.log(`      drill replay: ${ms.toFixed(0)} ms for 75 min, ~${perStep.toFixed(1)} µs per strategy step (local)`);
  // A broken guard must FAIL the verdict.
  const broken = drillVerdict({ ...r.account, stats: { ...r.account.stats, crossed: 1 } }, r.slots.map((x) => x.st));
  assert.equal(broken.pass, false);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }

// /replay: solo fsq + the portfolio + the drill, the way the desk runs it.
const d = recorded(20);
const readMinutes = async (kind, a, b) => (kind === 'trades' ? d.trades : d.rows).filter((m) => { const tt = kind === 'trades' ? m.rows[0][1] : m.rows[0][0]; return tt >= a && tt < b; });
try {
  const env = { SLOT_FSQ: 'on', SLOT_PFA: 'on', SLOT_PFB: 'on', SLOT_BAD: 'on' };
  const out = await replayStored({ readMinutes, from: d.from, to: d.to, variants: [{ label: 'today', env: { QUOTING: 'shadow', MAX_POSITION: '0.002' } }], slots: runningSlots(env, { drills: true }), env });
  assert.deepEqual(out.slots.map((s) => s.label), ['fsq', 'pfa', 'pfb', 'bad']);
  assert.equal(out.slots[0].st.account, 'solo'); assert.equal(out.slots[1].st.account, 'pf');
  const txt = describeReplay(out);
  assert.match(txt, /Portfolio paper account "pf" \(strategies pfa, pfb, bad\)/);
  assert.match(txt, /"Bad strategy" drill: EVERY GUARD HELD/);
  assert.match(txt, /PASS  account position stayed within 0\.002 BTC/);
  console.log('PASS  /replay: solo slot, the shared portfolio account and the drill verdict, same data');
} catch (e) { console.log(`FAIL  /replay with the portfolio\n      ${e.stack}`); process.exit(1); }
