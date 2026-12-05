// ref-skew.test.mjs: slot "qmm", the quantpylib-style market maker (our own code from its design,
// strategies/ref-skew.js): Binance fair + Paradex premium, tanh inventory skew, never ahead of Paradex's 2nd level.
import assert from 'node:assert/strict';
import { refSkew } from '../src/strategies/ref-skew.js';
import { StrategyRunner, describeStrategies } from '../src/runner.js';
import { STRATEGY_SLOTS, runningSlots } from '../src/slots.js';
import { PaperOms } from '../src/paper-oms.js';
import { LEDGER_NAMES } from '../src/ledger.js';
import { marketSnapshot } from '../src/market-view.js';
import { PortfolioReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const LOT = 0.0002, MIN = 60_000;
const qmm = STRATEGY_SLOTS.find((s) => s.id === 'qmm');
const cfg = (x = {}) => ({ ...refSkew.defaults, ...qmm.settings, ...x });
// One call of the strategy. Paradex book: best 59,990 / 60,010, 2nd level 59,980 / 60,020 unless given.
const ask1 = ({ ref = 60_000, vamp = 60_000, pos = 0, bid = 59_990, ask = 60_010, bid2 = 59_980, ask2 = 60_020, st = refSkew.init(), c = cfg(), tt = 0 } = {}) => {
  const market = marketSnapshot({ reference: { price: ref, src: 'perp' }, apiVamp: vamp, apiBid: bid, apiAsk: ask, apiBid2: bid2, apiAsk2: ask2 });
  const w = refSkew.want({ t: tt, market, budget: { lot: LOT }, own: { position: pos, pendingTakes: 0 } }, c, st);
  return { w, st, bid: w.orders[0]?.price, ask: w.orders[1]?.price };
};

t('slot table: qmm alone (solo), on by its flag, 1-lot orders, max 2 lots; records named', () => {
  assert.equal(qmm.account, 'solo');
  assert.equal(qmm.budget.maxLots, 2);
  assert.deepEqual(runningSlots({ SLOT_QMM: 'on' }).map((s) => s.id), ['qmm']);
  assert.ok(LEDGER_NAMES.includes('qmm'));
});

t('flat, wide 2nd level: 6 bp each side of the fair price, on the 0.1 tick', () => {
  const r = ask1({ bid2: null, ask2: null, bid: null, ask: null });   // no book: no cap
  assert.equal(r.bid, 59_964); assert.equal(r.ask, 60_036);
  assert.equal(r.w.orders[0].size, LOT);
});

t('fair = Binance moved by Paradex premium, smoothed: a Binance jump moves quotes at once, the premium slowly', () => {
  const c = cfg({ behindLevel2: false });
  const st = refSkew.init();
  ask1({ ref: 60_000, vamp: 60_030, st, c, bid: null, ask: null, tt: 0 });   // premium 5 bp
  assert.ok(Math.abs(st.fair - 60_030) < 1e-6);
  const r = ask1({ ref: 60_060, vamp: 60_030, st, c, bid: null, ask: null, tt: 1000 });   // Binance +60, Paradex unchanged
  assert.ok(st.fair > 60_085 && st.fair < 60_091, `fair ${st.fair}`);   // ~ 60,060 x (1 + ~5 bp), premium barely moved in 1 s
  assert.ok(r.bid > 60_040);
});

t('inventory skew: long -> both prices lower, short -> higher, never more than 4 bp', () => {
  const far = { bid: null, ask: null, bid2: null, ask2: null };
  const flat = ask1(far), long1 = ask1({ ...far, pos: LOT }), long9 = ask1({ ...far, pos: 9 * LOT }), short1 = ask1({ ...far, pos: -LOT });
  assert.ok(long1.bid < flat.bid && long1.ask < flat.ask);
  assert.ok(short1.bid > flat.bid && short1.ask > flat.ask);
  assert.ok(Math.abs(long1.st.skewBps - 4 * Math.tanh(1)) < 1e-9);
  assert.ok(long9.st.skewBps < 4 && long9.st.skewBps > 3.99);
});

t('never ahead of the 2nd level; without one (replay rows), never ahead of the best price', () => {
  const r = ask1({ bid: 59_999, ask: 60_001, bid2: 59_950, ask2: 60_050 });   // fair ± 6 bp would be 59,964 / 60,036
  assert.equal(r.bid, 59_950); assert.equal(r.ask, 60_050);
  const n = ask1({ bid: 59_970, ask: 60_030, bid2: null, ask2: null });
  assert.equal(n.bid, 59_964); assert.equal(n.ask, 60_036);   // already behind the best
  const s = ask1({ bid: 59_960, ask: 60_040, bid2: null, ask2: null });
  assert.equal(s.bid, 59_960); assert.equal(s.ask, 60_040);
  const odd = ask1({ bid: 59_960, ask: 60_040, bid2: 59_961, ask2: 60_039 });   // stale 2nd level ahead of a fresher best: ignored
  assert.equal(odd.bid, 59_960); assert.equal(odd.ask, 60_040);
});

t('keeps its prices for moves under 2 bp; requotes past them', () => {
  const st = refSkew.init(), far = { bid: null, ask: null, bid2: null, ask2: null };
  const a = ask1({ ...far, st, tt: 0 });
  const b = ask1({ ...far, st, ref: 60_006, tt: 100 });   // +1 bp
  assert.equal(b.bid, a.bid); assert.equal(st.requotes, 0);
  const c = ask1({ ...far, st, ref: 60_018, tt: 200 });   // +3 bp
  assert.ok(c.bid > a.bid); assert.equal(st.requotes, 1);
});

t('no Binance or no Paradex fair yet: no orders, says why', () => {
  assert.equal(ask1({ ref: null }).w.orders.length, 0);
  assert.match(ask1({ vamp: null }).w.note, /waiting/);
});

t('runner: qmm quotes post-only, keeps within 2 lots', () => {
  const mk = { ref: 60_000 };
  const market = { gate: () => ({ ok: true, reasons: [] }),
    snapshot: () => marketSnapshot({ reference: { price: mk.ref, src: 'perp' }, apiVamp: mk.ref, apiBid: mk.ref - 120, apiAsk: mk.ref + 120, apiBid2: mk.ref - 150, apiAsk2: mk.ref + 150 }) };
  const r = new StrategyRunner(qmm, { strategy: refSkew, market, oms: new PaperOms({ idPrefix: 'qmm' }) });
  for (let i = 0; i < 50; i++) r.tick(i * 100);
  const rest = r.oms.resting();
  assert.equal(rest.length, 2);
  assert.ok(rest.every((o) => (o.side === 'BUY' ? o.price <= 59_850 : o.price >= 60_150)));
});

// Replay: qmm alone over a choppy recording: it trades, stays within 2 lots, leans against its position.
t('replay: qmm over 2 h: fills both ways, position within 2 lots, shown in /strategies', () => {
  const t0 = 1_796_000_000_000, rows = [], trades = [];
  for (let k = 0; k < 120; k++) {
    const m = t0 + k * MIN, r = [], tr = [];
    for (let i = 0; i < 600; i += 2) {
      const tt = m + i * 100, px = 60_000 + 30 * Math.sin((k * 600 + i) / 900);
      const row = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(row, { t: tt, bid: px - 30, ask: px + 30, fair: px, binanceUsd: px, perpUsd: px });
      r.push(SNAPSHOT_COLS.map((c) => row[c]));
    }
    for (let j = 0; j < 6; j++) { const at = m + j * 10_000 + 50, px = 60_000 + 30 * Math.sin((k * 600 + j * 100) / 900); tr.push([at, at, px + (j % 2 ? 45 : -45), 0.0004, j % 2 ? 1 : -1, 0]); }
    rows.push({ cols: SNAPSHOT_COLS, rows: r }); trades.push({ rows: tr });
  }
  const ev = [...rows.flatMap(rowsToEvents), ...trades.flatMap(tradesToEvents)].sort((a, b) => a.at - b.at);
  const res = new PortfolioReplay([qmm]).feed(ev).result();
  const st = res.slots.find((x) => x.label === 'qmm').st;
  assert.ok(st.counts.fills >= 4, `fills ${st.counts.fills}`);
  assert.ok(st.stats.maxAbsPos <= 2 * LOT + 1e-12);
  assert.match(describeStrategies(res.slots.map((x) => x.st), res.account), /qmm: Reference \+ skew quoter/);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
