// live-oms.test.mjs: the live order manager (src/live-oms.js, quantpylib review item 6). NO NETWORK: a fake Paradex.
// It is built and tested but switched off: nothing in src/ creates one, and unarmed it sends nothing.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { LiveOms } from '../src/live-oms.js';
import { PaperOms } from '../src/paper-oms.js';
import { PaperExchange } from '../src/paper-exchange.js';
import { MarketSpec } from '../src/market-spec.js';
import { StrategyRunner } from '../src/runner.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { STRATEGY_SLOTS } from '../src/slots.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);
const flush = () => new Promise((r) => setTimeout(r, 0));

// A pretend Paradex: acks orders, closes cancelled ones, and fills resting ones by the paper exchange's trade rule
// (so live and paper can be compared on the same trades). It talks back through the private-channel messages.
class FakeParadex {
  constructor({ feeBps = 0.5, takerFeeBps = 4.5, refuse = null } = {}) {
    Object.assign(this, { feeBps, takerFeeBps, refuse });
    this.sent = []; this.cancels = []; this.book = new Map(); this.n = 0; this.fid = 0; this.oms = null;
    this.ex = new PaperExchange({ ackMs: 0, cancelMs: 0 });
  }
  async placeOrder(o) {
    this.sent.push(o);
    if (this.refuse) { const e = new Error(this.refuse); e.status = 400; throw e; }
    const id = `X${++this.n}`;
    const r = { id, client_id: o.clientId, side: o.side, price: Number(o.price), size: Number(o.size), remaining: Number(o.size), instruction: o.instruction, liveAt: 0, cancelAt: null, role: 'ladder' };
    if (o.instruction === 'IOC') { this.lastIoc = r; return { id }; }
    this.book.set(id, r);
    queueMicrotask(() => this.oms.onOrderMsg({ id, client_id: o.clientId, status: 'OPEN', last_updated_at: 1 }));
    return { id };
  }
  async cancelOrder(id) {
    this.cancels.push(id);
    const r = this.book.get(id);
    if (r) { this.book.delete(id); queueMicrotask(() => this.oms.onOrderMsg({ id, client_id: r.client_id, status: 'CLOSED', cancel_reason: 'USER_CANCELED' })); }
    return {};
  }
  trade(tr) {
    for (const { o, q } of this.ex.matchTrade(this.book.values(), tr)) {
      o.remaining -= q;
      this.oms.onFillMsg({ id: `F${++this.fid}`, order_id: o.id, side: o.side, price: String(o.price), size: String(q), fee: String((q * o.price * this.feeBps) / 10_000), liquidity: 'MAKER', created_at: tr.at });
      if (o.remaining <= 1e-12) { this.book.delete(o.id); this.oms.onOrderMsg({ id: o.id, client_id: o.client_id, status: 'CLOSED', cancel_reason: '' }); }
    }
  }
  fillIoc(px) {
    const r = this.lastIoc; this.lastIoc = null;
    if (px != null) this.oms.onFillMsg({ id: `F${++this.fid}`, order_id: r.id, side: r.side, price: String(px), size: String(r.size), fee: String((r.size * px * this.takerFeeBps) / 10_000), liquidity: 'TAKER', created_at: 5 });
    this.oms.onOrderMsg({ id: r.id, client_id: r.client_id, status: 'CLOSED', cancel_reason: px == null ? 'IOC' : '' });
  }
}

const spec = () => new MarketSpec();
function armed(opts = {}) {
  const px = new FakeParadex(opts.px);
  const oms = new LiveOms({ gateway: px, spec: spec(), armed: true, maxPosition: 0.002, now: () => 1000, ...opts.oms });
  px.oms = oms;
  return { px, oms };
}

await t('switched off: no file in src/ imports live-oms.js; unarmed (the default) it sends nothing and says why', async () => {
  const users = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .filter((f) => f.endsWith('.js') && f !== 'live-oms.js')
    .filter((f) => /(from|import)\s*\(?\s*['"][^'"]*live-oms\.js['"]/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')));
  assert.deepEqual(users, [], 'nothing in the engine creates a live order manager');
  const px = new FakeParadex();
  const oms = new LiveOms({ gateway: px, spec: spec(), maxPosition: 1 });
  px.oms = oms;
  assert.equal(oms.place({ side: 'BUY', price: 60_000, size: 0.0002 }), null);
  assert.equal(oms.take({ side: 'BUY', size: 0.0002, limitPx: 60_100 }), null);
  await flush();
  assert.equal(px.sent.length, 0);
  assert.equal(oms.counts.refused, 2);
  assert.deepEqual(Object.keys(oms.refusals), ['not armed (live orders are switched off)']);
  assert.equal(new LiveOms({ spec: spec(), armed: true, maxPosition: 1 }).armed, false, 'armed without a gateway: still off');
  assert.throws(() => new LiveOms({ armed: true }), /market spec/);
});

await t('armed: rounded to Paradex\'s tick and step (bid down, ask up), POST_ONLY, our client id; RPI role -> RPI orders', async () => {
  const { px, oms } = armed();
  const id = oms.place({ side: 'BUY', price: 60_000.37, size: 0.000234 });
  oms.place({ side: 'SELL', price: 60_010.31, size: 0.0002, role: 'rpi' });
  await flush();
  assert.deepEqual(px.sent[0], { market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', size: '0.00023', price: '60000.3', instruction: 'POST_ONLY', clientId: id });
  assert.equal(px.sent[1].price, '60010.4'); assert.equal(px.sent[1].instruction, 'RPI');
  assert.ok(id.length <= 40 && /^dts-p/.test(id));
  assert.equal(oms.resting().length, 2);
  assert.ok(oms.orders.get(id).state === 'open' && oms.orders.get(id).exId === 'X1', 'rests once Paradex says OPEN');
});

await t('guards: HALT / daily loss (guard), MAX_POSITION counting resting orders and takes, too small, market takes', async () => {
  let halt = null;
  const { px, oms } = armed({ oms: { guard: () => halt, maxPosition: 0.0004, spec: new MarketSpec({ minNotional: 10 }) } });
  assert.ok(oms.place({ side: 'BUY', price: 60_000, size: 0.0002 }));
  assert.ok(oms.take({ side: 'BUY', size: 0.0002, limitPx: 60_100 }));
  assert.equal(oms.place({ side: 'BUY', price: 59_990, size: 0.0002 }), null, 'past MAX_POSITION with what is already out');
  assert.ok(oms.place({ side: 'SELL', price: 60_100, size: 0.0002 }), 'the other side has room');
  assert.equal(oms.take({ side: 'SELL', size: 0.0002 }), null, 'no market orders');
  assert.equal(oms.place({ side: 'SELL', price: 60_100, size: 0.0001 }), null, 'under the minimum order value');
  halt = 'HALTED';
  assert.equal(oms.place({ side: 'SELL', price: 60_200, size: 0.0002 }), null);
  await flush();
  assert.equal(px.sent.length, 3);
  const why = Object.keys(oms.refusals);
  for (const w of ['HALTED', 'a taker order needs a price limit', 'would pass MAX_POSITION']) assert.ok(why.includes(w), w);
  assert.ok(why.some((w) => /minimum/.test(w)), why.join(' | '));
  assert.equal(oms.counts.refused, 4);
});

await t('cancel: in flight until Paradex says CLOSED; a cancel asked before the ack is sent right after it', async () => {
  const { px, oms } = armed();
  const a = oms.place({ side: 'BUY', price: 60_000, size: 0.0002 });
  assert.equal(oms.cancel(a, 1000, 'fast'), true, 'asked before the ack');
  assert.equal(oms.resting().length, 0); assert.equal(oms.inflight().length, 1);
  await flush(); await flush();
  assert.deepEqual(px.cancels, ['X1']);
  assert.equal(oms.inflight().length, 0, 'closed by Paradex');
  assert.equal(oms.counts.cancelBy.toxic, 1);
  assert.equal(oms.cancel(a), false, 'already gone');
});

await t('refused by Paradex (4xx): never rests, counted; done() says rejected', async () => {
  const done = [];
  const { oms } = armed({ px: { refuse: 'post only would cross' }, oms: { onDone: (o, tt, how) => done.push(how) } });
  oms.place({ side: 'BUY', price: 60_000, size: 0.0002 });
  await flush(); await flush();
  assert.equal(oms.resting().length, 0); assert.equal(oms.counts.rejected, 1); assert.equal(oms.counts.sendFailed, 1);
  assert.deepEqual(done, [6]);
});

await t('against the paper book: the same orders and the same trades give the same fills, position, cash and fees', async () => {
  const { px, oms } = armed({ oms: { maxPosition: 1 } });
  const paper = new PaperOms({ ackMs: 0, cancelMs: 0, now: () => 1000 });
  const both = (fn) => { fn(oms); fn(paper); };
  const ids = { live: [], paper: [] };
  for (const [side, price] of [['BUY', 59_990], ['BUY', 59_980], ['SELL', 60_010], ['SELL', 60_020]]) {
    ids.live.push(oms.place({ side, price, size: 0.0003 })); ids.paper.push(paper.place({ side, price, size: 0.0003 }, 0));
  }
  await flush(); await flush();
  const trades = [{ at: 2000, px: 59_985, sz: 0.0004, side: 'SELL' }, { at: 2100, px: 60_015, sz: 0.0001, side: 'BUY' }, { at: 2200, px: 60_025, sz: 0.001, side: 'BUY' }];
  for (const tr of trades) { px.trade(tr); paper.onTrade(tr); }
  assert.equal(oms.cancel(ids.live[1]), true); paper.cancel(ids.paper[1], 2300);
  await flush(); await flush(); paper.sweep(2300);
  near(oms.position, paper.position, 1e-12); near(oms.cash, paper.cash, 1e-9); near(oms.fees, paper.fees, 1e-12);
  assert.equal(oms.counts.fills, paper.counts.fills); assert.equal(oms.counts.filledOrders, paper.counts.filledOrders);
  assert.deepEqual(oms.resting().map((o) => [o.side, o.price, o.remaining]), paper.resting().map((o) => [o.side, o.price, o.remaining]));
  near(oms.pnl(60_000), paper.pnl(60_000), 1e-9);
  assert.ok(oms.counts.fills >= 3);
});

await t('takes: IOC with the limit rounded the safe way; a fill moves the position at Paradex\'s price and fee; none = missed', async () => {
  const { px, oms } = armed();
  const fills = [];
  oms.onFill = (f) => fills.push(f);
  oms.take({ side: 'BUY', size: 0.0002, limitPx: 60_100.07 });
  await flush();
  assert.deepEqual([px.sent[0].instruction, px.sent[0].price], ['IOC', '60100']);
  assert.equal(oms.pendingTakes(), 0.0002);
  px.fillIoc(60_050);
  assert.equal(oms.position, 0.0002); assert.equal(oms.pendingTakes(), 0);
  near(oms.fees, (0.0002 * 60_050 * 4.5) / 10_000, 1e-12);
  assert.deepEqual([fills[0].liquidity, fills[0].how], ['TAKER', 'live']);
  oms.take({ side: 'SELL', size: 0.0002, limitPx: 59_000 });
  await flush();
  px.fillIoc(null);
  assert.equal(oms.counts.takesMissed, 1); assert.equal(oms.counts.takesFilled, 1);
  px.oms.onFillMsg({ id: 'F1', order_id: 'X1', side: 'BUY', price: '60050', size: '0.0002', fee: '0' });
  assert.equal(oms.position, 0.0002, 'a repeated fill message is counted once');
});

await t('same interface as the paper book: a strategy slot runs on it unchanged (orders go out POST_ONLY, rounded)', async () => {
  const { px, oms } = armed({ oms: { maxPosition: 0.002 } });
  const market = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: 60_000, apiBid: 59_900, apiAsk: 60_100, reference: { price: 60_000, src: 'perp' } }) };
  const r = new StrategyRunner({ ...STRATEGY_SLOTS.find((s) => s.id === 'fsq') }, { strategy: fixedSpread, market, oms });
  r.tick(1000);
  await flush();
  assert.equal(px.sent.length, 2);
  assert.ok(px.sent.every((o) => o.instruction === 'POST_ONLY' && Number(o.price) * 10 === Math.round(Number(o.price) * 10)));
  assert.equal(r.status(1000).counts.placed, 2);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
