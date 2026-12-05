// trend.test.mjs: build step 5 of the portfolio design: test strategy #4, the simple trend follower
// (strategies/trend-ema.js), beside the quoters in the shared portfolio account, and the "expire maker" self-trade
// rule (portfolio.js). Paper only.
import assert from 'node:assert/strict';
import { StrategyRunner, describeStrategies } from '../src/runner.js';
import { Portfolio, describePortfolio } from '../src/portfolio.js';
import { trendEma } from '../src/strategies/trend-ema.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { STRATEGY_SLOTS, runningSlots, PORTFOLIO } from '../src/slots.js';
import { PaperOms } from '../src/paper-oms.js';
import { Ledger, LEDGER_NAMES, paperLedgerHooks } from '../src/ledger.js';
import { PortfolioReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { Indicators } from '../src/indicators.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const LOT = 0.0002, MIN = 60_000;
const byId = (id) => STRATEGY_SLOTS.find((s) => s.id === id);

// A market whose Binance reference we drive; Paradex's book 20 bp wide around it.
function fakeMarket(ref = 60_000) {
  const mk = { ref, half: 120 };
  mk.view = { gate: () => ({ ok: true, reasons: [] }),
    snapshot: () => ({ apiVamp: mk.ref, apiBid: mk.ref - mk.half, apiAsk: mk.ref + mk.half, reference: { price: mk.ref, src: 'perp' } }) };
  return mk;
}

t('slot table: trd (#4) in the portfolio account beside pfa and pfb, on by its flag; records named', () => {
  assert.equal(byId('trd').account, 'portfolio');
  assert.deepEqual(runningSlots({ SLOT_PFA: 'on', SLOT_PFB: 'on', SLOT_TRD: 'on' }).map((s) => s.id), ['pfa', 'pfb', 'trd']);
  assert.ok(LEDGER_NAMES.includes('trd'));
});

t('warms up for 20 minute closes, then follows: up-trend -> long 4 lots in 5 slices, gap closes -> flat, down-trend -> short', () => {
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: 'trd' }), ind = new Indicators();
  const r = new StrategyRunner({ ...byId('trd'), account: 'solo' }, { strategy: trendEma, market: mk.view, oms, ind });
  const at = {};
  let tt = 0;
  // PR #148: the shared indicators are fed before the slot's tick, as the engine does.
  const run = (minutes, slope) => { for (let i = 0; i < minutes * 60; i++, tt += 1000) { mk.ref += slope / 60; ind.onRef(tt, mk.ref); r.tick(tt); } };
  run(21, 0);                       // flat market, warm-up
  at.warm = { trading: r.last?.note, pos: oms.position };
  run(15, 6);                       // +6 USD a minute (~1 bp/min): fast average pulls 3 bp above the slow
  at.up = { pos: oms.position, side: r.state.side };
  run(40, 0);                       // flat again: the gap shrinks under 1 bp
  at.flat = { pos: oms.position, side: r.state.side };
  run(25, -6);
  at.down = { pos: oms.position, side: r.state.side };
  assert.equal(at.warm.pos, 0); assert.match(r.status(tt).last.note, /fast .* vs slow/);
  assert.deepEqual(at.up, { pos: 4 * LOT, side: 1 });
  assert.deepEqual(at.flat, { pos: 0, side: 0 });
  assert.deepEqual(at.down, { pos: -4 * LOT, side: -1 });
  assert.equal(oms.counts.placed, 0, 'never rests an order');
  assert.ok(oms.counts.takesFilled >= 12);
  assert.ok(r.state.flips >= 3);
});

t('note before the warm-up ends says so', () => {
  const mk = fakeMarket(), ind = new Indicators(), r = new StrategyRunner({ ...byId('trd'), account: 'solo' }, { strategy: trendEma, market: mk.view, oms: new PaperOms(), ind });
  for (let tt = 0; tt < 3 * MIN; tt += 1000) { ind.onRef(tt, mk.ref); r.tick(tt); }
  assert.match(r.last.note, /warming up: 2 of 20 minute closes/);
});

t('beside our quoter: a trend buy expires our own ask in its way first (never trades with us), then fills at Paradex', () => {
  const mk = fakeMarket(), pf = new Portfolio(PORTFOLIO);
  const q = new StrategyRunner(byId('pfa'), { strategy: fixedSpread, market: mk.view, oms: new PaperOms({ idPrefix: 'pfa' }), account: pf });
  const buyNow = { name: 'buy-now', defaults: {}, init: () => ({ done: false }),
    want: (ctx, c, st) => { if (st.done) return { orders: [] }; st.done = true; return { orders: [], take: [{ side: 'BUY', size: LOT, limitBps: 25, stp: 'expire-maker' }] }; } };
  const k = new StrategyRunner({ ...byId('trd') }, { strategy: buyNow, market: mk.view, oms: new PaperOms({ idPrefix: 'trd' }), account: pf });
  const lq = new Ledger('pfa'); q.oms.records = paperLedgerHooks(lq);
  q.tick(1000);
  assert.deepEqual(q.oms.resting().map((o) => `${o.side} ${o.price}`).sort(), ['BUY 59970', 'SELL 60030']);
  k.tick(1000);   // limit 60,270.3 reaches our ask 60,030: it is expired, the take goes on
  assert.equal(q.oms.resting().filter((o) => o.side === 'SELL').length, 0, 'our ask expired');
  assert.equal(pf.stats.stpExpired, 1); assert.equal(k.stats.stpExpired, 1);
  assert.equal(k.oms.takes[0].limitPx, 60_270.3, 'limit 25 bp beyond Paradex\'s ask 60,120, kept (not capped below our ask)');
  k.tick(1100);   // at Paradex: fills at Paradex's ask 60,120 (within 25 bp)
  assert.equal(k.oms.position, LOT); assert.equal(k.oms.fills[0].price, 60_120);
  assert.equal(q.oms.position, 0, 'our quoter did not trade with it');
  q.oms.sweep(1100);
  assert.ok(lq.drain(2000, 60_000).orders.some((o) => o[9] === 'SELF_TRADE_PREVENTION'));
  assert.match(describePortfolio(pf.status(2000, 60_000)), /Our orders expired so another of our strategies' taker order would not trade with them: 1/);
});

t('without expire-maker the old rule stays: the limit is kept short of our own ask', () => {
  const mk = fakeMarket(), pf = new Portfolio(PORTFOLIO);
  const q = new StrategyRunner(byId('pfa'), { strategy: fixedSpread, market: mk.view, oms: new PaperOms({ idPrefix: 'pfa' }), account: pf });
  const buyNow = { name: 'buy-now', defaults: {}, init: () => ({ done: false }), want: (ctx, c, st) => { if (st.done) return { orders: [] }; st.done = true; return { orders: [], take: [{ side: 'BUY', size: LOT, limitBps: 25 }] }; } };
  const k = new StrategyRunner({ ...byId('trd') }, { strategy: buyNow, market: mk.view, oms: new PaperOms({ idPrefix: 'trd' }), account: pf });
  q.tick(1000); k.tick(1000);
  assert.equal(k.oms.takes[0].limitPx, 60_029.9);
  assert.equal(q.oms.resting().length, 2);
});

// Replay: trend + quoters in one account over a trending recording; every account limit holds, never crossed.
function recorded(minutes, t0 = 1_796_000_000_000) {
  const rows = [], trades = [];
  for (let k = 0; k < minutes; k++) {
    const m = t0 + k * MIN, r = [], tr = [];
    for (let i = 0; i < 600; i += 2) {
      const tt = m + i * 100, px = 60_000 + 250 * Math.sin((k * 600 + i) / 20_000) + 3 * Math.sin(i / 30);
      const row = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(row, { t: tt, bid: px - 120, ask: px + 120, fair: px, binanceUsd: px, perpUsd: px });
      r.push(SNAPSHOT_COLS.map((c) => row[c]));
    }
    for (let j = 0; j < 6; j++) { const at = m + j * 10_000 + 50, px = 60_000 + 250 * Math.sin((k * 600 + j * 100) / 20_000); tr.push([at, at, px + (j % 2 ? 40 : -40), 0.0004, j % 2 ? 1 : -1, 0]); }
    rows.push({ cols: SNAPSHOT_COLS, rows: r }); trades.push({ rows: tr });
  }
  return { rows, trades };
}
t('replay: trend beside the quoters in one account over 4 h: it trades both ways; limits hold; our orders never cross', () => {
  const d = recorded(240), ev = [...d.rows.flatMap(rowsToEvents), ...d.trades.flatMap(tradesToEvents)].sort((a, b) => a.at - b.at);
  const r = new PortfolioReplay(['pfa', 'pfb', 'trd'].map(byId)).feed(ev).result();
  const trd = r.slots.find((x) => x.label === 'trd').st;
  assert.ok(trd.counts.takesFilled >= 8, `trend traded (${trd.counts.takesFilled})`);
  assert.ok(trd.stats.maxAbsPos <= 4 * LOT + 1e-12);
  assert.ok(r.account.stats.maxAbsPos <= 10 * LOT + 1e-12);
  assert.equal(r.account.stats.crossed, 0);
  assert.match(describeStrategies(r.slots.map((x) => x.st), r.account), /trd: Trend follower \(EMA\) \(pf paper account\)/);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
