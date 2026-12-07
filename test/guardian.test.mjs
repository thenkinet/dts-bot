// guardian.test.mjs (PR #175): quotes come off Paradex when the engine is silent; stop losses are never touched.
import assert from 'node:assert/strict';
import { guardianCancel, guardianText, isQuote, GUARD_SILENT_MS } from '../src/guardian.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
const M = 'BTC-USD-PERP';

function fakePx(orders, { position = 0 } = {}) {
  const book = [...orders], calls = [];
  return {
    calls, book,
    openOrders: async () => ({ results: book.filter((o) => o.status !== 'CLOSED') }),
    cancelOrder: async (id) => { calls.push(['cancel', id]); const o = book.find((x) => x.id === id); if (o) o.status = 'CLOSED'; },
    market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.0001' }),
    positions: async () => ({ results: position ? [{ market: M, side: position > 0 ? 'LONG' : 'SHORT', size: String(position), average_entry_price: '90000', status: 'OPEN' }] : [] }),
    placeOrder: async (o) => { calls.push(['place', o.type]); return { id: 'new-stop' }; },
    bestPrices: async () => ({ bid: '90000', ask: '90001' }),
  };
}

await t('only LIMIT orders on our market are quotes; stops, take-profits and other markets are not', () => {
  assert.equal(isQuote({ market: M, type: 'LIMIT', status: 'OPEN' }, M), true);
  for (const type of ['STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT_MARKET', 'STOP_LOSS_MARKET', 'STOP_LOSS_LIMIT']) assert.equal(isQuote({ market: M, type, status: 'OPEN' }, M), false, type);
  assert.equal(isQuote({ market: 'ETH-USD-PERP', type: 'LIMIT', status: 'OPEN' }, M), false);
});

await t('guardian: pauses first, cancels the quotes, leaves every stop loss in place', async () => {
  const order = [];
  const px = fakePx([
    { id: 'q1', market: M, type: 'LIMIT', status: 'OPEN' }, { id: 'q2', market: M, type: 'LIMIT', status: 'OPEN' },
    { id: 's1', market: M, type: 'STOP_MARKET', status: 'OPEN', flags: ['REDUCE_ONLY'], client_id: 'manual-sl' },
  ]);
  const cancel = px.cancelOrder; px.cancelOrder = async (id) => { order.push(`cancel ${id}`); return cancel(id); };
  const r = await guardianCancel({ px, market: M, halt: async () => { order.push('halt'); return { halted: { by: 'guardian' } }; }, wait: async () => {} });
  assert.equal(order[0], 'halt', 'the pause flag comes before any cancel');
  assert.deepEqual(px.calls.filter((c) => c[0] === 'cancel').map((c) => c[1]), ['q1', 'q2']);
  assert.equal(px.book.find((o) => o.id === 's1').status, 'OPEN', "Thierry's stop loss is untouched");
  assert.deepEqual({ halted: r.halted, cancelled: r.cancelled, left: r.left, protection: r.protection }, { halted: true, cancelled: 2, left: 0, protection: 'no position' });
  assert.match(guardianText(r, 65_000), /silent 65 s[\s\S]*Pause flag: SET[\s\S]*cancelled: 2; still open: 0[\s\S]*Stop losses untouched/);
});

await t('guardian: a position without our disaster stop gets one re-placed; a failed pause is said plainly', async () => {
  const px = fakePx([{ id: 'q1', market: M, type: 'LIMIT', status: 'OPEN' }], { position: 0.002 });
  const r = await guardianCancel({ px, market: M, halt: async () => { throw new Error('control down'); }, wait: async () => {} });
  assert.equal(r.halted, false); assert.match(r.haltError, /control down/);
  assert.equal(r.cancelled, 1); assert.equal(r.protection, 'stop RE-PLACED');
  assert.ok(px.calls.some((c) => c[0] === 'place' && c[1] === 'STOP_MARKET'));
  assert.match(guardianText(r, 61_000), /Pause flag: NOT CONFIRMED \(control down\)/);
  assert.equal(GUARD_SILENT_MS, 60_000);
});

if (fails) { console.log(`guardian: ${fails} failed`); process.exit(1); }
console.log('guardian: all passed');
