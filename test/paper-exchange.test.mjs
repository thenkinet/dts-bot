// paper-exchange.test.mjs: PR #134 (build step 2 of the portfolio design): the paper exchange (fill rules) apart from the
// paper order book (paper-oms.js); a different exchange can be plugged in without touching the book.
// PR #165: the full-cross rule (strictly through our price; book-cross size capped by the size at the crossing price).
import assert from 'node:assert/strict';
import { PaperExchange } from '../src/paper-exchange.js';
import { PaperOms } from '../src/paper-oms.js';
import { rowsToEvents, ReplayMarket } from '../src/replay-quotes.js';
import { BookMerge } from '../src/replay-depth.js';
import { MarkoutBook, fillKind } from '../src/markout.js';
import { applyProfile, PROFILE_DELAYS } from '../src/order-budget.js';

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

t('PR #191 Retail minimum quote life: a cancel of an order younger than 300 ms waits; older ones cancel in 11 ms; Pro has none', () => {
  assert.equal(PROFILE_DELAYS.retail.minLifeMs, 300);
  const ret = applyProfile(new PaperOms(), 'retail');
  const id = ret.place({ side: 'BUY', price: 100, size: 1 }, 0);          // live at 315 (speed bump)
  ret.cancel(id, 400);                                                   // only 85 ms after it went live
  assert.equal(ret.orders.get(id).cancelAt, 615, 'lands when it has rested 300 ms');
  assert.equal(ret.onTrade({ at: 600, px: 99, sz: 0.5, side: 'SELL' }).length, 1, 'can still fill while the cancel waits');
  assert.equal(ret.onTrade({ at: 620, px: 99, sz: 0.5, side: 'SELL' }).length, 0, 'gone after');
  const early = ret.place({ side: 'BUY', price: 100, size: 1 }, 1000);    // cancelled during its own speed bump
  ret.cancel(early, 1100);
  assert.equal(ret.orders.get(early).cancelAt, 1615);
  const old = ret.place({ side: 'BUY', price: 100, size: 1 }, 2000);      // rested well over 300 ms
  ret.cancel(old, 3000);
  assert.equal(ret.orders.get(old).cancelAt, 3011, 'no wait for an old order (what /latencytest measured)');
  const pro = new PaperOms();
  const p = pro.place({ side: 'BUY', price: 100, size: 1 }, 0);
  pro.cancel(p, 20);
  assert.equal(pro.orders.get(p).cancelAt, 31, 'Pro: no minimum life');
});

t('trade through: best price first, up to the trade size, at our price', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  oms.place({ side: 'BUY', price: 101, size: 1 }, 0);
  const f = oms.onTrade({ at: 100, px: 99, sz: 1.5, side: 'SELL' });
  assert.deepEqual(f.map((x) => [x.price, x.size]), [[101, 1], [100, 0.5]]);
  assert.equal(oms.position, 1.5);
});

t('PR #165 trade: a trade AT our price fills nothing; one tick through fills', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  oms.place({ side: 'SELL', price: 102, size: 1 }, 0);
  assert.equal(oms.onTrade({ at: 100, px: 100, sz: 5, side: 'SELL' }).length, 0);
  assert.equal(oms.onTrade({ at: 100, px: 102, sz: 5, side: 'BUY' }).length, 0);
  assert.equal(oms.onTrade({ at: 100, px: 99.9, sz: 5, side: 'SELL' }).length, 1);
  assert.equal(oms.onTrade({ at: 100, px: 102.1, sz: 5, side: 'BUY' }).length, 1);
});

t('book cross (PR #165): only after the order was seen on its side; strictly through; size at that price; counted', () => {
  const oms = new PaperOms();
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  assert.equal(oms.onBook(10, 98, 99, 5, 5).length, 0);    // not live yet
  assert.equal(oms.onBook(20, 99, 101, 5, 5).length, 0);   // seen on its side
  assert.equal(oms.onBook(30, 98, 100, 5, 5).length, 0);   // touching: no fill
  const f = oms.onBook(40, 98, 99.9, 5, 0.25);
  assert.equal(f.length, 1); assert.equal(f[0].how, 'book'); assert.equal(f[0].size, 0.25); assert.equal(oms.counts.crossFills, 1);
  assert.equal(oms.resting()[0].remaining, 0.75, 'the rest keeps resting');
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

t('PR #165 replay: recorded rows and book changes carry the size at the best prices into the market view', () => {
  const ev = rowsToEvents({ cols: ['t', 'bid', 'ask', 'bidSize', 'askSize', 'fair'], rows: [[1000, 99.9, 100.1, 0.4, 0.2, 100]] });
  const px = ev.find((e) => e.kind === 'paradex');
  assert.equal(px.bidSz, 0.4); assert.equal(px.askSz, 0.2);
  const mkt = new ReplayMarket(); mkt.onParadex(px);
  const m = mkt.snapshot(1000);
  assert.equal(m.apiBidSz, 0.4); assert.equal(m.apiAskSz, 0.2);
  const merge = new BookMerge(); merge.onRow(px);
  const b = merge.onBook({ at: 1010, book: 'api', bids: [[99.95, 0.7]], asks: [[100.05, 0.9]] });
  assert.equal(b.bidSz, 0.7); assert.equal(b.askSz, 0.9);
});

t('PR #205 replay: a crossed recorded API book closes the replay gate with the live text', () => {
  const mkt = new ReplayMarket({ now: () => 1000 });
  mkt.onParadex({ at: 1000, kind: 'paradex', bid: 99.9, ask: 100.1 });
  const ok = mkt.gate(1000);
  assert.ok(!ok.reasons.some((r) => /API book/.test(r)));
  mkt.onParadex({ at: 1100, kind: 'paradex', bid: 100.2, ask: 100.1 });
  assert.ok(mkt.gate(1100).reasons.some((r) => /Paradex API book crossed/.test(r)));
});

t('PR #204 fill kinds: trade-backed, book move only, book move while our cancel is on its way; markouts split by kind', () => {
  const oms = new PaperOms();
  const a = oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  const b = oms.place({ side: 'BUY', price: 99, size: 1 }, 0);
  const c = oms.place({ side: 'BUY', price: 98, size: 1 }, 0);
  oms.onBook(20, 101, 102, 1, 1);                                          // all three seen on their own side
  const [ft] = oms.onTrade({ at: 30, px: 99.5, sz: 1, side: 'SELL' });     // a taker sold through 100 only
  assert.equal(ft.how, 'trade'); assert.equal(ft.cancelling, undefined); assert.equal(fillKind(ft), 0);
  oms.cancel(c, 40);                                                       // lands at 51
  const fb = oms.onBook(45, 97, 97.5, 5, 5);                               // the book crosses 99 and 98, no trade
  assert.equal(fb.length, 2);
  const byId = Object.fromEntries(fb.map((f) => [f.id, f]));
  assert.equal(fillKind(byId[b]), 1, 'book move, no cancel sent');
  assert.equal(byId[c].cancelling, true); assert.equal(fillKind(byId[c]), 2, 'book move while our cancel was on its way');
  assert.equal(fillKind({ how: 'take' }), null, 'our own taker fills are in neither split');
  const mk = new MarkoutBook({ horizons: [1] });
  mk.onRef(0, 100);
  mk.add(ft, 100.2, 100); mk.add(byId[b], 99.2, 100); mk.add(byId[c], 98.2, 100);
  mk.onRef(2000, 99);                                                      // past every 1 s horizon: all measured
  const r = mk.result();
  assert.equal(r.trade.fills, 1); assert.equal(r.book.fills, 2); assert.equal(r.bookCxl.fills, 1); assert.equal(r.all.fills, 3);
  assert.equal(r.trade.n[1], 1); assert.equal(r.book.n[1], 2); assert.equal(r.bookCxl.n[1], 1);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
