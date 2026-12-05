// paper-exchange.test.mjs: PR #134 (build step 2 of the portfolio design): the paper exchange (fill rules) apart from the
// paper order book (paper-oms.js). Same rules as before; a different exchange can be plugged in without touching the book.
import assert from 'node:assert/strict';
import { PaperExchange } from '../src/paper-exchange.js';
import { PaperOms } from '../src/paper-oms.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

t('delays: an order is in the book 14 ms after it is sent; a cancel lands 11 ms after', () => {
  const oms = new PaperOms();
  const id = oms.place({ side: 'BUY', price: 100, size: 1 }, 1000);
  assert.equal(oms.onTrade({ at: 1010, px: 99, sz: 1, side: 'SELL' }).length, 0);   // not live yet
  oms.cancel(id, 1020);
  assert.equal(oms.onTrade({ at: 1025, px: 99, sz: 0.4, side: 'SELL' }).length, 1); // cancel not landed: still fills
  assert.equal(oms.onTrade({ at: 1040, px: 99, sz: 1, side: 'SELL' }).length, 0);   // cancel landed
});

t('trade through: best price first, up to the trade size, at our price', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  oms.place({ side: 'BUY', price: 101, size: 1 }, 0);
  const f = oms.onTrade({ at: 100, px: 99, sz: 1.5, side: 'SELL' });
  assert.deepEqual(f.map((x) => [x.price, x.size]), [[101, 1], [100, 0.5]]);
  assert.equal(oms.position, 1.5);
});

t('book cross: only after the order was seen uncrossed; full size; counted', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  assert.equal(oms.onBook(10, 98, 99).length, 0);    // not live yet
  assert.equal(oms.onBook(20, 99, 101).length, 0);   // seen uncrossed
  const f = oms.onBook(30, 98, 100);
  assert.equal(f.length, 1); assert.equal(f[0].how, 'book'); assert.equal(oms.counts.crossFills, 1);
});

t('RPI orders: only RPI trades, strictly through the price, never a book cross', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1, role: 'rpi' }, 0);
  assert.equal(oms.onTrade({ at: 100, px: 99, sz: 1, side: 'SELL' }).length, 0);
  assert.equal(oms.onTrade({ at: 100, px: 100, sz: 1, side: 'SELL', rpi: true }).length, 0);
  assert.equal(oms.onBook(110, 98, 99).length, 0);
  assert.equal(oms.onTrade({ at: 120, px: 99.9, sz: 1, side: 'SELL', rpi: true }).length, 1);
});

t('another exchange plugs in without touching the book (e.g. a queue rule that fills half)', () => {
  class HalfQueue extends PaperExchange { matchTrade(orders, tr) { return super.matchTrade(orders, tr).map(({ o, q }) => ({ o, q: q / 2 })); } }
  const oms = new PaperOms({ exchange: new HalfQueue({ ackMs: 0 }) });
  oms.place({ side: 'SELL', price: 100, size: 1 }, 0);
  oms.onTrade({ at: 1, px: 101, sz: 1, side: 'BUY' });
  assert.equal(oms.position, -0.5);
  assert.equal(oms.resting()[0].remaining, 0.5);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
