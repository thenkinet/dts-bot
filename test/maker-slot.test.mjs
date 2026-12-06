// maker-slot.test.mjs: the market maker as a slot family (strategies/maker-slot.js, quantpylib review item 7).
// The key check: a maker slot on /replay gives exactly the same fills and PnL as the matching paper book's row.
import assert from 'node:assert/strict';
import { STRATEGY_SLOTS, SLOT_IDS, runningSlots, STRATEGIES } from '../src/slots.js';
import { PAPER_BOOKS } from '../src/books.js';
import { QuoteReplay, SlotReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { StrategyRunner, attachRunner } from '../src/runner.js';
import { PaperOms } from '../src/paper-oms.js';
import { Portfolio } from '../src/portfolio.js';
import { fakeStore } from './bench-replay.mjs';
import { BASE_ENV } from './quote-replay.mjs';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

const slot = (id) => STRATEGY_SLOTS.find((s) => s.id === id);
async function events(hours = 1) {
  const s = fakeStore(hours);
  const rows = await s.readMinutes('rows', s.from, s.to), trades = await s.readMinutes('trades', s.from, s.to);
  const ev = [];
  for (let i = 0; i < rows.length; i++) ev.push(...rowsToEvents(rows[i]), ...tradesToEvents(trades[i] || { rows: [] }));
  return ev.sort((a, b) => a.at - b.at);
}

const ev = await events(1);

for (const b of PAPER_BOOKS) {
  await t(`identical: slot mk-${b.id} = the "${b.id}" paper book on the same replay (fills, PnL, orders)`, () => {
    const env = { ...BASE_ENV, ...b.env };
    const book = new QuoteReplay(env).feed(ev).result();
    const sl = new SlotReplay(slot(`mk-${b.id}`), BASE_ENV).feed(ev).result();
    assert.ok(book.fills.length >= 5, `the book traded (${book.fills.length} fills; else the test proves nothing)`);
    assert.equal(sl.fills.length, book.fills.length, 'same number of fills');
    assert.deepEqual(sl.fills.map((f) => [f.at, f.side, f.price, f.size]), book.fills.map((f) => [f.at, f.side, f.price, f.size]));
    assert.equal(sl.st.pnl, book.st.pnl, 'same PnL');
    assert.equal(sl.st.fees, book.st.fees, 'same fees');
    assert.equal(sl.st.position, book.st.position, 'same position');
    assert.equal(sl.st.counts.placed, book.st.counts.placed, 'same orders placed');
    assert.equal(sl.st.counts.cancelled, book.st.counts.cancelled, 'same cancels');
    assert.equal(sl.markoutBps, book.markoutBps, 'same 1 s markout');
  });
}

await t('family: four maker slots, one per paper book, replay only (the engine runs no new slot)', () => {
  const mk = STRATEGY_SLOTS.filter((s) => s.strategy === 'maker');
  assert.deepEqual(mk.map((s) => s.id), PAPER_BOOKS.map((b) => `mk-${b.id}`));
  assert.ok(mk.every((s) => s.replayOnly && s.account === 'solo'));
  assert.ok(mk.every((s) => !SLOT_IDS.includes(s.id)), 'not in the engine\'s list');
  assert.ok(runningSlots({}).every((s) => s.strategy !== 'maker'), 'the engine starts none');
  const on = Object.fromEntries(mk.map((s) => [s.flag, 'on']));
  assert.ok(runningSlots(on).every((s) => s.strategy !== 'maker'), 'not even with their flag on');
  assert.ok(runningSlots({}, { drills: true }).every((s) => s.strategy !== 'maker'), '/replay runs none unless asked (no extra cost)');
  assert.equal(runningSlots({ SLOT_MK_PRO: 'on' }, { drills: true }).filter((s) => s.strategy === 'maker').length, 1, '/replay SLOT_MK_PRO=on runs one');
  assert.deepEqual(SLOT_IDS, ['fsq', 'pfa', 'pfb', 'trd', 'ptf', 'tkr', 'twp', 'qmm'], 'engine slots unchanged');
});

await t('managed: a maker slot refuses the shared portfolio account', () => {
  const oms = new PaperOms({ now: () => 0 });
  assert.throws(() => new StrategyRunner({ ...slot('mk-pro'), account: 'portfolio' }, { strategy: STRATEGIES.maker, market: { snapshot: () => ({}), gate: () => ({ ok: false }) }, oms, account: new Portfolio() }), /own \(solo\) account/);
});

await t('hooks: onReference may pull a side at once (fast cancel), counted', () => {
  let now = 1000;
  const strategy = { name: 'hk', defaults: {}, want: () => ({ orders: [] }), onReference: (ctx, cfg, st, px) => (px < 100 ? { cancel: ['BUY'] } : null) };
  const oms = new PaperOms({ now: () => now });
  const r = new StrategyRunner({ id: 'hk', strategy: 'hk', account: 'solo', budget: { maxLots: 5, lot: 0.0002 } }, { strategy, market: { snapshot: () => ({}) }, oms, now: () => now });
  oms.place({ side: 'BUY', price: 99, size: 0.0002, t: now }); oms.place({ side: 'SELL', price: 101, size: 0.0002, t: now });
  assert.equal(r.onReference(now, 150), null, 'no answer, nothing pulled');
  const out = r.onReference(now, 98);
  assert.equal(out.cancelled, 1);
  assert.equal(r.stats.fastCancels, 1);
  assert.deepEqual(r.hooks(), { ref: true, flow: false, trade: false });
});

await t('wiring: a slot without hooks adds no listener (nothing changes for today\'s slots)', () => {
  const obs = { feed: { tradeListeners: new Set(), refListeners: new Set(), reference: () => null }, runners: new Set() };
  const oms = new PaperOms({ now: () => 0 });
  const plain = new StrategyRunner(slot('fsq'), { strategy: STRATEGIES[slot('fsq').strategy], market: { snapshot: () => ({}) }, oms });
  const off = attachRunner(obs, plain);
  assert.equal(obs.feed.refListeners.size, 0);
  assert.equal(obs.feed.tradeListeners.size, 1, 'only the paper-fill listener, as before');
  off();
  assert.equal(obs.feed.tradeListeners.size + obs.runners.size, 0);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
