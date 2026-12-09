// market-spec.test.mjs (PR #147): one rounding rule for every paper order, from Paradex's market settings.
import assert from 'node:assert/strict';
import { onTick, MarketSpec, specFromEnv, DEFAULT_SPEC, rpiFeeBpsOf, applyRpiFee, rpiFeeText } from '../src/market-spec.js';
import { withLiveRpiFee } from '../src/data-run.js';
import { quoteConfig } from '../src/quoter.js';
import { StrategyRunner } from '../src/runner.js';
import { Portfolio } from '../src/portfolio.js';
import { PaperOms } from '../src/paper-oms.js';
import { STRATEGY_SLOTS, PORTFOLIO } from '../src/slots.js';
import { fixedSpread } from '../src/strategies/fixed-spread.js';
import { ladderPrices } from '../src/quoter.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const byId = (id) => STRATEGY_SLOTS.find((s) => s.id === id);
const LOT = 0.0002;

// The rounding each file had before PR #147 (copied here to compare against).
const oldFloorCeil = (p, tick, side) => Number((side === 'SELL' ? Math.ceil(p / tick - 1e-9) * tick : Math.floor(p / tick + 1e-9) * tick).toFixed(6));

await t('the rule: a bid rounds down, an ask up, a price on the tick stays; same numbers as the old maker.js rounding', () => {
  assert.equal(onTick(60_000.04, 0.1, 'BUY'), 60_000);
  assert.equal(onTick(60_000.04, 0.1, 'SELL'), 60_000.1);
  assert.equal(onTick(60_000.1, 0.1, 'SELL'), 60_000.1);
  assert.equal(onTick(60_000.1, 0.1, 'BUY'), 60_000.1);
  assert.equal(onTick(0.00021, 0.00001, 'BUY'), 0.00021);
  let x = 1;
  for (let i = 0; i < 20_000; i++) {
    x = (x * 16807) % 2147483647;
    const p = 50_000 + (x / 2147483647) * 40_000;
    for (const side of ['BUY', 'SELL']) for (const tick of [0.1, 0.5, 1, 0.01]) assert.equal(onTick(p, tick, side), oldFloorCeil(p, tick, side), `${p} ${side} ${tick}`);
  }
});

await t('the spec: sizes round down to the step; check() says why Paradex would refuse an order', () => {
  const sp = new MarketSpec({ tick: 0.1, step: 0.00001, minNotional: 10 });
  assert.equal(sp.size(0.000209), 0.0002);
  assert.equal(sp.check({ price: 60_000.1, size: 0.0002 }), null);
  assert.match(sp.check({ price: 60_000.05, size: 0.0002 }), /not on the 0.1 tick/);
  assert.match(sp.check({ price: 60_000, size: 0.000205 }), /not on the 0.00001 step/);
  assert.match(sp.check({ price: 60_000, size: 0.0001 }), /under Paradex's minimum of 10 USD/);
  assert.equal(specFromEnv({ QUOTE_TICK: '0.5' }).tick, 0.5);
  assert.equal(specFromEnv({}).tick, DEFAULT_SPEC.tick);
});

await t('update from Paradex\'s market object: values, source, and listeners only when the tick or step changes', () => {
  const sp = new MarketSpec();
  let heard = 0; sp.listeners.add(() => heard++);
  assert.equal(sp.update({ symbol: 'BTC-USD-PERP', price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10' }, 5), false);
  assert.equal(sp.source, 'paradex'); assert.equal(sp.minNotional, 10); assert.equal(heard, 0);
  assert.equal(sp.update({ price_tick_size: '0.5', order_size_increment: '0.00001', min_notional: '10' }, 6), true);
  assert.equal(sp.tick, 0.5); assert.equal(heard, 1);
  assert.throws(() => sp.update({}), /no tick size/);
  assert.equal(sp.tick, 0.5, 'a bad answer changes nothing');
  assert.match(sp.describe(), /tick 0.5 USD, size step 0.00001 BTC, minimum order 10 USD \(Paradex's settings/);
});

function fakeMarket(fair = 60_000.03) {
  const mk = { fair, bid: 59_990.0, ask: 60_010.0 };
  mk.view = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.bid, apiAsk: mk.ask, reference: { price: mk.fair } }) };
  return mk;
}
const wants = (orders, take = []) => ({ name: 'w', defaults: {}, want: () => ({ orders, take }) });

await t('runner: every wished order goes onto the grid (bid down, ask up, size down), under the minimum is dropped', () => {
  const sp = new MarketSpec({ tick: 0.5, step: 0.0001, minNotional: 10 });
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: 'fsq' });
  const r = new StrategyRunner(byId('fsq'), { strategy: wants([
    { side: 'BUY', price: 59_980.37, size: 0.00029 }, { side: 'SELL', price: 60_020.12, size: 0.0002 },
    { side: 'SELL', price: 60_030, size: 0.0001 },   // 6 USD: under Paradex's 10 USD minimum
  ]), market: mk.view, oms, spec: sp });
  r.tick(1000);
  const rest = oms.resting().sort((a, b) => a.price - b.price);
  assert.deepEqual(rest.map((o) => [o.side, o.price, o.size]), [['BUY', 59_980, 0.0002], ['SELL', 60_020.5, 0.0002]]);
  for (const o of rest) assert.equal(sp.check(o), null);
  assert.equal(r.stats.tooSmall, 1);
  assert.match(r.status(1000).spec, /tick 0.5 USD/);
});

await t('runner: a taker limit is on the tick and never looser than asked; strategies read the tick from ctx.spec', () => {
  const sp = new MarketSpec({ tick: 0.5 });
  const mk = fakeMarket(), oms = new PaperOms({ idPrefix: 'tkr' });
  const r = new StrategyRunner(byId('tkr'), { strategy: wants([], [{ side: 'BUY', size: LOT, limitBps: 10 }]), market: mk.view, oms, spec: sp });
  r.tick(1000);
  const k = oms.takes[0];
  assert.equal(k.limitPx, onTick(60_010 * 1.001, 0.5, 'BUY'));
  assert.ok(k.limitPx <= 60_010 * 1.001);
  const q = new PaperOms({ idPrefix: 'fsq' });
  const f = new StrategyRunner(byId('fsq'), { strategy: fixedSpread, market: mk.view, oms: q, spec: sp });
  f.tick(1000);
  for (const o of q.resting()) assert.equal(o.price % 0.5, 0, `fixed-spread follows a 0.5 tick (${o.price})`);
});

await t('portfolio: the self-trade limit of a taker is one tick short of our other strategy, on the spec\'s tick', () => {
  const sp = new MarketSpec({ tick: 0.5 });
  const mk = fakeMarket(), pf = new Portfolio({ ...PORTFOLIO });
  const quoter = new StrategyRunner(byId('pfa'), { strategy: wants([{ side: 'SELL', price: 60_012, size: LOT }]), market: mk.view, oms: new PaperOms({ idPrefix: 'pfa' }), account: pf, spec: sp });
  quoter.tick(1000);
  const tk = new StrategyRunner({ ...byId('tkr'), account: 'portfolio' }, { strategy: wants([], [{ side: 'BUY', size: LOT, limitBps: 10 }]), market: mk.view, oms: new PaperOms({ idPrefix: 'tkr' }), account: pf, spec: sp });
  tk.tick(1000);
  assert.equal(tk.oms.takes[0].limitPx, 60_011.5);
});

await t('quoter ladder: prices on the tick, never through the best price; a 0.5 tick works too', () => {
  for (const tick of [0.1, 0.5]) {
    for (const side of ['BUY', 'SELL']) {
      const ps = ladderPrices({ side, centre: 60_000.03, halfBps: 3, depthBps: 10, levels: 5, tick, bestBid: 59_999.0, bestAsk: 60_001.0 });
      for (const p of ps) assert.equal(onTick(p, tick, side), p);
      if (side === 'BUY') assert.ok(Math.max(...ps) < 60_001); else assert.ok(Math.min(...ps) > 59_999);
    }
  }
});

// The engine reads Paradex's settings in the background and the books follow a new tick.
const { Engine } = await import('../src/worker.js');
function fakeStorage() {
  const m = new Map(); let alarm = null;
  return { m, get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); }, list: async () => new Map(), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; } };
}
await t('engine: refreshSpec reads GET /markets (public), the books and slots follow a new tick; a failed read keeps the values', async () => {
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } },
    { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later', H1_FEED: 'on', QUOTING: 'shadow', SLOT_FSQ: 'on', QUOTE_TICK: '0.1' });
  e.ensureFeed();
  try {
    assert.equal(e._spec.source, 'default');
    const urls = [];
    const ok = await e.refreshSpec(async (u) => { urls.push(String(u)); return Response.json({ results: [{ symbol: 'BTC-USD-PERP', price_tick_size: '0.5', order_size_increment: '0.00001', min_notional: '10' }] }); });
    assert.ok(ok);
    assert.match(urls[0], /\/markets\?market=BTC-USD-PERP$/);
    assert.equal(e.makerFor('pro').cfg.tick, 0.5, 'the book follows Paradex\'s tick');
    assert.equal(e._runners.fsq.spec, e._spec, 'the slots share the engine\'s spec');
    const bad = await e.refreshSpec(async () => new Response('x', { status: 500 }));
    assert.equal(bad, null);
    assert.equal(e._spec.tick, 0.5);
  } finally { e._h1?.stop(); e._busy?.stop(); }
});

await t('PR #191: the RPI maker fee comes from Paradex\'s market settings (fee_config.rpi_fee.maker_fee.fee); nonsense is ignored', () => {
  const m = (fee) => ({ symbol: 'BTC-USD-PERP', price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10', fee_config: { rpi_fee: { maker_fee: { fee } } } });
  assert.equal(rpiFeeBpsOf(m('0')), 0);
  assert.equal(rpiFeeBpsOf(m('0.00005')), 0.5);
  assert.equal(rpiFeeBpsOf(m('-0.00002')), -0.2, 'a rebate is kept');
  assert.equal(rpiFeeBpsOf(m('0.01')), null, '100 bp: not believable, ignored');
  assert.equal(rpiFeeBpsOf(m('abc')), null); assert.equal(rpiFeeBpsOf(m('')), null); assert.equal(rpiFeeBpsOf({}), null);
  const sp = new MarketSpec(); const seen = [];
  sp.feeListeners.add((x) => seen.push(x.rpiFeeBps));
  sp.update(m('0.00005')); sp.update(m('0.00005')); sp.update(m('0')); sp.update(m('nope'));
  assert.deepEqual(seen, [0.5, 0], 'told once per change; a bad answer keeps the last good fee');
  assert.equal(sp.rpiFeeBps, 0);
  assert.match(sp.describe(), /RPI maker fee 0 bp/);
  const oms = new PaperOms({ makerFeeBps: 0.5, rpiFeeBps: 0.5 }), cfg = { rpiFeeBps: 0.5 };
  assert.equal(applyRpiFee(oms, cfg, null), false); assert.equal(oms.rpiFeeBps, 0.5, 'not read yet: fallback stays');
  assert.equal(applyRpiFee(oms, cfg, 0, 0.5), true);
  assert.equal(oms.rpiFeeBps, 0.5, 'Thierry 9 Dec: never below the 0.5 bp floor until our own RPI fill proves the rate');
  assert.equal(cfg.rpiFeeParadex, 0); assert.equal(cfg.rpiFeeFrom, 'assumed');
  assert.match(rpiFeeText(cfg), /0\.5 bp assumed \(Paradex's market setting says 0 bp, not proven for our account\)/);
  applyRpiFee(oms, cfg, 0.8, 0.5);
  assert.equal(oms.rpiFeeBps, 0.8, 'a higher Paradex rate is charged'); assert.equal(cfg.rpiFeeFrom, 'paradex');
  applyRpiFee(oms, cfg, 0, 0);
  assert.equal(oms.rpiFeeBps, 0, 'no floor: Paradex\'s value');
  assert.equal(oms.makerFeeBps, 0.5, 'the Pro maker fee is untouched');
});

await t('PR #191: /replay settings carry the live RPI fee when the engine has read it; quoteConfig says where it came from', () => {
  const base = { QUOTE_RPI_FEE_BPS: '0.5', QUOTE_RPI: 'on', QUOTING: 'shadow' };
  assert.equal(withLiveRpiFee(base, null), base); assert.equal(withLiveRpiFee(base, { rpiFeeBps: null }), base);
  const s = withLiveRpiFee(base, { rpiFeeBps: 0 });
  assert.equal(s.QUOTE_RPI_FEE_BPS, '0.5', 'floor kept'); assert.equal(s.QUOTE_RPI_FEE_PARADEX, '0');
  const c = quoteConfig(s); assert.equal(c.rpiFeeBps, 0.5); assert.equal(c.rpiFeeFrom, 'assumed'); assert.equal(c.rpiFeeParadex, 0);
  const hi = quoteConfig(withLiveRpiFee(base, { rpiFeeBps: 0.7 }));
  assert.equal(hi.rpiFeeBps, 0.7); assert.equal(hi.rpiFeeFrom, 'paradex');
  assert.equal(base.QUOTE_RPI_FEE_PARADEX, undefined, 'the original is not changed');
  assert.equal(quoteConfig(base).rpiFeeFrom, 'assumed'); assert.equal(quoteConfig(base).rpiFeeParadex, null);
});

await t('PR #191 engine: the RPI paper books read Paradex\'s RPI fee hourly, never charge below 0.5 bp; the Pro book is untouched', async () => {
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } },
    { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later', H1_FEED: 'on', QUOTING: 'shadow', SLOT_FSQ: 'on', QUOTE_TICK: '0.1', QUOTE_RPI_FEE_BPS: '0.5', QUOTE_MAKER_FEE_BPS: '0.5' });
  e.ensureFeed();
  try {
    assert.equal(e.makerFor('rpi').oms.rpiFeeBps, 0.5, 'fallback until read');
    await e.refreshSpec(async () => Response.json({ results: [{ symbol: 'BTC-USD-PERP', price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10', fee_config: { rpi_fee: { maker_fee: { fee: '0' } } } }] }));
    assert.equal(e.makerFor('rpi').oms.rpiFeeBps, 0.5, 'Paradex says 0: the 0.5 floor stays'); assert.equal(e.makerFor('rpi').cfg.rpiFeeParadex, 0);
    assert.equal(e.makerFor('rpinohang').cfg.rpiFeeParadex, 0);
    assert.equal(e.makerFor('pro').oms.makerFeeBps, 0.5); assert.equal(e.makerFor('pro').cfg.rpiFeeParadex, null, 'the Pro book is untouched');
    await e.refreshSpec(async () => Response.json({ results: [{ symbol: 'BTC-USD-PERP', price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10', fee_config: { rpi_fee: { maker_fee: { fee: '0.0001' } } } }] }));
    assert.equal(e.makerFor('rpi').oms.rpiFeeBps, 1, 'a higher Paradex rate is charged'); assert.equal(e.makerFor('rpi').cfg.rpiFeeFrom, 'paradex');
    assert.equal(e._runners.fsq.oms.rpiFeeBps, 1, 'a solo Pro slot too');
  } finally { e._h1?.stop(); e._busy?.stop(); }
});

if (fails) { console.log(`${fails} market-spec test(s) FAILED`); process.exit(1); }
