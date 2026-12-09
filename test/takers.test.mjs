// takers.test.mjs: build step 4 of the portfolio design: taker orders (IOC with a price limit) in the paper order book
// and paper exchange, the "take now" wish in the runner, test strategy #2 (one-shot taker) and #3 (TWAP, twap.js).
// Paper only.
import assert from 'node:assert/strict';
import { StrategyRunner, describeStrategies } from '../src/runner.js';
import { Portfolio } from '../src/portfolio.js';
import { oneShotTaker } from '../src/strategies/one-shot-taker.js';
import { twapStrategy } from '../src/strategies/twap.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { twapWanted, catchUp } from '../src/twap.js';
import { STRATEGY_SLOTS, runningSlots, PORTFOLIO } from '../src/slots.js';
import { PaperOms } from '../src/paper-oms.js';
import { PROFILE_DELAYS } from '../src/order-budget.js';
import { Ledger, LEDGER_NAMES, paperLedgerHooks } from '../src/ledger.js';
import { SlotReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const LOT = 0.0002;

function fakeMarket(fair = 60_000) {
  const mk = { fair, bid: fair - 30, ask: fair + 30 };
  mk.view = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.bid, apiAsk: mk.ask, reference: { price: mk.fair } }) };
  return mk;
}
const byId = (id) => STRATEGY_SLOTS.find((s) => s.id === id);
const take = (side, size, limitBps = 10) => ({ name: 'take-once', defaults: {}, init: () => ({ done: false }),
  want: (ctx, cfg, st) => { if (st.done) return { orders: [] }; st.done = true; return { orders: [], take: [{ side, size, limitBps }] }; } });
function setup(strategy, slot = byId('tkr'), { account = null } = {}) {
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: slot.id }), ledger = new Ledger(slot.id);
  oms.records = paperLedgerHooks(ledger);
  const r = new StrategyRunner(slot, { strategy, market: mk.view, oms, account });
  return { mk, oms, r, ledger };
}

t('slot table: tkr (#2) and twp (#3), solo, on by their flags; records named', () => {
  assert.deepEqual(runningSlots({ SLOT_TKR: 'on', SLOT_TWP: 'on' }).map((s) => s.id), ['tkr', 'twp']);
  assert.ok(LEDGER_NAMES.includes('tkr') && LEDGER_NAMES.includes('twp'));
  assert.ok(byId('twp').budget.maxLots >= byId('twp').settings.targetLots);
});

t('a taker order fills at Paradex\'s best price after the 14 ms delay, with the taker fee; records say IOC / TAKER', () => {
  const { mk, oms, r, ledger } = setup(take('BUY', LOT));
  r.tick(1000);
  assert.equal(oms.takes.length, 1); assert.equal(oms.position, 0, 'not yet at Paradex');
  mk.ask = 60_020; r.tick(1100);   // reaches Paradex: ask 60,020 within 10 bp of 60,000 (limit 60,060)
  assert.equal(oms.position, LOT);
  assert.equal(oms.fills.at(-1).price, 60_020);
  assert.equal(oms.fills.at(-1).liquidity, 'TAKER');
  assert.ok(Math.abs(oms.fees - (LOT * 60_020 * 4.5) / 10_000) < 1e-12, '4.5 bp Pro taker fee');
  assert.equal(oms.counts.takesFilled, 1);
  const rec = ledger.drain(2000, 60_000);
  assert.equal(rec.fills[0][7], 'TAKER');
  assert.ok(rec.orders.some((o) => o[8].startsWith('IOC')));
  assert.equal(rec.orders.at(-1)[9], 'FILLED');
  assert.equal(rec.open.length, 0);
});

t('Retail profile: taker orders pay 0 (Paradex: Retail 0%), Pro 4.5 bp (PR #140)', () => {
  const r = setup(take('BUY', LOT), { ...byId('tkr'), profile: 'retail' });
  r.r.tick(1000); r.r.tick(1400);   // PR #144: a Retail order reaches Paradex ~315 ms after it is sent
  assert.equal(r.oms.position, LOT); assert.equal(r.oms.fees, 0);
  const pf = new Portfolio({ ...PORTFOLIO, profile: 'retail' }), mk = fakeMarket();
  const k = new StrategyRunner({ ...byId('tkr'), account: 'portfolio' }, { strategy: take('BUY', LOT), market: mk.view, oms: new PaperOms({ idPrefix: 'tkr' }), account: pf });
  assert.equal(k.oms.takerFeeBps, 0); assert.equal(k.oms.makerFeeBps, 0);
  const pro = setup(take('BUY', LOT)).oms;
  assert.equal(pro.takerFeeBps, 4.5); assert.equal(pro.makerFeeBps, 0.5);   // Paradex fee page: Pro 0 tier
});

t('PR #144: a Retail-profile account waits the ~315 ms speed bump; cancels and Pro stay fast', () => {
  const ret = setup(take('BUY', LOT), { ...byId('tkr'), profile: 'retail' });
  assert.deepEqual([ret.oms.exchange.ackMs, ret.oms.exchange.cancelMs], [PROFILE_DELAYS.retail.ackMs, PROFILE_DELAYS.retail.cancelMs]);
  assert.equal(PROFILE_DELAYS.retail.ackMs, 315); assert.equal(PROFILE_DELAYS.retail.cancelMs, 11); assert.equal(PROFILE_DELAYS.retail.minLifeMs, 300);   // PR #191
  ret.r.tick(1000);
  ret.mk.ask = 60_020; ret.r.tick(1300);
  assert.equal(ret.oms.position, 0, '300 ms after it was sent: still in the speed bump');
  ret.mk.ask = 60_040; ret.r.tick(1315);
  assert.equal(ret.oms.position, LOT);
  assert.equal(ret.oms.fills.at(-1).price, 60_040, 'fills at the price Paradex shows when it arrives, after the bump');
  // A resting Retail order: in the book only 315 ms after it is sent; a cancel lands 11 ms after.
  const q = setup(fixedSpread, { ...byId('fsq'), profile: 'retail' });
  q.r.tick(5000);
  const o = q.oms.resting()[0];
  assert.equal(o.liveAt - o.sentAt, 315);
  q.oms.cancel(o.id, 6000);
  assert.equal(q.oms.orders.get(o.id).cancelAt, 6011);
  // Pro keeps the measured 14 / 11 ms.
  const pro = setup(take('BUY', LOT)).oms;
  assert.deepEqual([pro.exchange.ackMs, pro.exchange.cancelMs], [14, 11]);
  // In the shared account the ACCOUNT's profile counts: a slot marked retail in a Pro account stays Pro (fees and delays).
  const pf = new Portfolio({ ...PORTFOLIO, profile: 'pro' }), mk = fakeMarket();
  const k = new StrategyRunner({ ...byId('tkr'), account: 'portfolio', profile: 'retail' }, { strategy: take('BUY', LOT), market: mk.view, oms: new PaperOms({ idPrefix: 'tkr' }), account: pf });
  assert.equal(k.oms.takerFeeBps, 4.5); assert.equal(k.oms.exchange.ackMs, 14);
  const pr = new Portfolio({ ...PORTFOLIO, profile: 'retail' });
  const k2 = new StrategyRunner({ ...byId('pfa') }, { strategy: fixedSpread, market: mk.view, oms: new PaperOms({ idPrefix: 'pfa' }), account: pr });
  assert.equal(k2.oms.exchange.ackMs, 315);
  // /strategies says it.
  assert.match(describeStrategies([ret.r.status(2000)]), /Paper delays \(retail profile, measured\): an order rests 315 ms after it is sent, a cancel lands after 11 ms/);
});

t('IOC: past its price limit nothing fills, and the order is gone', () => {
  const { mk, oms, r, ledger } = setup(take('BUY', LOT, 5));
  r.tick(1000);
  mk.ask = 60_100; r.tick(1100);   // limit 5 bp beyond the ask when sent (60,030) = 60,060 < ask now
  assert.equal(oms.position, 0); assert.equal(oms.takes.length, 0); assert.equal(oms.counts.takesMissed, 1);
  assert.equal(ledger.drain(2000, 60_000).orders.at(-1)[9], 'IOC_NOT_FILLED');
});

t('budget: a take past max position is dropped; taker orders on their way count as position', () => {
  const big = setup(take('BUY', 3 * LOT));   // tkr max 2 lots
  big.r.tick(1000);
  assert.equal(big.oms.takes.length, 0); assert.equal(big.r.stats.trimmed, 1);
  const two = { name: 'two', defaults: {}, want: () => ({ orders: [], take: [{ side: 'BUY', size: 2 * LOT }] }) };
  const s = setup(two);
  s.r.tick(1000); s.r.tick(2000);   // the second wish comes before the first has filled? (cycle 1 s, delay 14 ms: filled)
  assert.equal(s.oms.position, 2 * LOT);
  s.r.tick(3000); s.r.tick(4000);
  assert.equal(s.oms.position, 2 * LOT, 'never past 2 lots');
  assert.ok(s.r.stats.trimmed >= 1);
});

t('takes count in the hourly order budget', () => {
  const many = { name: 'many', defaults: {}, want: () => ({ orders: [], take: [{ side: 'BUY', size: LOT }, { side: 'SELL', size: LOT }] }) };
  const { r, oms } = setup(many, { ...byId('tkr'), budget: { ...byId('tkr').budget, ordersPerHour: 5 } });
  for (let tt = 1000; tt < 20_000; tt += 1000) r.tick(tt);
  assert.ok(oms.counts.takes <= 5); assert.ok(r.stats.rateHeld > 0);
});

t('one-shot taker: one shot per hour; closes its position, else buys / sells in turn', () => {
  const { mk, oms, r } = setup(oneShotTaker);
  const H = 3_600_000;
  for (let tt = 0; tt < 4 * H; tt += 1000) { if (tt % 60_000 === 0) mk.fair = 60_000 + (tt / H) * 10; r.tick(tt); }
  assert.equal(oms.counts.takes, 4);
  // hour 0 even: buy 1 lot; hour 1: close (sell); hour 2 even: buy; hour 3: close
  assert.deepEqual(oms.fills.map((f) => f.side), ['BUY', 'SELL', 'BUY', 'SELL']);
  assert.equal(oms.position, 0);
  assert.equal(oms.counts.placed, 0, 'never rests an order');
});

t('TWAP helper: even slices on the lot grid, never ahead of schedule, goal at the last slice', () => {
  const p = (t) => twapWanted({ start: 0, goal: 4 * LOT, from: 0, durationMs: 800, slices: 8, t, lot: LOT });
  assert.deepEqual([0, 100, 199, 200, 400, 699, 700, 5000].map(p), [0, 0.0002, 0.0002, 0.0002, 0.0004, 0.0006, 0.0008, 0.0008]);
  const back = (t) => twapWanted({ start: 4 * LOT, goal: -4 * LOT, from: 0, durationMs: 800, slices: 8, t, lot: LOT });
  assert.deepEqual([0, 100, 700].map(back), [0.0006, 0.0004, -0.0008]);
  assert.deepEqual(catchUp(0.0006, 0.0002, 0.0002, LOT), { side: 'BUY', size: 0.0002 });
  assert.equal(catchUp(0.0004, 0.0002, 0.0002, LOT), null);
  assert.deepEqual(catchUp(-0.0004, 0, 0, LOT), { side: 'SELL', size: 0.0004 });
});

t('TWAP strategy: flat -> +4 -> flat -> -4 lots, 8 slices in 30 min; a missed slice is caught up', () => {
  const { mk, oms, r } = setup(twapStrategy, byId('twp'));
  const H = 3_600_000, pos = [];
  for (let tt = 0; tt < 4 * H; tt += 1000) {
    // 7 min in which the ask jumps every second: a slice sent at 60,030 (limit 60,090) arrives at 60,200 and misses
    mk.ask = tt >= 5 * 60_000 && tt < 12 * 60_000 && (tt / 1000) % 2 === 0 ? 60_200 : 60_030;
    r.tick(tt);
    if (tt % (15 * 60_000) === 0) pos.push(oms.position);
  }
  assert.equal(pos[2], 4 * LOT, 'at +4 lots by 30 min');
  assert.equal(pos[4], 4 * LOT, 'hour 2 starts at +4 lots');
  assert.equal(pos[6], 0, 'flat again 30 min into hour 2');
  assert.equal(pos[10], -4 * LOT, 'at -4 lots in hour 3');
  assert.equal(oms.position, 0);
  assert.ok(oms.counts.takesMissed > 0, 'some slices missed (ask beyond the limit)');
  assert.ok(Math.abs(r.stats.maxAbsPos) <= byId('twp').budget.maxLots * LOT + 1e-12);
  const txt = describeStrategies([r.status(4 * H)]);
  assert.match(txt, /Taker orders: \d+ sent, \d+ filled, \d+ found no price within their limit/);
});

t('portfolio: a taker\'s price limit stays short of our other strategies\' orders (self-trade guard)', () => {
  const mk = fakeMarket(), pf = new Portfolio(PORTFOLIO);
  mk.ask = 60_200; mk.bid = 59_800;   // wide Paradex book: our quoter's ask (60,030) is the best ask
  const q = new StrategyRunner(byId('pfa'), { strategy: fixedSpread, market: mk.view, oms: new PaperOms({ idPrefix: 'pfa' }), account: pf });
  const k = new StrategyRunner({ ...byId('tkr'), account: 'portfolio' }, { strategy: take('BUY', LOT, 50), market: mk.view, oms: new PaperOms({ idPrefix: 'tkr' }), account: pf });
  q.tick(1000); k.tick(1000);
  assert.equal(k.oms.takes[0].limitPx, 60_029.9, 'buy limit just below our own ask at 60,030');
  assert.equal(pf.stats.selfTrade, 1);
  q.tick(1100); k.tick(1100);
  assert.equal(k.oms.position, 0, 'Paradex\'s ask 60,200 is past the capped limit: no fill, and never against pfa');
});

// Replay: both takers on recorded-style minutes, the same each time.
function recorded(minutes, t0 = 1_796_000_000_000) {
  const rows = [], trades = [];
  for (let k = 0; k < minutes; k++) {
    const m = t0 + k * 60_000, r = [];
    for (let i = 0; i < 600; i += 5) {
      const tt = m + i * 100, px = 60_000 + 50 * Math.sin((k * 600 + i) / 3000);
      const row = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(row, { t: tt, bid: px - 30, ask: px + 30, fair: px, binanceUsd: px, perpUsd: px });
      r.push(SNAPSHOT_COLS.map((c) => row[c]));
    }
    rows.push({ cols: SNAPSHOT_COLS, rows: r });
    trades.push({ rows: [] });
  }
  return { rows, trades };
}
const events = (d) => [...d.rows.flatMap(rowsToEvents), ...d.trades.flatMap(tradesToEvents)].sort((a, b) => a.at - b.at);
t('replay: tkr and twp on recorded minutes trade as planned, the same each time', () => {
  const d = recorded(130);
  const a = new SlotReplay(byId('twp')).feed(events(d)).result(), b = new SlotReplay(byId('twp')).feed(events(d)).result();
  assert.ok(a.st.counts.takesFilled >= 8);
  assert.deepEqual(a.fills.map((f) => `${f.at} ${f.price}`), b.fills.map((f) => `${f.at} ${f.price}`));
  const k = new SlotReplay(byId('tkr')).feed(events(d)).result();
  assert.ok(k.st.counts.takes >= 2 && k.st.counts.takes <= 4);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
