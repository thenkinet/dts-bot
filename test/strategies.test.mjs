// strategies.test.mjs: the strategy plug (runner.js), the slot table (slots.js) and test strategy #1, the
// fixed-spread quoter (strategies/fixed-spread.js). PR #130, build step 1 of the portfolio design. Paper only.
import assert from 'node:assert/strict';
import { StrategyRunner, describeStrategies, cycleMs } from '../src/runner.js';
import { fixedSpread, onTick } from '../src/strategies/fixed-spread.js';
import { STRATEGY_SLOTS, runningSlots, STRATEGIES } from '../src/slots.js';
import { PaperOms } from '../src/paper-oms.js';
import { Ledger, LEDGER_NAMES, paperLedgerHooks } from '../src/ledger.js';
import { SlotReplay, replayStored, describeReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { jobSettings } from '../src/data-run.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A market we drive by hand: fair (VAMP), best bid/ask, the gate.
function fakeMarket(fair = 60_000) {
  const mk = { fair, bid: fair - 50, ask: fair + 50, ok: true };
  mk.view = {
    gate: () => (mk.ok ? { ok: true, reasons: [] } : { ok: false, reasons: ['Paradex connection stale'] }),
    snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.bid, apiAsk: mk.ask, reference: { price: mk.fair } }),
  };
  return mk;
}
const slot = (over = {}) => ({ ...STRATEGY_SLOTS[0], ...over, budget: { ...STRATEGY_SLOTS[0].budget, ...(over.budget || {}) } });
function setup(over = {}, { veto = () => null } = {}) {
  const mk = fakeMarket();
  const oms = new PaperOms({ makerFeeBps: 0.5, idPrefix: 'fsq' });
  const ledger = new Ledger('fsq');
  oms.records = paperLedgerHooks(ledger);
  const r = new StrategyRunner(slot(over), { strategy: fixedSpread, market: mk.view, oms, veto, bookCross: true });
  return { mk, oms, r, ledger };
}
const sides = (oms) => oms.resting().map((o) => `${o.side} ${o.price}`).sort();

t('slot table: fsq is test strategy #1, off unless its flag is "on"; its records have a ledger name', () => {
  assert.equal(STRATEGY_SLOTS[0].id, 'fsq');
  assert.equal(STRATEGIES[STRATEGY_SLOTS[0].strategy], fixedSpread);
  assert.deepEqual(runningSlots({}), []);
  assert.deepEqual(runningSlots({ SLOT_FSQ: 'on' }).map((s) => s.id), ['fsq']);
  assert.ok(LEDGER_NAMES.includes('fsq'));
  assert.equal(STRATEGY_SLOTS[0].budget.maxLots * STRATEGY_SLOTS[0].budget.lot, 0.002);   // never past MAX_POSITION
});

t('prices on the 0.1 tick, bid rounded down, ask up', () => {
  assert.equal(onTick(59_970.04, 0.1, 'down'), 59_970);
  assert.equal(onTick(60_029.96, 0.1, 'up'), 60_030);
  assert.equal(onTick(60_030, 0.1, 'up'), 60_030);
});

t('first step: one bid and one ask, 1 lot each, 5 bp from fair; ids carry the slot name', () => {
  const { oms, r } = setup();
  r.tick(1000);
  assert.deepEqual(sides(oms), ['BUY 59970', 'SELL 60030']);
  assert.ok(oms.resting().every((o) => o.size === 0.0002 && o.id.startsWith('fsq-')));
});

t('fair moves 1 bp: nothing changes; 3 bp: both quotes move', () => {
  const { mk, oms, r } = setup();
  r.tick(1000);
  mk.fair = 60_006; r.tick(1100);
  assert.deepEqual(sides(oms), ['BUY 59970', 'SELL 60030']);
  assert.equal(oms.counts.placed, 2);
  mk.fair = 60_018; r.tick(1200);
  assert.deepEqual(sides(oms), ['BUY 59987.9', 'SELL 60048.1']);
  assert.equal(oms.counts.placed, 4);
  assert.equal(oms.counts.cancelled, 2);
});

t('cycle time: asked every cycleMs only; kept between 100 ms and 60 s', () => {
  const { r } = setup();
  r.tick(1000); r.tick(1050); r.tick(1100);
  assert.equal(r.stats.steps, 2);
  const slow = setup({ cycleMs: 1000 }).r;
  for (let tt = 1000; tt < 3000; tt += 100) slow.tick(tt);
  assert.equal(slow.stats.steps, 2);
  assert.equal(cycleMs({ cycleMs: 10 }), 100);
  assert.equal(cycleMs({ cycleMs: 3_600_000 }), 60_000);
  assert.equal(cycleMs({}), 100);
});

t('post-only: a bid never at or above Paradex best ask', () => {
  const { mk, oms, r } = setup();
  mk.ask = 59_960; mk.bid = 59_950;
  r.tick(1000);
  assert.ok(oms.resting().find((o) => o.side === 'BUY').price < 59_960);
});

t('a trade through the bid fills it: position, fee, records with the slot ids', () => {
  const { oms, r, ledger } = setup();
  r.tick(1000);
  oms.onTrade({ at: 1100, px: 59_960, sz: 0.001, side: 'SELL' });
  assert.equal(oms.position, 0.0002);
  const out = ledger.drain(60_000, 60_000);
  assert.equal(out.fills.length, 1);
  assert.ok(String(out.fills[0][2]).startsWith('fsq-'));
  assert.equal(out.positions[0][1], 0.0002);
  r.tick(1200);   // the filled bid is wanted again: placed anew
  assert.deepEqual(sides(oms), ['BUY 59970', 'SELL 60030']);
});

t('budget: at max position no more bids, the ask still rests', () => {
  const { oms, r } = setup({ budget: { maxLots: 1 } });
  r.tick(1000);
  oms.onTrade({ at: 1100, px: 59_960, sz: 0.001, side: 'SELL' });
  r.tick(1200);
  assert.deepEqual(sides(oms), ['SELL 60030']);
  assert.ok(r.stats.trimmed >= 1);
});

t('gate closed: everything is pulled (reason pull), and it says why', () => {
  const { mk, oms, r } = setup();
  r.tick(1000);
  mk.ok = false;
  const L = r.tick(1100);
  assert.equal(oms.resting().length, 0);
  assert.equal(oms.counts.cancelBy.pull, 2);
  assert.equal(L.trading, false);
  assert.deepEqual(L.reasons, ['Paradex connection stale']);
});

t('CRO veto: pause pulls everything; size 0.5 halves the max position', () => {
  let v = { pause: true };
  const { oms, r } = setup({ budget: { maxLots: 2 } }, { veto: () => v });
  r.tick(1000);
  assert.equal(oms.resting().length, 0);
  v = { size: 0.5 };
  r.tick(1100);
  assert.equal(r.budget({ sizeMult: 0.5 }).maxPos, 0.0002);
  oms.onTrade({ at: 1150, px: 59_960, sz: 0.001, side: 'SELL' });
  r.tick(1200);
  assert.deepEqual(sides(oms), ['SELL 60030']);   // 1 lot long = the halved max
  v = { size: 2 };   // a veto can never add risk
  assert.equal(r.budget({ sizeMult: 2 }).maxPos, 0.0004);
});

t('orders per hour: past the budget the old quotes stay; a new hour frees it', () => {
  const { mk, oms, r } = setup({ budget: { ordersPerHour: 4 } });
  r.tick(1000);                       // 2 placed
  mk.fair = 60_018; r.tick(1100);     // 2 more = 4
  mk.fair = 60_036; const L = r.tick(1200);
  assert.equal(L.held, true);
  assert.equal(oms.counts.placed, 4);
  assert.equal(oms.resting().length, 2);
  r.tick(3_601_200);
  assert.equal(oms.counts.placed, 6);
});

t('daily loss limit stops the slot for the rest of the UTC day', () => {
  const { mk, oms, r } = setup({ budget: { dailyLossUsd: 0.01 } });
  r.tick(1000);
  oms.onTrade({ at: 1100, px: 59_960, sz: 0.001, side: 'SELL' });   // long 1 lot at 59,970
  mk.fair = 59_000; mk.bid = 58_950; mk.ask = 59_050;
  const L = r.tick(1200);
  assert.equal(L.trading, false);
  assert.deepEqual(L.reasons, ['daily loss limit']);
  assert.equal(oms.resting().length, 0);
  mk.fair = 60_000; mk.bid = 59_950; mk.ask = 60_050;
  assert.equal(r.tick(1300).trading, false);   // still stopped the same day
  assert.equal(r.tick(86_400_000 + 1000).trading, true);
});

t('a wish that would trade with itself is dropped whole', () => {
  const { oms, r } = setup();
  const bad = { ...fixedSpread, want: () => ({ orders: [{ side: 'BUY', price: 60_010, size: 0.0002 }, { side: 'SELL', price: 60_000, size: 0.0002 }] }) };
  r.strategy = bad;
  r.tick(1000);
  assert.equal(oms.resting().length, 0);
  assert.equal(r.stats.selfCross, 1);
});

t('a failing strategy wants nothing, the runner carries on', () => {
  const { oms, r } = setup();
  r.tick(1000);
  r.strategy = { ...fixedSpread, want: () => { throw new Error('boom'); } };
  const L = r.tick(1100);
  assert.equal(oms.resting().length, 0);
  assert.equal(L.note, 'strategy error');
});

t('same input twice, same fills (deterministic: what a replay needs)', () => {
  const run = () => {
    const { mk, oms, r } = setup();
    const out = [];
    oms.onFill = (f) => out.push(`${f.at} ${f.side} ${f.price} ${f.size}`);
    for (let i = 0; i < 300; i++) {
      const tt = 1000 + i * 100;
      mk.fair = 60_000 + 40 * Math.sin(i / 17); mk.bid = mk.fair - 20; mk.ask = mk.fair + 20;
      r.tick(tt);
      if (i % 7 === 3) oms.onTrade({ at: tt + 50, px: mk.fair + (i % 2 ? 35 : -35), sz: 0.0003, side: i % 2 ? 'BUY' : 'SELL' });
    }
    return out.join('\n');
  };
  const a = run(), b = run();
  assert.ok(a.length > 0);
  assert.equal(a, b);
});

t('/strategies text: the table and the plain-words detail', () => {
  const { oms, r } = setup();
  r.tick(1000);
  oms.onTrade({ at: 1100, px: 59_960, sz: 0.001, side: 'SELL' });
  const txt = describeStrategies([r.status(1200)]);
  assert.match(txt, /PAPER ONLY/);
  assert.match(txt, /Cycle time: asked every 100 ms/);
  assert.match(txt, /fsq: Fixed-spread quoter \(solo paper account\)/);
  assert.match(txt, /ask +60030\.0  0\.0002  5\.0 bp from fair/);
  assert.match(txt, /Position 0\.0002 BTC \(max 0\.0002\)/);
  assert.match(describeStrategies([]), /No strategy slot runs/);
});

// PR #133: replays of the strategy slots, on recorded minutes, beside the market-making rows.
function recorded(minutes = 20, t0 = 1_796_000_000_000) {
  const rows = [], trades = [];
  for (let k = 0; k < minutes; k++) {
    const m = t0 + k * 60_000, r = [];
    for (let i = 0; i < 600; i++) {
      const t = m + i * 100, px = 60_000 + 40 * Math.sin((k * 600 + i) / 900);
      const row = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(row, { t, bid: px - 20, ask: px + 20, fair: px, binanceUsd: px, perpUsd: px });
      r.push(SNAPSHOT_COLS.map((c) => row[c]));
    }
    rows.push({ cols: SNAPSHOT_COLS, rows: r });
    const tr = [];
    for (let j = 0; j < 6; j++) { const at = m + j * 10_000 + 50, px = 60_000 + 40 * Math.sin((k * 600 + j * 100) / 900); tr.push([at, at, px + (j % 2 ? 40 : -40), 0.0005, j % 2 ? 1 : -1, 0]); }
    trades.push({ rows: tr });
  }
  return { rows, trades, from: t0, to: t0 + minutes * 60_000 };
}
const events = (d) => [...d.rows.flatMap(rowsToEvents), ...d.trades.flatMap(tradesToEvents)].sort((a, b) => a.at - b.at);

t('slot replay: the fixed-spread quoter on recorded minutes gets fills, the same each time', () => {
  const d = recorded();
  const a = new SlotReplay(STRATEGY_SLOTS[0]).feed(events(d)).result();
  const b = new SlotReplay(STRATEGY_SLOTS[0]).feed(events(d)).result();
  assert.ok(a.st.counts.fills > 0, 'fills');
  assert.ok(a.st.stats.steps > 10_000);
  assert.deepEqual(a.fills.map((f) => `${f.at} ${f.side} ${f.price}`), b.fills.map((f) => `${f.at} ${f.side} ${f.price}`));
  assert.ok(Math.abs(a.st.position) <= 0.002 + 1e-12, 'never past its budget');
  assert.equal(a.label, 'fsq');
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }

// The async checks (replayStored reads minutes like the desk does).
const d = recorded(12);
const readMinutes = async (kind, a, b) => (kind === 'trades' ? d.trades : d.rows).filter((m) => { const t = kind === 'trades' ? m.rows[0][1] : m.rows[0][0]; return t >= a && t < b; });
try {
  const out = await replayStored({ readMinutes, from: d.from, to: d.to, variants: [{ label: 'today', env: { QUOTING: 'shadow', MAX_POSITION: '0.002' } }], slots: runningSlots({ SLOT_FSQ: 'on' }), env: {} });
  assert.equal(out.slots.length, 1);
  assert.ok(out.slots[0].st.counts.placed > 0);
  const txt = describeReplay(out);
  assert.match(txt, /Strategy slots \(portfolio design/);
  assert.match(txt, /fsq fixed-spread/);
  const none = await replayStored({ readMinutes, from: d.from, to: d.to, variants: [{ label: 'today', env: { QUOTING: 'shadow' } }] });
  assert.doesNotMatch(describeReplay(none), /Strategy slots/);
  assert.equal(jobSettings({ SLOT_FSQ: 'on', ADMIN_TOKEN: 'x' }).SLOT_FSQ, 'on');
  console.log('PASS  /replay: the running slots get their own rows, same data; none when no slot runs; the desk gets SLOT_ flags');
} catch (e) { console.log(`FAIL  /replay with slots\n      ${e.stack}`); process.exit(1); }

