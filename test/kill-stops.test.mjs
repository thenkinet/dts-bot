// kill-stops.test.mjs (PR #202): the kill switch cancels every order but KEEPS the stop losses.
// Paradex's cancel-all now also removes stops (changelog v1.175.2, 9 Dec 2026), so it is only the fallback.
import assert from 'node:assert/strict';
import { cancelKeepingStops, isProtective } from '../src/disaster.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
const M = 'BTC-USD-PERP';
const wait = async () => {};

function fakePx(orders, { position = 0, failCancel = false } = {}) {
  const book = orders.map((o) => ({ status: 'OPEN', market: M, ...o })), calls = [];
  return {
    calls, book,
    openOrders: async () => ({ results: book.filter((o) => o.status !== 'CLOSED') }),
    cancelOrder: async (id) => { calls.push(['cancel', id]); if (failCancel) throw new Error('503'); const o = book.find((x) => x.id === id); if (o) o.status = 'CLOSED'; },
    cancelAll: async () => { calls.push(['cancelAll']); for (const o of book) o.status = 'CLOSED'; },
    market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }),
    positions: async () => ({ results: position ? [{ market: M, side: position > 0 ? 'LONG' : 'SHORT', size: String(position), average_entry_price: '90000', status: 'OPEN' }] : [] }),
    placeOrder: async (o) => { calls.push(['place', o.type, o.triggerPrice]); book.push({ id: 'new-stop', market: M, type: o.type, side: o.side, size: o.size, trigger_price: o.triggerPrice, flags: o.flags, client_id: o.clientId, status: 'UNTRIGGERED' }); return { id: 'new-stop' }; },
    bestPrices: async () => ({ bid: '90000', ask: '90001' }),
  };
}
const disaster = { id: 'ds', type: 'STOP_MARKET', side: 'SELL', size: '0.002', trigger_price: '85500', flags: ['REDUCE_ONLY'], client_id: 'dts-stop-1', status: 'UNTRIGGERED' };

await t('protective = trigger type AND reduce-only; a plain limit or a non-reduce-only stop is not', () => {
  for (const type of ['STOP_MARKET', 'STOP_LIMIT', 'STOP_LOSS_MARKET', 'STOP_LOSS_LIMIT', 'TAKE_PROFIT_MARKET', 'TAKE_PROFIT_LIMIT']) assert.equal(isProtective({ type, flags: ['REDUCE_ONLY'] }), true, type);
  assert.equal(isProtective({ type: 'LIMIT', flags: ['REDUCE_ONLY'] }), false, 'a reduce-only limit (exit) is still cancelled');
  assert.equal(isProtective({ type: 'STOP_MARKET', flags: [] }), false, 'a stop that could open a position is cancelled');
});

await t('kill with a long position: quotes cancelled one by one, disaster stop untouched, nothing re-placed, no cancel-all', async () => {
  const px = fakePx([{ id: 'q1', type: 'LIMIT' }, { id: 'q2', type: 'LIMIT', flags: ['REDUCE_ONLY'] }, disaster,
    { id: 'tp', type: 'TAKE_PROFIT_MARKET', flags: ['REDUCE_ONLY'], client_id: 'manual-tp' }], { position: 0.002 });
  const r = await cancelKeepingStops(px, { stopMarket: M, bps: 500, wait });
  assert.deepEqual(px.calls.filter((c) => c[0] === 'cancel').map((c) => c[1]).sort(), ['q1', 'q2']);
  assert.ok(!px.calls.some((c) => c[0] === 'cancelAll' || c[0] === 'place'));
  assert.equal(px.book.find((o) => o.id === 'ds').status, 'UNTRIGGERED');
  assert.equal(px.book.find((o) => o.id === 'tp').status, 'OPEN');
  assert.deepEqual({ cancelled: r.cancelled, left: r.left, kept: r.kept, fallback: r.fallback }, { cancelled: 2, left: 0, kept: 2, fallback: false });
  assert.match(r.protection, /Disaster stop kept: SELL 0.002 if the mark price falls to 85500/);
});

await t('kill with a position but no stop: the disaster stop is placed', async () => {
  const px = fakePx([{ id: 'q1', type: 'LIMIT' }], { position: 0.002 });
  const r = await cancelKeepingStops(px, { stopMarket: M, bps: 500, wait });
  assert.ok(px.calls.some((c) => c[0] === 'place' && c[1] === 'STOP_MARKET' && c[2] === '85500'));
  assert.match(r.protection, /Disaster stop placed/);
});

await t('flat: nothing to protect, our leftover stop goes (it would otherwise open a position)', async () => {
  const px = fakePx([{ id: 'q1', type: 'LIMIT' }, disaster]);
  const r = await cancelKeepingStops(px, { stopMarket: M, bps: 500, wait });
  assert.match(r.protection, /1 cancelled \(no position\)/);
});

await t('single cancels fail: the kill still kills (exchange cancel-all) and the disaster stop goes straight back', async () => {
  const px = fakePx([{ id: 'q1', type: 'LIMIT' }, disaster], { position: 0.002, failCancel: true });
  const r = await cancelKeepingStops(px, { stopMarket: M, bps: 500, wait });
  const i = px.calls.findIndex((c) => c[0] === 'cancelAll'), j = px.calls.findIndex((c) => c[0] === 'place');
  assert.ok(i >= 0 && j > i, 'cancel-all first, then the stop is re-placed');
  assert.equal(px.calls.filter((c) => c[0] === 'cancel').length, 3, 'three rounds of single cancels before the fallback');
  assert.deepEqual({ left: r.left, fallback: r.fallback, failed: r.failed }, { left: 0, fallback: true, failed: 3 });
  assert.match(r.protection, /Disaster stop placed/);
});

if (fails) { console.log(`kill-stops: ${fails} failed`); process.exit(1); }
console.log('kill-stops: all passed');
