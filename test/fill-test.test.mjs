// The FILL part of the Paradex rules test (src/fill-test.js) against a fake Paradex: real traders hit our touch
// orders, we close at once, and the fees Paradex charged are judged. Nothing here reaches Paradex.
import assert from 'node:assert/strict';
import { runFillTest, feeBp, FILL_MAX_ORDERS, FILL_MAX_QUOTES } from '../src/fill-test.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// hits: kind -> side a trader takes (after hitAfterMs), or null = nobody comes. fees in bp.
function venue({ hits = { pro: 'SELL', rpi: 'BUY', retail: null }, hitAfterMs = 5000, fees = {}, fastfill = false, startPos = 0, sticky = false, moving = false } = {}) {
  let tickN = 0;
  const F = { proMaker: 0.5, rpiMaker: 0, retailMaker: 0, proTaker: 4.5, retailTaker: 0, ...fees };
  let clock = 1_000_000, n = 0, pos = startPos, maxOpen = 0;
  const orders = new Map(), fills = [], log = [];
  const kindOf = (retail, o) => (o.instruction === 'RPI' ? 'rpi' : retail ? 'retail' : 'pro');
  const openCount = () => [...orders.values()].filter((x) => x.status !== 'CLOSED' && x.instruction !== 'IOC').length;
  const fill = (x, liq, bp, flags = []) => {
    const sz = Number(x.size);
    pos += x.side === 'BUY' ? sz : -sz;
    x.remaining = 0; x.status = 'CLOSED';
    fills.push({ id: `f${fills.length + 1}`, order_id: x.id, side: x.side, size: x.size, price: x.price, liquidity: liq, fee: String(Number(x.price) * sz * bp / 1e4), fee_currency: 'USDC', flags, fill_type: 'FILL', created_at: clock });
  };
  // A trader takes the first resting order of a kind on the chosen side once it has rested hitAfterMs.
  const trader = () => {
    for (const x of orders.values()) {
      if (x.status !== 'OPEN' || x.instruction === 'IOC') continue;
      if (hits[x.kind] === x.side && clock - x.openAt >= hitAfterMs && !x.done) {
        x.done = true;
        fill(x, 'MAKER', x.kind === 'rpi' ? F.rpiMaker : x.kind === 'retail' ? F.retailMaker : F.proMaker);
        if (!sticky) hits[x.kind] = null;
      }
    }
  };
  const client = (retail) => ({
    interactive: retail,
    bestPrices: async () => { const d = moving ? (++tickN % 2) / 10 : 0; return { bid: String(90000 + d), ask: (90000.1 + d).toFixed(1) }; },
    positions: async () => ({ results: pos ? [{ market: 'M', side: pos > 0 ? 'LONG' : 'SHORT', size: String(Math.abs(pos)), status: 'OPEN' }] : [] }),
    placeBatch: async (list) => {
      const out = [];
      for (const o of list) {
        const id = `o${++n}`;
        log.push(['place', retail ? 'retail' : 'pro', o]);
        orders.set(id, { id, ...o, kind: kindOf(retail, o), status: 'NEW', remaining: Number(o.size), openAt: clock + (retail ? 300 : 14) });
        out.push({ id, flags: retail ? ['INTERACTIVE'] : [] });
      }
      clock += 8;
      maxOpen = Math.max(maxOpen, openCount());
      return { orders: out, errors: [] };
    },
    placeOrder: async (o) => {
      const id = `o${++n}`;
      log.push(['place', retail ? 'retail' : 'pro', o]);
      const x = { id, ...o, kind: kindOf(retail, o), status: 'NEW', remaining: Number(o.size), openAt: clock };
      orders.set(id, x);
      clock += retail ? 310 : 12;
      if (o.instruction === 'IOC') {
        assert.deepEqual(o.flags, ['REDUCE_ONLY'], 'a close is reduce-only');
        fill(x, 'TAKER', retail ? F.retailTaker : F.proTaker * (fastfill ? 0.7 : 1), !retail && fastfill ? ['fastfill'] : retail ? ['interactive'] : []);
      }
      return { id, flags: retail ? ['INTERACTIVE'] : [] };
    },
    cancelOrder: async (id) => { log.push(['cancel', id]); clock += 10; const x = orders.get(id); if (x && x.status !== 'CLOSED') x.status = 'CLOSED'; return {}; },
    getOrder: async (id) => {
      clock += 5;
      trader();
      const x = orders.get(id);
      if (x.status === 'NEW' && clock >= x.openAt) x.status = 'OPEN';
      return { id, status: x.status, size: x.size, remaining_size: String(x.remaining), flags: [] };
    },
    fills: async () => ({ results: fills.slice().reverse() }),
  });
  return { px: client(true), pro: client(false), log, fills, orders, pos: () => pos, maxOpen: () => maxOpen, now: () => clock, sleep: async (ms) => { clock += ms; } };
}
const run = (v, extra = {}) => runFillTest({ px: v.px, pro: v.pro, market: 'M', size: '0.00012', tick: '0.1', step: '0.00001', fee: { rpi_fee: { maker_fee: { fee: '0' } } }, now: v.now, sleep: v.sleep, waitMs: 60_000, ...extra });
const byN = (r) => Object.fromEntries(r.checks.map((c) => [c.n, c]));

await t('Fees as published: Pro and RPI makers filled and closed at once; fees confirmed; Retail maker unclear (no trader came); flat', async () => {
  const v = venue();
  const r = await run(v);
  const c = byN(r);
  assert.deepEqual(Object.keys(c).map(Number), [13, 14, 15, 16, 17, 18]);
  assert.equal(c[13].verdict, 'confirmed', c[13].seen);          // Pro maker 0.5 bp
  assert.equal(c[14].verdict, 'confirmed', c[14].seen);          // RPI maker = published 0
  assert.equal(c[15].verdict, 'unclear'); assert.match(c[15].seen, /no trader hit our orders within 1 min/);
  assert.equal(c[16].verdict, 'confirmed', c[16].seen);          // Retail IOC close: 0
  assert.equal(c[17].verdict, 'confirmed', c[17].seen);          // Pro IOC close: 4.5 bp
  assert.equal(c[18].verdict, 'unclear');                        // no fastfill flag seen
  assert.equal(r.flat, true); assert.equal(v.pos(), 0);
  assert.deepEqual(r.leftOpen, []); assert.deepEqual(r.errors, []);
  assert.ok(r.orders <= FILL_MAX_ORDERS);
});

await t('Safety: makers only at the touch (BUY at the bid, SELL at the ask), minimum size, at most 2 open at once; closes reduce-only IOC', async () => {
  const v = venue();
  await run(v);
  for (const [, , o] of v.log.filter(([k, , o]) => k === 'place' && o.instruction !== 'IOC')) {
    assert.equal(o.size, '0.00012');
    assert.equal(o.price, o.side === 'BUY' ? '90000' : '90000.1');
    assert.ok(['POST_ONLY', 'RPI'].includes(o.instruction));
  }
  assert.ok(v.maxOpen() <= 2, `max open ${v.maxOpen()}`);
  const closes = v.log.filter(([k, , o]) => k === 'place' && o.instruction === 'IOC');
  assert.deepEqual(closes.map(([, w, o]) => [w, o.side]), [['pro', 'BUY'], ['retail', 'SELL']]);   // Pro sold -> buy back; RPI bought -> sell
  assert.ok(v.log.some(([k, w, o]) => k === 'place' && w === 'retail' && o.instruction === 'POST_ONLY'), 'Retail makers quoted');
});

await t('An RPI fill charged 0.5 bp while Paradex publishes 0 shows CONTRADICTED; a FastFill (30% off) is recognised', async () => {
  const v = venue({ fees: { rpiMaker: 0.5 }, fastfill: true });
  const c = byN(await run(v));
  assert.equal(c[14].verdict, 'contradicted'); assert.match(c[14].seen, /= 0\.5 bp/);
  assert.equal(c[17].verdict, 'confirmed', c[17].seen);          // 3.15 bp with the fastfill flag
  assert.equal(c[18].verdict, 'confirmed'); assert.match(c[18].seen, /fastfill/);
});

await t('A Pro taker fee other than 4.5 bp shows CONTRADICTED; feeBp reads the fee per notional', async () => {
  const v = venue({ fees: { proTaker: 2 } });
  assert.equal(byN(await run(v))[17].verdict, 'contradicted');
  assert.equal(feeBp({ fee: '0.0054', price: '90000', size: '0.00012' }), 5);
});

await t('Not flat at the start: the fill part is skipped, no order sent', async () => {
  const v = venue({ startPos: 0.0002 });
  const r = await run(v);
  assert.equal(r.skipped, true); assert.equal(v.log.length, 0);
  assert.match(r.errors.join(), /not flat/);
});

await t('A halt while waiting: both orders cancelled, any position closed, flat', async () => {
  const v = venue({ hits: { pro: null, rpi: null, retail: null } });
  let k = 0;
  const r = await run(v, { stop: async () => (++k > 6 ? 'a halt (/killall) was sent' : null) });
  assert.match(r.errors.join(), /halt/);
  assert.equal(r.flat, true); assert.deepEqual(r.leftOpen, []);
  for (const x of v.orders.values()) assert.equal(x.status, 'CLOSED');
});

await t('Retail maker hit: closed with a Pro IOC (Pro taker fee); Retail maker fee 0 confirmed', async () => {
  const v = venue({ hits: { pro: null, rpi: null, retail: 'BUY' } });
  const c = byN(await run(v));
  assert.equal(c[15].verdict, 'confirmed', c[15].seen);
  assert.equal(c[17].verdict, 'confirmed', c[17].seen);
  assert.equal(v.pos(), 0);
});

await t('If no close fills (book gone): 3 tries (planned, Pro IOC, wider Pro IOC), then the fill part STOPS and says not flat', async () => {
  const v = venue();
  const place = v.pro.placeOrder;
  v.pro.placeOrder = async (o) => (o.instruction === 'IOC' ? { id: 'x', flags: [] } : place(o));   // IOCs expire unfilled
  const r = await run(v);
  assert.equal(r.flat, false);
  assert.match(r.errors.join(), /pro: not flat after the close/);
  assert.ok(!v.log.some(([k, , o]) => k === 'place' && o.instruction === 'RPI'), 'the next kind never started');
});

await t('PR #201 (9 Dec 17:41 run): a touch that keeps moving cannot use up the close: re-quotes stop at 6 per kind, every fill is closed, flat', async () => {
  const v = venue({ moving: true, hits: { pro: 'BUY', rpi: 'SELL', retail: 'SELL' }, hitAfterMs: 120_000 });
  const r = await run(v, { waitMs: 300_000 });
  assert.equal(r.flat, true, r.errors.join('; ')); assert.equal(v.pos(), 0);
  assert.deepEqual(r.errors, []);
  for (const k of ['pro', 'rpi', 'retail']) assert.ok(r.results[k].hit, `${k} filled`);
  for (const k of ['pro', 'rpi', 'retail']) assert.ok(r.results[k].quotes <= FILL_MAX_QUOTES, `${k}: ${r.results[k].quotes} quotes`);
  assert.equal(v.log.filter(([k, , o]) => k === 'place' && o.instruction === 'IOC').length, 3);
  assert.ok(r.orders <= FILL_MAX_ORDERS);
});

console.log(fails ? `\n${fails} FAILED` : '\nall fill-test tests passed');
process.exit(fails ? 1 : 0);
