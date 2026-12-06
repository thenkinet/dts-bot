// Step 2 (PR #60): quoting on the contract's defaults, in shadow. Pure maths, the paper order book, the
// Maker's loop, its wiring to the live feed, and a replayed session. Nothing here touches the network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { betaShape, betaCdf, levelWeights, allocateLots, profileLots } from '../src/profile.js';
import { PriceRange, restFor, contractParams, applyVeto, quoteConfig, lean, sideModes, ladderPrices, quoteBook, diffOrders, widths, Volatility, Premium, centre, CONTRACT } from '../src/quoter.js';
import { PaperOms } from '../src/paper-oms.js';
import { Maker, marketFromFeed, attachMaker, describeMaker, describeBooks } from '../src/maker.js';
import { BOOKS, BOOK_LABEL, parseBook, bookPrefixes } from '../src/dashboard.js';
import { Observer, h1Config, snapshotsCsv } from '../src/recorder.js';
import { synthetic, runSession, fromCsv, summaryLine, SUMMARY_HEAD, BASE_ENV as WR } from './quote-replay.mjs';
const WR_MAX = Number(WR.MAX_POSITION);
import { SNAPSHOT_COLS } from '../src/feed.js';
import * as RQ from '../src/replay-quotes.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

// Nothing in this file may reach the network.
globalThis.fetch = () => { throw new Error('network used in a step-2 test'); };

const ENV = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
const cfg = quoteConfig(ENV);

await t('Beta CDF matches the exact binomial sum for whole-number shapes', () => {
  const C = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return r; };
  const exact = (x, a, b) => { const n = a + b - 1; let s = 0; for (let j = a; j <= n; j++) s += C(n, j) * x ** j * (1 - x) ** (n - j); return s; };
  for (const [a, b] of [[1, 1], [2, 3], [5, 10], [13, 2], [25, 25]]) for (const x of [0.05, 0.2, 0.5, 0.77, 0.99]) near(betaCdf(x, a, b), exact(x, a, b), 1e-10, `I(${x}; ${a}, ${b})`);
  near(betaCdf(0.3, 2.5, 1.7) + betaCdf(0.7, 1.7, 2.5), 1, 1e-12, 'symmetry with non-whole shapes');
});

await t('Mode and concentration: κ = a + b, the peak at the mode, κ <= 2 flat', () => {
  const s = betaShape(0.25, 10); near(s.a + s.b, 10, 1e-12); near((s.a - 1) / (s.a + s.b - 2), 0.25, 1e-12);
  assert.deepEqual(betaShape(0.9, 1), { a: 1, b: 1 }, 'κ = 1 (the contract allows it) is flat');
  const w = levelWeights(5, betaShape(0.5, 5));
  near(w.reduce((a, b) => a + b, 0), 1, 1e-12); near(w[0], w[4], 1e-12, 'symmetric'); assert.ok(w[2] > w[1] && w[1] > w[0]);
  const flat = levelWeights(4, betaShape(0, 2)); for (const x of flat) near(x, 0.25, 1e-12);
  const tight = levelWeights(5, betaShape(0, 40)); assert.ok(tight[0] > 0.9, 'high κ and mode 0 bunch at the nearest level');
});

await t('Lots: whole orders that always add up; ties go to the nearer level', () => {
  for (const lots of [0, 1, 2, 7, 23]) assert.equal(allocateLots(levelWeights(5, betaShape(0.3, 7)), lots).reduce((a, b) => a + b, 0), lots);
  assert.deepEqual(allocateLots([0.25, 0.25, 0.25, 0.25], 2), [1, 1, 0, 0]);
  assert.deepEqual(profileLots({ levels: 5, mode: 0, kappa: 50, lots: 2 }), [2, 0, 0, 0, 0]);
});

await t('Contract: defaults without a signal, clamped values, expiry by ttl_s, seconds or ms', () => {
  assert.deepEqual(contractParams(null, 0), { qstar: 0, omega: 0, kappa: 5, src: 'defaults', reason: 'no signal' });
  const now = 1_800_000_000_000;
  const p = contractParams({ id: 'x', qstar: -3, omega: 0.4, kappa: 500, ts: now / 1000, ttl_s: 60 }, now + 1000);
  assert.deepEqual([p.qstar, p.omega, p.kappa, p.src], [-1, 0.4, 50, 'signal']);
  assert.equal(contractParams({ qstar: 1, ts: now, ttl_s: 60 }, now + 61_000).src, 'defaults');
  assert.equal(contractParams({ omega: 'junk', ts: now, ttl_s: 60 }, now).omega, 0, 'unreadable -> default');
  assert.equal(CONTRACT.kappa.def, 5);
});

await t('CRO veto only reduces risk', () => {
  const p = { qstar: 0.8, omega: 0, kappa: 5 };
  const v = applyVeto(p, { widen: 0.2, size: 3, qstarCap: 0.5 });
  assert.deepEqual([v.widen, v.sizeMult, v.qstar, v.paused], [1, 1, 0.5, false], 'narrowing and enlarging are ignored');
  assert.equal(applyVeto(p, { pause: true }).paused, true);
  assert.equal(applyVeto(p, { widen: 3 }).widen, 3);
});

await t('Inventory skew: long leans to sell (asks nearer), short to buy; ω adds; clamped', () => {
  assert.equal(lean({ x: 0 }), 0);
  assert.ok(lean({ x: 0.5 }) < 0); assert.ok(lean({ x: -0.5 }) > 0);
  assert.equal(lean({ omega: 1, x: -1 }), 1, 'clamped');
  assert.equal(lean({ qstar: 0.5, x: 0.5 }), 0, 'at the target: no pull');
  const m = sideModes(-1, 0.5); assert.deepEqual(m, { bid: 1, ask: 0 }, 'lean -1: ask peak at the nearest level, bid peak farthest');
});

await t('Widths: the widest of floor, volatility and spread; the veto only widens', () => {
  const w = widths(cfg, { sigma1sBps: 1, apiSpreadBps: 16 });
  assert.equal(w.halfBps, 4); assert.equal(w.why, 'spread');
  assert.equal(widths(cfg, { sigma1sBps: 10, apiSpreadBps: 16 }).why, 'vol');
  assert.equal(widths(cfg, { sigma1sBps: null, apiSpreadBps: null }).halfBps, 3);
  assert.equal(widths(cfg, { sigma1sBps: 1, apiSpreadBps: 4, widen: 2 }).halfBps, 6);
  const v = new Volatility({ halfLifeMs: 1000 });
  for (let i = 0; i <= 100; i++) v.update(i * 100, 100_000 * (1 + (i % 2 ? 1e-4 : 0)));   // ±1 bp every 100 ms
  near(v.sigma1s(), Math.sqrt(10), 0.2, 'bp per sqrt(s)');
});

await t('Centre: Binance reference plus Paradex premium by default; API or Retail VAMP by choice', () => {
  const pr = new Premium(60_000); pr.update(0, 100_030, 100_000);
  const m = { reference: { src: 'perp', price: 100_000 }, apiVamp: 100_050, retailVamp: 100_020 };
  near(centre(cfg, m, pr).price, 100_030, 1e-6);
  assert.equal(centre({ ...cfg, fair: 'api-vamp' }, m, pr).price, 100_050);
  assert.equal(centre({ ...cfg, fair: 'retail-vamp' }, m, pr).price, 100_020);
  assert.equal(centre(cfg, { reference: null }, pr), null);
  assert.equal(quoteConfig({ QUOTE_FAIR: 'bogus' }).fair, 'reference');
});

await t('Ladder: bids below and asks above the centre, on the tick, never crossing Paradex', () => {
  const b = ladderPrices({ side: 'BUY', centre: 100_000, halfBps: 3, depthBps: 10, levels: 5, tick: 0.1, bestBid: 99_900, bestAsk: 100_010 });
  assert.equal(b.length, 5); assert.ok(b.every((p) => p <= 99_970 && Math.abs(p * 10 - Math.round(p * 10)) < 1e-6));
  assert.ok(b[0] > b[4], 'nearest first');
  const crossed = ladderPrices({ side: 'BUY', centre: 100_000, halfBps: 3, depthBps: 0, levels: 1, tick: 0.1, bestAsk: 99_950 });
  assert.deepEqual(crossed, [99_949.9], 'kept one tick under the best ask (would rest as post-only)');
});

await t('Budget: if every quote filled, |position| would still be <= MAX_POSITION', () => {
  const base = { centre: 100_000, halfBps: 3, depthBps: 10, bestBid: 99_900, bestAsk: 100_100, hanging: [], params: { qstar: 0, omega: 0, kappa: 5 } };
  const size = (b, side) => b.orders.filter((o) => o.side === side).reduce((a, o) => a + o.size, 0);
  const flat = quoteBook(cfg, { ...base, position: 0 });
  near(size(flat, 'BUY'), 0.0004, 1e-12); near(size(flat, 'SELL'), 0.0004, 1e-12);
  const full = quoteBook(cfg, { ...base, position: 0.0004 });
  assert.equal(size(full, 'BUY'), 0, 'full long: no bids'); near(size(full, 'SELL'), 0.0004, 1e-12);
  const hung = quoteBook(cfg, { ...base, position: 0.0002, hanging: [{ side: 'SELL', size: 0.0002 }] });
  near(size(hung, 'SELL'), 0.0002, 1e-12, 'sideMax 0.0004 includes the 0.0002 exit');
  const fl = quoteBook(cfg, { ...base, position: 0, inflight: [{ side: 'BUY', remaining: 0.0002 }] });
  near(size(fl, 'BUY'), 0.0002, 1e-12, 'a bid whose cancel has not landed still counts');
  assert.equal(quoteBook(cfg, { ...base, position: 0, block: { BUY: true } }).orders.filter((o) => o.side === 'BUY').length, 0);
});

await t('Diff: close resting orders keep their queue place; others are cancelled and replaced', () => {
  const resting = [{ id: 'a', side: 'BUY', price: 99_970, size: 0.0002 }, { id: 'b', side: 'SELL', price: 100_030, size: 0.0002 }];
  const d = diffOrders(resting, [{ side: 'BUY', price: 99_971, size: 0.0002 }, { side: 'SELL', price: 100_060, size: 0.0002 }], { tolBps: 1, centre: 100_000 });
  assert.deepEqual(d.keep.map((o) => o.id), ['a']); assert.deepEqual(d.cancel.map((o) => o.id), ['b']); assert.equal(d.place[0].price, 100_060);
});

await t('Paper book: rests after the ack, fills on a trade through our price, a late cancel can still be hit', () => {
  const fills = [];
  const o = new PaperOms({ ackMs: 14, cancelMs: 11, onFill: (f) => fills.push(f) });
  const id = o.place({ side: 'BUY', price: 100, size: 0.0002 }, 0);
  assert.equal(o.onTrade({ at: 10, px: 99, sz: 1, side: 'SELL' }).length, 0, 'not resting yet');
  assert.equal(o.onTrade({ at: 20, px: 101, sz: 1, side: 'SELL' }).length, 0, 'traded above our bid');
  assert.equal(o.onTrade({ at: 20, px: 100, sz: 1, side: 'BUY' }).length, 0, 'a taker buy never hits a bid');
  o.cancel(id, 30);
  assert.equal(o.onTrade({ at: 35, px: 100, sz: 0.0001, side: 'SELL' }).length, 0, 'PR #165: a trade AT our price fills nothing');
  assert.equal(o.onTrade({ at: 35, px: 99.9, sz: 0.0001, side: 'SELL' }).length, 1, 'cancel still on its way');
  assert.equal(o.position, 0.0001); assert.equal(o.inflight(36).length, 1);
  assert.equal(o.onTrade({ at: 45, px: 99, sz: 1, side: 'SELL' }).length, 0, 'cancel landed');
  near(o.pnl(100), -0.0001 * 100 * 0.5e-4, 1e-12, 'only the maker fee');
  assert.equal(fills.length, 1);
});

// A small hand-driven market for the Maker.
function rig(env = {}) {
  let clock = 1_000_000;
  const m = { ok: true, ref: 100_000, level: 100_030, bid: 99_950, ask: 100_110 };
  const market = {
    gate: () => ({ ok: m.ok, reasons: m.ok ? [] : ['Paradex best/book stale'], reference: { src: 'perp', price: m.ref } }),
    snapshot: () => ({ reference: { src: 'perp', price: m.ref }, apiVamp: m.level, apiBid: m.bid, apiAsk: m.ask, apiSpreadBps: ((m.ask - m.bid) / m.level) * 1e4, retailMid: m.level, retailVamp: m.level }),
  };
  const oms = new PaperOms({ now: () => clock });
  const mk = new Maker(quoteConfig({ ...ENV, ...env }), { market, oms, now: () => clock });
  return { m, oms, mk, at: () => clock, go: (ms) => { clock += ms; return clock; } };
}

await t('Maker: quotes both sides on the defaults around the reference + premium', () => {
  const r = rig();
  const d = r.mk.tick(r.go(100));
  assert.equal(d.quoting, true); assert.equal(d.params.src, 'defaults'); near(d.centre.price, 100_030, 1e-6);
  const rest = r.oms.resting();
  assert.ok(rest.some((o) => o.side === 'BUY') && rest.some((o) => o.side === 'SELL'));
  assert.ok(rest.every((o) => (o.side === 'BUY' ? o.price < 100_030 : o.price > 100_030)));
  r.mk.tick(r.go(100));
  assert.equal(r.oms.counts.placed, rest.length, 'nothing moved: nothing re-sent');
  assert.match(describeMaker(r.mk.status()), /SHADOW[\s\S]*Would rest now[\s\S]*bid/);
});

await t('Maker: the gate closing pulls everything, hanging exits included', () => {
  const r = rig();
  r.mk.tick(r.go(100));
  r.m.ok = false;
  const d = r.mk.tick(r.go(100));
  assert.equal(d.quoting, false); assert.equal(r.oms.resting().length, 0);
  assert.match(describeMaker(r.mk.status()), /NOT quoting \(Paradex best\/book stale\)/);
});

await t('Fast cancel: a 2 bp Binance drop within 200 ms pulls the bids at once and keeps them out 1 s', () => {
  const r = rig();
  r.mk.tick(r.go(100));
  r.mk.onReference(r.go(10), 100_000);
  const hit = r.mk.onReference(r.go(50), 99_975);   // -2.5 bp in 50 ms
  assert.equal(hit.side, 'BUY'); assert.ok(hit.cancelled > 0);
  assert.equal(r.oms.resting().filter((o) => o.side === 'BUY').length, 0);
  assert.ok(r.oms.resting().some((o) => o.side === 'SELL'), 'asks stay');
  r.m.ref = 99_975;
  r.mk.tick(r.go(100));
  assert.equal(r.oms.resting().filter((o) => o.side === 'BUY').length, 0, 'still in cooldown');
  r.mk.tick(r.go(1000));
  assert.ok(r.oms.resting().some((o) => o.side === 'BUY'), 'back after the cooldown');
  assert.equal(r.mk.onReference(r.go(300), 99_976), null, 'small moves do nothing');
  // exits stay by default in code, and go too with QUOTE_HANG_FAST_CANCEL = "on"
  for (const [env, stays] of [[{}, true], [{ QUOTE_HANG_FAST_CANCEL: 'on' }, false]]) {
    const q = rig(env);
    q.mk.tick(q.go(100));
    const b = q.oms.resting().filter((o) => o.side === 'BUY').sort((x, y) => y.price - x.price)[0];
    q.oms.onTrade({ at: q.go(20), px: b.price - 0.1, sz: 0.0002, side: 'SELL' });
    q.mk.onReference(q.go(10), 100_000); q.mk.onReference(q.go(50), 100_030);   // +3 bp: asks pulled
    assert.equal(q.oms.resting().some((o) => o.role === 'hang'), stays, JSON.stringify(env));
  }
});

await t('Hanging orders: a bid fill leaves a reduce-only exit where the paired ask was; it never outgrows the position', () => {
  const r = rig();
  r.mk.tick(r.go(100));
  const bid = r.oms.resting().filter((o) => o.side === 'BUY').sort((a, b) => b.price - a.price)[0];
  r.oms.onTrade({ at: r.go(20), px: bid.price - 0.1, sz: 0.0002, side: 'SELL' });
  assert.equal(r.oms.position, 0.0002);
  const exit = r.oms.resting().find((o) => o.role === 'hang');
  assert.equal(exit.side, 'SELL'); near(exit.price, bid.price * 1.0008, 0.11, 'half 4 bp: 8 bp above the fill'); assert.equal(exit.size, 0.0002);
  r.mk.tick(r.go(100));
  assert.ok(r.oms.resting().some((o) => o.id === exit.id), 'the ladder leaves it alone');
  const ladderAsk = r.oms.resting().filter((o) => o.side === 'SELL' && o.role === 'ladder').reduce((a, o) => a + o.size, 0);
  near(ladderAsk + exit.size, 0.0004, 1e-12, 'asks never more than one side\'s maximum');
  // a ladder ask closes the position instead: the exit goes at the next tick
  const la = r.oms.resting().filter((o) => o.side === 'SELL' && o.role === 'ladder').sort((a, b) => a.price - b.price)[0];
  if (la.price < exit.price) {
    r.oms.onTrade({ at: r.go(20), px: la.price + 0.1, sz: 0.0002, side: 'BUY' });
    r.mk.tick(r.go(100));
    assert.ok(!r.oms.resting().some((o) => o.id === exit.id), 'exit dropped once flat');
  }
  // old exits go too
  const r2 = rig({ QUOTE_HANG_MAX_S: '2' });
  r2.mk.tick(r2.go(100));
  const b2 = r2.oms.resting().filter((o) => o.side === 'BUY').sort((a, b) => b.price - a.price)[0];
  r2.oms.onTrade({ at: r2.go(20), px: b2.price - 0.1, sz: 0.0002, side: 'SELL' });
  r2.mk.tick(r2.go(2500));
  assert.equal(r2.oms.resting().filter((o) => o.role === 'hang').length, 0, 'dropped after QUOTE_HANG_MAX_S');
});

await t('Settings: off unless QUOTING = "shadow"; wrangler.toml turns shadow on; no live mode exists', () => {
  assert.equal(quoteConfig({}).mode, 'off'); assert.equal(quoteConfig({ QUOTING: 'live' }).mode, 'off');
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /^QUOTING = "shadow"/m);
  assert.equal(quoteConfig({ QUOTE_HANG_FAST_CANCEL: 'on' }).hangFastCancel, true); assert.equal(quoteConfig({}).hangFastCancel, false);
  assert.match(toml, /^MAX_POSITION = "0\.002"/m, 'limit as Thierry set it in PR #75 (10 lots); changed only by his PR');
});

await t('No order path: the step-2 files import no Paradex client, signer or fetch', () => {
  for (const f of ['maker.js', 'quoter.js', 'profile.js', 'paper-oms.js']) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /paradex-client|paradex-sign|executor\.js|fetch\s*\(|WebSocket/, f);
  }
});

await t('Live wiring: the Observer ticks the Maker; Binance prices and Paradex trades reach it at once', () => {
  let clock = 2_000_000;
  const obs = new Observer(h1Config({ H1_FEED: 'on' }), { now: () => clock, fetchFn: async () => ({ status: 503 }), setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  const oms = new PaperOms({ now: () => clock });
  const mk = new Maker(quoteConfig(ENV), { market: marketFromFeed(obs), oms, now: () => clock });
  attachMaker(obs, mk);
  const f = obs.feed;
  const feedAll = () => {
    f.onBinance({ kind: 'bbo', symbol: 'USDCUSDT', bid: 1, ask: 1, at: clock });
    f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: 99_999, ask: 100_001, at: clock });
    f.onParadex('bbo', { bid: '99950', ask: '100110', bid_size: '1', ask_size: '1', last_updated_at: clock }, clock);
    f.onParadex('order_book', { update_type: 's', inserts: [{ side: 'BUY', price: '99950', size: '1' }, { side: 'SELL', price: '100110', size: '1' }], last_updated_at: clock }, clock);
    f.onParadex('order_book_retail', { update_type: 's', inserts: [{ side: 'BUY', price: '100029', size: '1' }, { side: 'SELL', price: '100031', size: '1' }], last_updated_at: clock }, clock);
  };
  feedAll(); clock += 100; feedAll(); obs.tick(clock);
  assert.equal(mk.last.quoting, true, JSON.stringify(mk.last)); assert.equal(mk.last.centre.src, 'reference (spot-raw)');
  near(mk.last.centre.price, 100_030, 0.5);
  const bid = oms.resting().filter((o) => o.side === 'BUY').sort((a, b) => b.price - a.price)[0];
  clock += 50;
  f.onParadex('trades', { id: 't1', price: String(bid.price - 0.1), size: '0.0002', side: 'SELL', created_at: clock }, clock);
  assert.equal(oms.position, 0.0002, 'paper fill from a live trade');
  clock += 10;
  f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: 99_970, ask: 99_972, at: clock });   // -3 bp
  assert.equal(mk.block.BUY > clock, true, 'fast cancel from a live Binance price');
  obs.stop();
});

await t('Tuning record (PR #66): each order\'s life and how it ended, the centre at each fill, its 1 s and 10 s moves, the minute\'s activity', () => {
  let clock = 2_000_000;
  const obs = new Observer(h1Config({ H1_FEED: 'on' }), { now: () => clock, fetchFn: async () => ({ status: 503 }), setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  const oms = new PaperOms({ now: () => clock });
  const mk = new Maker(quoteConfig(ENV), { market: marketFromFeed(obs), oms, now: () => clock });
  attachMaker(obs, mk);
  const f = obs.feed;
  const feedAll = (px = 100_000) => {
    f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: px - 1, ask: px + 1, at: clock });
    f.onParadex('bbo', { bid: String(px - 50), ask: String(px + 110), bid_size: '1', ask_size: '1', last_updated_at: clock }, clock);
    f.onParadex('order_book', { update_type: 's', inserts: [{ side: 'BUY', price: String(px - 50), size: '1' }, { side: 'SELL', price: String(px + 110), size: '1' }], last_updated_at: clock }, clock);
    f.onParadex('order_book_retail', { update_type: 's', inserts: [{ side: 'BUY', price: String(px + 29), size: '1' }, { side: 'SELL', price: String(px + 31), size: '1' }], last_updated_at: clock }, clock);
  };
  feedAll(); clock += 100; feedAll(); obs.tick(clock);
  const c0 = mk.last.centre.price;
  const bid = oms.resting().filter((o) => o.side === 'BUY').sort((a, b) => b.price - a.price)[0];
  clock += 50;
  f.onParadex('trades', { id: 't1', price: String(bid.price - 0.1), size: String(bid.size), side: 'SELL', created_at: clock }, clock);
  const fill = obs.fills[0];
  assert.equal(fill.length, 7); assert.equal(fill[5], c0, 'centre at the fill'); assert.ok(fill[6] > 0, 'fee');
  const filled = obs.orders.find((o) => o[7] === 1);
  assert.ok(filled && filled[3] === bid.price && filled[5] === bid.size, 'the filled order, how = 1');
  // 12 s of ticks with the price up 5 bp after 2 s (a fast cancel on the asks), then flat.
  for (let i = 0; i < 120; i++) { clock += 100; feedAll(i >= 20 ? 100_050 : 100_000); obs.tick(clock); }
  assert.equal(obs.marks.length, 0, 'PR #99: the mark row waits for its 5 min markout');
  assert.ok(obs.orders.some((o) => o[7] === 2 && o[2] === -1), 'asks pulled by the fast cancel, how = 2');
  const act = obs.actRow(true);
  assert.equal(act.length, 11); assert.ok(act[0] >= 121 && act[2] >= 1 && act[5] === 1, String(act));
  assert.ok(act[9] >= 1 && act[8] + act[9] + act[10] <= act[4], 'PR #104: cancels by reason (toxic = the fast cancel)');
  let i = 0;
  for (; i < 3000 && !obs.marks.length; i++) { clock += 100; feedAll(100_050); obs.tick(clock); }
  assert.equal(obs.marks.length, 1, 'one fill, one mark row after 5 min');
  assert.ok(clock - fill[0] >= 300_000 && clock - fill[0] < 300_200, `saved as its 5 min markout falls due (${clock - fill[0]} ms)`);
  assert.equal(obs.unsaved().marks.length, 1);
  const [at, side, price, , m1, m10, edge, m5, m30, m60, m300, rpi] = obs.marks[0];
  assert.equal(at, fill[0]); assert.equal(side, 1); assert.equal(price, bid.price); assert.equal(rpi, 0);
  assert.ok(Math.abs(edge - ((c0 - bid.price) / bid.price) * 1e4) < 0.01, `edge = spread captured vs the centre (${edge})`);
  assert.ok(Math.abs(m1 - edge) < 0.05, `1 s: the reference had not moved yet (${m1} vs ${edge})`);
  for (const m of [m5, m10, m30, m60, m300]) assert.ok(Math.abs(m - (edge + 5)) < 0.1, `then the Binance price rose 5 bp: in our favour (${m})`);

  obs.stop();
});

await t('Replay of exported rows: the /h1/export CSV runs through the same loop', () => {
  const rows = [];
  for (let i = 0; i < 600; i++) {
    const t0 = 1_800_000_000_000 + i * 100, px = 90_000 + Math.sin(i / 50) * 20;
    const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
    Object.assign(r, { t: t0, bid: px * 0.9992, ask: px * 1.0008, fair: px, binanceUsd: px * 0.9997, perpUsd: i > 300 ? px * 0.9997 : null, retailBid: px - 0.5, retailAsk: px + 0.5 });
    rows.push(SNAPSHOT_COLS.map((c) => r[c]));
  }
  const csv = snapshotsCsv([{ cols: SNAPSHOT_COLS, rows }]);
  const trades = 't,at,price,size,side\n' + Array.from({ length: 30 }, (_, k) => { const at = 1_800_000_000_000 + 1000 + k * 1900; return `${at},${at},${(90_000 + Math.sin((k * 19) / 50) * 20 + (k % 2 ? 80 : -80)).toFixed(1)},0.001,${k % 2 ? 1 : -1}`; }).join('\n');
  const r = runSession(fromCsv(csv, trades));
  assert.ok(r.st.stats.quoting > 500, `quoted ${r.st.stats.quoting} ticks`);
  assert.ok(r.st.counts.fills > 0);
  assert.ok(Math.abs(r.st.position) <= WR_MAX + 1e-12);
});

await t('Replayed 30-minute session: within limits, fast cancel avoids picked-off fills', () => {
  const ev = synthetic();
  const W = { QUOTE_HANG_FAST_CANCEL: 'on' };   // as in wrangler.toml
  const on = runSession(ev, W), off = runSession(ev, { ...W, QUOTE_FAST_CANCEL_BPS: 'off' });
  console.log(`      ${SUMMARY_HEAD}\n      ${summaryLine('defaults', on)}\n      ${summaryLine('fast cancel off', off)}`);
  for (const r of [on, off]) assert.ok(r.st.stats.maxAbsPos <= WR_MAX + 1e-12, `max position ${r.st.stats.maxAbsPos}`);
  assert.ok(on.informedHit <= off.informedHit, 'fewer fills from the fast traders');
  assert.ok(on.st.stats.fastCancels > 10);
  assert.equal(on.st.stats.onDefaults, on.st.stats.quoting, 'no signal: always on the defaults');
});

await t('Limit holds while orders are replaced: cancelled-but-not-landed orders count (PR #62 fix)', () => {
  const r = rig();
  r.mk.tick(r.go(100));
  const before = r.oms.resting().filter((o) => o.side === 'BUY').reduce((a, o) => a + o.remaining, 0);
  near(before, 0.0004, 1e-12);
  r.m.ref = 99_900; r.m.level = 99_930;   // a 10 bp move: every bid is replaced in one tick
  r.mk.tick(r.go(100));
  const t0 = r.at();
  const canFill = [...r.oms.resting(), ...r.oms.inflight(t0)].filter((o) => o.side === 'BUY').reduce((a, o) => a + o.remaining, 0);
  assert.ok(canFill <= 0.0004 + 1e-12, `bids that can still fill: ${canFill}`);
  r.mk.tick(r.go(100));   // cancels have landed: the new bids go out in full
  near(r.oms.resting().filter((o) => o.side === 'BUY').reduce((a, o) => a + o.remaining, 0), 0.0004, 1e-12);
});

await t('/replay and /export settings: hours parsed and capped, whole-minute windows, file names', async () => {
  const { parseHours, window, fileName } = await import('../src/data-jobs.js');
  assert.equal(parseHours('12h', 2, 12), 12); assert.equal(parseHours('6', 2, 12), 6); assert.equal(parseHours('90m', 2, 12), 1.5);
  assert.equal(parseHours('', 2, 12), 2); assert.equal(parseHours('99h', 2, 12), 12); assert.equal(parseHours('junk', 2, 12), 2);
  const w = window(2, Date.UTC(2026, 10, 30, 7, 0, 30));
  assert.equal(w.to, Date.UTC(2026, 10, 30, 7, 1)); assert.equal(w.to - w.from, 2 * 3_600_000);
  assert.equal(fileName('rows', w.from, w.to), 'dts-rows_2026-11-30_0501-0701UTC.csv.gz');
});

await t('Stored replay over hours: read a slice at a time, every setting within the limit', async () => {
  const { replayStored, replayVariants, describeReplay } = await import('../src/replay-quotes.js');
  const { fakeStore } = await import('./bench-replay.mjs');
  const { BASE_ENV } = await import('./quote-replay.mjs');
  let pauses = 0;
  const out = await replayStored({ ...fakeStore(1), variants: replayVariants(BASE_ENV), pause: async () => { pauses++; } });
  assert.equal(pauses, 30, '2-minute slices (PR #150; 10 before)'); assert.equal(out.rows, 36_000);
  for (const r of out.runs) assert.ok(r.st.stats.maxAbsPos <= r.cfg.maxPosition + 1e-12 && r.cfg.maxPosition <= 5 * WR_MAX + 1e-12, `${r.label}: ${r.st.stats.maxAbsPos}`);   // PR #93: each row within its own limit (max pos x2/x5 rows)
  assert.match(describeReplay(out), /Replay of 1\.0 h recorded \(36,000 rows/);
  assert.match(describeReplay({ rows: 0, trades: 0, from: 0, to: 3_600_000, runs: [{ st: { stats: { ticks: 0 } } }] }), /no saved rows/);
});

await t('PR #73 fill rate: fills per hour over the window, never from a too-short span', async () => {
  const { FillRate, fillTargetMult } = await import('../src/quoter.js');
  const r = new FillRate(60 * 60_000, 0);
  assert.equal(r.warm(5 * 60_000), false); assert.equal(r.warm(10 * 60_000), true);
  r.add(60_000); near(r.perHour(2 * 60_000), 6, 1e-9, 'one fill in the first minutes counts over 10 min, not 1');
  for (let i = 0; i < 5; i++) r.add(30 * 60_000 + i);
  near(r.perHour(60 * 60_000), 6, 1e-9, '6 in the last hour'); near(r.perHour(90 * 60_000 - 10), 5, 1e-9, 'the old one left the window');
  const c = quoteConfig({ ...ENV });
  assert.equal(c.fillTargetPerH, 3); assert.equal(fillTargetMult(c, 3), 1);
  assert.equal(fillTargetMult(c, 0), 0.5, 'no fills: as tight as allowed'); assert.equal(fillTargetMult(c, 100), 2, 'far too many: as wide as allowed');
  near(fillTargetMult(c, 12), 2, 1e-12); near(fillTargetMult(c, 1.5), Math.SQRT1_2, 1e-12);
  assert.equal(fillTargetMult(quoteConfig({ ...ENV, QUOTE_FILL_TARGET_PER_H: '0' }), 0), 1, 'target 0 = fixed width');
});

await t('PR #73 widths: the fill rate scales the base, never inside the 1 s move nor below 1.5 bp; inventory widens the side that adds', () => {
  const base = widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16 });
  near(base.halfBps, 4, 1e-12); assert.equal(base.side.BUY, base.side.SELL);
  near(widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16, fillMult: 0.5 }).halfBps, 2, 1e-12, 'tighter when few fills');
  near(widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16, fillMult: 2 }).halfBps, 8, 1e-12, 'wider when many');
  const vol = widths(cfg, { sigma1sBps: 3.5, apiSpreadBps: 16, fillMult: 0.5 });
  near(vol.halfBps, 3.5, 1e-12, 'never inside the expected 1 s move'); assert.equal(vol.why, 'vol');
  const abs = widths(cfg, { sigma1sBps: 0.1, apiSpreadBps: 2, fillMult: 0.3 });
  near(abs.halfBps, 1.5, 1e-12, 'never below QUOTE_ABS_MIN_HALF_BPS'); assert.equal(abs.why, 'absolute floor');
  near(widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16, fillMult: 0.5, widen: 2 }).halfBps, 4, 1e-12, 'a veto still widens on top');
  const long = widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16, position: 0.0002 });
  near(long.side.BUY, 6, 1e-12, 'half long: bids 1.5x further'); near(long.side.SELL, 4, 1e-12, 'asks stay');
  const short = widths(cfg, { sigma1sBps: 0.5, apiSpreadBps: 16, position: -0.0004 });
  near(short.side.SELL, 8, 1e-12, 'full short: asks 2x further'); near(short.side.BUY, 4, 1e-12);
  const off = widths(quoteConfig({ ...ENV, QUOTE_INV_WIDEN: '0' }), { sigma1sBps: 0.5, apiSpreadBps: 16, position: 0.0004 });
  assert.equal(off.side.BUY, off.side.SELL, 'QUOTE_INV_WIDEN 0: as before');
  const book = quoteBook(cfg, { centre: 100_000, halfBps: 4, halfBySide: long.side, depthBps: 10, bestBid: 99_900, bestAsk: 100_100,
    position: 0.0002, hanging: [], inflight: [], params: contractParams(null), block: { BUY: false, SELL: false } });
  const bid = Math.max(...book.orders.filter((o) => o.side === 'BUY').map((o) => o.price));
  const ask = Math.min(...book.orders.filter((o) => o.side === 'SELL').map((o) => o.price));
  assert.ok(100_000 - bid >= 59.9, `nearest bid ${bid} at least 6 bp away`); assert.ok(ask - 100_000 <= 40.1 + 100_000 * 10e-4, `ask ${ask}`);
});

await t('PR #73 in the Maker: few fills tighten, many widen, a signal keeps x1; never past MAX_POSITION', () => {
  const W = { ...ENV, QUOTE_ADAPT: 'width' };
  const few = runSession(synthetic({ minutes: 120, tradeRate: 0.003 }), { ...W, QUOTE_FILL_TARGET_PER_H: '30' });
  assert.ok(few.st.avgFillMult < 0.8, `few fills vs 30/h target -> tighter (x${few.st.avgFillMult})`);
  const many = runSession(synthetic({ minutes: 60, tradeRate: 1 }), W);
  assert.ok(many.st.avgFillMult > 1.5, `hundreds of fills vs 3/h -> wider (x${many.st.avgFillMult})`);
  const fixed = runSession(synthetic({ minutes: 60, tradeRate: 1 }), { ...W, QUOTE_FILL_TARGET_PER_H: '0' });
  near(fixed.st.avgFillMult, 1, 1e-12, 'target 0 = fixed');
  for (const r of [few, many, fixed]) assert.ok(r.st.stats.maxAbsPos <= 0.0004 + 1e-12, `max position ${r.st.stats.maxAbsPos}`);
  const sig = { v: 1, ts: 1_700_000_000_000, ttl_s: 1e9, qstar: 0, omega: 0, kappa: 5 };
  const withSig = runSession(synthetic({ minutes: 30, tradeRate: 1 }), W, { signal: () => sig });
  assert.equal(withSig.st.stats.onDefaults, 0, 'all on the signal'); near(withSig.st.avgFillMult, 1, 1e-12, 'a signal: the fill rate does not move the width');
  const text = describeMaker(many.st);
  assert.match(text, /Fill rate [\d.]+\/h vs target [\d.]+\/h -> width x/); assert.match(text, /avg fill-rate factor x/);
});

await t('PR #73 κ: the fill rate moves κ (few fills -> bunched near), inventory concentrates the reducing side; always 1..50', () => {
  const c = quoteConfig({ ...ENV, QUOTE_MODE_BASE: '0', QUOTE_INV_KAPPA: '2' });
  const base = { centre: 100_000, halfBps: 4, depthBps: 10, bestBid: 99_900, bestAsk: 100_100, hanging: [], inflight: [], params: contractParams(null), block: { BUY: false, SELL: false } };
  assert.deepEqual(quoteBook(c, { ...base, position: 0 }).kappas, { BUY: 5, SELL: 5 });
  assert.deepEqual(quoteBook(c, { ...base, position: 0, kappaMult: 4 }).kappas, { BUY: 20, SELL: 20 }, 'fills at 1/4 of target: κ x4');
  assert.deepEqual(quoteBook(c, { ...base, position: 0, kappaMult: 0.25 }).kappas, { BUY: 1.3, SELL: 1.3 }, 'far too many fills: spread out');
  const long = quoteBook(c, { ...base, position: 0.0002 }).kappas;
  near(long.SELL, 10, 1e-9, 'half long: asks (reducing) x2'); near(long.BUY, 2.5, 1e-9, 'bids (adding) /2');
  const capped = quoteBook(c, { ...base, position: -0.0004, kappaMult: 4, params: { ...contractParams(null), kappa: 50 } }).kappas;
  assert.deepEqual(capped, { BUY: 50, SELL: 50 }, 'never above 50');
  const low = quoteBook(c, { ...base, position: 0.0004, kappaMult: 0.25, params: { ...contractParams(null), kappa: 1 } }).kappas;
  assert.deepEqual(low, { BUY: 1, SELL: 1 }, 'never below 1');
});

await t('PR #73 κ mode in the Maker: few fills raise κ, the width stays; /quotes says so', () => {
  const few = runSession(synthetic({ minutes: 120, tradeRate: 0.003 }), { ...ENV, QUOTE_ADAPT: 'kappa', QUOTE_FILL_TARGET_PER_H: '30', QUOTE_INV_KAPPA: '0', QUOTE_KAPPA_ADAPT_MAX: '50' });
  assert.ok(few.st.avgKappa > 8, `κ up when fills are below target (${few.st.avgKappa})`);
  const fixed = runSession(synthetic({ minutes: 120, tradeRate: 0.003 }), { ...ENV, QUOTE_ADAPT: 'kappa', QUOTE_FILL_TARGET_PER_H: '0', QUOTE_INV_KAPPA: '0' });
  near(few.st.avgHalfBps, fixed.st.avgHalfBps, 0.3, 'width not moved by the fill rate in κ mode');
  assert.ok(few.st.stats.maxAbsPos <= 0.0004 + 1e-12);
  assert.match(describeMaker(few.st), /-> κ x[\d.]+ \(above 1 = bunched nearer\)/);
});

await t('PR #73 flat quotes use the nearest level; the lean still works with QUOTE_MODE_BASE 0', () => {
  assert.deepEqual(sideModes(0, 0), { bid: 0, ask: 0 });
  assert.deepEqual(sideModes(1, 0), { bid: 0, ask: 1 }, 'want to buy: asks pushed to the far levels');
  assert.deepEqual(sideModes(-0.5, 0), { bid: 0.5, ask: 0 });
  assert.deepEqual(sideModes(0.5, 0.5), { bid: 0.25, ask: 0.75 }, 'modeBase 0.5: as before');
  const c = quoteConfig({ ...ENV, QUOTE_MODE_BASE: '0' });
  const b = quoteBook(c, { centre: 100_000, halfBps: 4, depthBps: 10, bestBid: 99_900, bestAsk: 100_100, position: 0, hanging: [], inflight: [], params: contractParams(null), block: { BUY: false, SELL: false } });
  assert.ok(b.orders.some((o) => o.side === 'BUY' && o.level === 0) && b.orders.some((o) => o.side === 'SELL' && o.level === 0), 'level 1 used on both sides');
});

await t('PR #73 slower re-quoting: a young order stays within the drift limit, never too near the centre; old ones use the tolerance', () => {
  const des = [{ side: 'BUY', price: 99_960, size: 0.0002 }];
  const o = (price, sentAt) => [{ id: 'a', side: 'BUY', price, size: 0.0002, sentAt }];
  const opt = { tolBps: 1, centre: 100_000, t: 5_000, minRestMs: 10_000, maxBps: 3, floorBps: 1.5 };
  assert.equal(diffOrders(o(99_985, 0), des, opt).keep.length, 1, '2.5 bp nearer than target, young: stays');
  assert.equal(diffOrders(o(99_955 + 30, 0), des, { ...opt, maxBps: 2 }).keep.length, 0, 'beyond the drift limit: replaced');
  assert.equal(diffOrders(o(99_900, 0), des, opt).keep.length, 1, '6 bp further out (the safe side): stays up to 9 bp');
  assert.equal(diffOrders(o(99_990, 0), [{ side: 'BUY', price: 99_985, size: 0.0002 }], opt).keep.length, 0, '1 bp from the centre: below the floor, replaced');
  assert.equal(diffOrders(o(99_985, 0), des, { ...opt, t: 20_000 }).keep.length, 0, 'old: 1 bp tolerance');
  assert.equal(diffOrders(o(99_985, 0), des, { tolBps: 1, centre: 100_000 }).keep.length, 0, 'no min rest: as before');
});

await t('PR #74 martingale: one averaging lot after the wait and the adverse move, exit moved to the new average, never past MAX_POSITION', () => {
  const env = { ...ENV, MAX_POSITION: '0.0006', QUOTE_MARTI_LEVELS: '1', QUOTE_MARTI_AFTER_S: '60', QUOTE_MARTI_STEP_BPS: '8', QUOTE_MARTI_EDGE_BPS: '1',
    QUOTE_FILL_TARGET_PER_H: '0', QUOTE_MIN_HALF_BPS: '3', QUOTE_SPREAD_MULT: '0' };
  const c = quoteConfig(env);
  let px = 100_000, clock = 0;
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(c, { market, oms, now: () => clock });
  mk.tick(0);
  oms.onTrade({ at: 100, px: 99_000, sz: 0.0002, side: 'SELL' });          // one bid fills: long 0.0002
  assert.equal(oms.position, 0.0002); near(mk.entry.qty, 0.0002, 1e-12);
  const entry = mk.entry.px;
  for (clock = 200; clock < 30_000; clock += 100) mk.tick(clock);
  assert.equal(oms.resting().filter((o) => o.role === 'avg').length, 0, 'not before QUOTE_MARTI_AFTER_S');
  px = entry * (1 - 10e-4);                                                 // 10 bp against us
  for (; clock < 65_000; clock += 100) mk.tick(clock);
  const avg = oms.resting().filter((o) => o.role === 'avg');
  assert.equal(avg.length, 1, 'one averaging order'); assert.equal(avg[0].side, 'BUY'); assert.equal(avg[0].size, 0.0002);
  const live = oms.resting().filter((o) => o.side === 'BUY').reduce((a, o) => a + o.remaining, 0);
  assert.ok(oms.position + live <= 0.0006 + 1e-12, 'all bids filling stays within MAX_POSITION');
  oms.onTrade({ at: clock, px: avg[0].price - 1, sz: 0.0002, side: 'SELL' });
  assert.ok(oms.position >= 0.0004 - 1e-12 && oms.position <= 0.0006 + 1e-12);
  assert.equal(mk.stats.martiFilled, 1);
  assert.ok(mk.entry.px < entry, 'average entry improved');
  const exit = oms.resting().filter((o) => o.role === 'hang' && o.meta?.marti);
  assert.equal(exit.length, 1); near(exit[0].price, Math.ceil(mk.entry.px * 1.0001 * 10) / 10, 0.11, 'exit at the new average + 1 bp');
  for (clock += 100; clock < 200_000; clock += 100) { px *= 0.9999; mk.tick(clock); }
  assert.equal(mk.stats.martiPlaced, 1, 'one level only'); assert.ok(mk.stats.maxAbsPos <= 0.0006 + 1e-12);
});

await t('PR #74 martingale: no room under MAX_POSITION -> nothing placed; off when QUOTE_MARTI_LEVELS 0; replay shows the risk', async () => {
  const r0 = runSession(synthetic({ minutes: 60, tradeRate: 0.01 }), { ...ENV, QUOTE_MARTI_LEVELS: '0' });
  assert.equal(r0.st.stats.martiPlaced, 0);
  const r1 = runSession(synthetic({ minutes: 60, tradeRate: 0.01 }), { ...ENV, QUOTE_MARTI_LEVELS: '2', QUOTE_MARTI_AFTER_S: '10', QUOTE_MARTI_STEP_BPS: '3' });
  assert.ok(r1.st.stats.maxAbsPos <= 0.0004 + 1e-12, `max position ${r1.st.stats.maxAbsPos}`);
  assert.ok(r1.st.stats.maxDrawdown >= 0);
  assert.equal(quoteConfig({ ...ENV, QUOTE_MARTI_LEVELS: '5' }).martiLevels, 2, 'at most 2 levels');
  const { riskLine } = await import('../src/replay-quotes.js');
  assert.match(riskLine([{ label: 'today', ...r1 }, { label: 'no martingale', ...r0 }]), /adds risk[\s\S]*Worst position [\d.]+ BTC with it, [\d.]+ without; worst drawdown \$[\d.]+ with it/);
});

await t('PR #75 order counts: placed, filled, cancelled for a new cycle, for toxic flow, for a closed gate', () => {
  const oms = new PaperOms({ now: () => 0 });
  const a = oms.place({ side: 'BUY', price: 100, size: 1 }, 0), b = oms.place({ side: 'BUY', price: 99, size: 1 }, 0);
  const c = oms.place({ side: 'SELL', price: 101, size: 1 }, 0), d = oms.place({ side: 'SELL', price: 102, size: 1 }, 0);
  oms.cancel(a, 100); oms.cancel(b, 100, 'fast'); oms.cancel(c, 100, 'flow'); oms.cancel(d, 100, 'pull');
  assert.deepEqual(oms.counts.cancelBy, { cycle: 1, toxic: 2, pull: 1 });
  oms.place({ side: 'BUY', price: 100, size: 1 }, 0);
  oms.onTrade({ at: 1000, px: 99, sz: 0.4, side: 'SELL' }); assert.equal(oms.counts.filledOrders, 0, 'partly filled is not filled');
  oms.onTrade({ at: 1001, px: 99, sz: 0.6, side: 'SELL' }); assert.equal(oms.counts.filledOrders, 1); assert.equal(oms.counts.fills, 2);
});

await t('PR #75 positions: how long each stayed open, and whether an exit closed it; lots per level vs the beta profile', () => {
  let px = 100_000, clock = 0;
  const c = quoteConfig({ ...ENV, MAX_POSITION: '0.002', QUOTE_MODE_BASE: '0', QUOTE_FILL_TARGET_PER_H: '0', QUOTE_SPREAD_MULT: '0' });
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(c, { market, oms, now: () => clock });
  mk.tick(0);
  const bid = Math.max(...oms.resting().filter((o) => o.side === 'BUY').map((o) => o.price));
  oms.onTrade({ at: 100, px: bid - 0.1, sz: 0.0002, side: 'SELL' });
  const exit = oms.resting().find((o) => o.role === 'hang');
  assert.ok(exit, 'an exit hangs');
  for (clock = 200; clock <= 45_000; clock += 100) mk.tick(clock);
  oms.onTrade({ at: 45_000, px: exit.price + 0.1, sz: 0.0002, side: 'BUY' });
  const T = mk.status(45_000).track;
  assert.equal(T.cycles.n, 1); assert.equal(T.cycles.byExit, 1); near(T.cycles.exitAvgMs, 44_900, 1, 'open from 100 ms to 45 s');
  assert.equal(T.levels.BUY.length, 5); assert.equal(T.levels.flat.length, 5);
  assert.equal(T.levels.flat.reduce((a, b) => a + b, 0), 10, '10 lots a side when flat');
  assert.ok(T.levels.flat[0] >= T.levels.flat[4], 'mode 0: most volume nearest');
  assert.ok(T.orders.placed > 0 && T.orders.cancelCycle >= 0);
  const text = describeMaker(mk.status(45_000));
  assert.match(text, /orders: placed \d+, filled \d+, cancelled \d+ \(new cycle\) \+ \d+ \(toxic flow\) \+ \d+ \(gate closed\)/);
  assert.match(text, /positions closed 1, by an exit 1; open for 45 s/);
  assert.match(text, /average lots per level, nearest first: bids [\d. ]+ · asks/);
});

await t('PR #75 martingale sized to the position (x QUOTE_MARTI_MULT), within MAX_POSITION', () => {
  const env = { ...ENV, MAX_POSITION: '0.002', QUOTE_MARTI_LEVELS: '1', QUOTE_MARTI_AFTER_S: '60', QUOTE_MARTI_STEP_BPS: '8', QUOTE_MARTI_MULT: '1',
    QUOTE_FILL_TARGET_PER_H: '0', QUOTE_SPREAD_MULT: '0' };
  let px = 100_000, clock = 0;
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(quoteConfig(env), { market, oms, now: () => clock });
  mk.tick(0);
  oms.onTrade({ at: 100, px: 98_000, sz: 0.0006, side: 'SELL' });          // long 0.0006 from the bids
  assert.equal(oms.position, 0.0006);
  px = mk.entry.px * (1 - 10e-4);
  for (clock = 200; clock < 70_000; clock += 100) mk.tick(clock);
  const avg = oms.resting().filter((o) => o.role === 'avg');
  assert.equal(avg.length, 1); assert.equal(avg[0].size, 0.0006, 'doubles the position');
  const bids = [...oms.resting(), ...oms.inflight(clock)].filter((o) => o.side === 'BUY').reduce((a, o) => a + o.remaining, 0);
  assert.ok(oms.position + bids <= 0.002 + 1e-12, `within MAX_POSITION: ${oms.position} + ${bids}`);
});

await t('PR #75 dashboard: live settings and counters (PR #77: in the Tuning table)', async () => {
  const { livePanel } = await import('../src/dashboard.js');
  const { DASHBOARD_HTML } = await import('../src/dashboard-page.js');
  const r = runSession(synthetic({ minutes: 20, tradeRate: 0.3 }), {});
  const L = livePanel(null, { status: () => r.st });
  assert.ok(L.paper.track && L.paper.track.orders.placed > 0);
  assert.equal(L.paper.limit, WR_MAX); assert.ok(L.paper.marti); assert.equal(L.paper.marti.levels, 1, 'martingale on, drawdown only (PR #79)');
  assert.ok(L.paper.now == null || (L.paper.now.kappas && L.paper.now.width));
  // PR #80: these sit in the 'Quoting now' and 'Since the engine restarted' tables on the Stats tab; explanations in Help.
  for (const k of ['Quoting now', 'id="settings"', 'Width, bp', "'κ'", 'Skew', 'Fill rate', 'MAX_POSITION', 'Martingale', 'Orders placed', 'Positions closed', 'Lots per level']) assert.ok(DASHBOARD_HTML.includes(k), k);
  assert.ok(!DASHBOARD_HTML.includes("tile('Quotes now'"), 'no settings tiles under the chart');
  const { trackLine } = await import('../src/replay-quotes.js');
  assert.match(trackLine(r), /placed \d+, filled \d+, cancelled \d+ new cycle \+ \d+ toxic flow/);
});

await t('PR #76 κ cap: fill rate and inventory push κ up to QUOTE_KAPPA_ADAPT_MAX only; a signal keeps its own κ', () => {
  const c = quoteConfig({ ...ENV, QUOTE_MODE_BASE: '0', QUOTE_INV_KAPPA: '4', QUOTE_KAPPA_ADAPT_MAX: '8' });
  const base = { centre: 100_000, halfBps: 4, depthBps: 10, bestBid: 99_900, bestAsk: 100_100, hanging: [], inflight: [], block: { BUY: false, SELL: false } };
  assert.deepEqual(quoteBook(c, { ...base, position: 0, kappaMult: 4, params: contractParams(null) }).kappas, { BUY: 8, SELL: 8 }, '5 x 4 = 20 -> 8');
  const long = quoteBook(c, { ...base, position: 0.0004, kappaMult: 1, params: contractParams(null) }).kappas;
  assert.equal(long.SELL, 8, 'reducing side x5 -> capped'); assert.equal(long.BUY, 1, 'adding side spreads out');
  const sig = quoteBook(c, { ...base, position: 0, kappaMult: 1, params: { ...contractParams(null), kappa: 20 } }).kappas;
  assert.deepEqual(sig, { BUY: 20, SELL: 20 }, 'a signal sending κ 20 is not cut');
  const lots = profileLots({ levels: 5, mode: 0, kappa: 8, lots: 10 });
  assert.ok(lots[0] < 10 && lots[1] > 0, `κ 8 still spreads over levels: ${lots}`);
});

await t('PR #76 exits: move toward the entry as they age, then a small loss; always passive; shrink instead of dropping', () => {
  const env = { ...ENV, QUOTE_HANG_DECAY_S: '600', QUOTE_HANG_LOSS_BPS: '2', QUOTE_HANG_MAX_S: '1800', QUOTE_FILL_TARGET_PER_H: '0', QUOTE_SPREAD_MULT: '0' };
  let px = 100_000, clock = 0;
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(quoteConfig(env), { market, oms, now: () => clock });
  const meta = { entry: 100_000, at: 0, startBps: 6 };
  near(mk.exitPrice(meta, 'SELL', 0, 99_000), 100_060, 0.11, 'starts at the paired quote');
  near(mk.exitPrice(meta, 'SELL', 300_000, 99_000), 100_020, 0.11, 'half way: (6 - 8 x 0.5) = 2 bp');
  near(mk.exitPrice(meta, 'SELL', 600_000, 99_000), 99_980, 0.11, 'after 10 min: entry - 2 bp');
  near(mk.exitPrice(meta, 'SELL', 600_000, 99_990), 100_005, 0.11, 'never nearer the centre than 1.5 bp (passive)');
  near(mk.exitPrice(meta, 'BUY', 600_000, 101_000), 100_020, 0.11, 'a short position: mirrored');
  mk.tick(0);
  const bid = Math.max(...oms.resting().filter((o) => o.side === 'BUY').map((o) => o.price));
  oms.onTrade({ at: 100, px: bid - 0.1, sz: 0.0002, side: 'SELL' });
  const first = oms.resting().find((o) => o.role === 'hang');
  px = first.meta.entry;                                   // price back at the entry
  for (clock = 200; clock <= 400_000; clock += 100) mk.tick(clock);
  const now = oms.resting().find((o) => o.role === 'hang');
  assert.ok(now && now.price < first.price, `the exit moved closer: ${first.price} -> ${now?.price}`);
  const sells = [...oms.resting(), ...oms.inflight(clock)].filter((o) => o.side === 'SELL' && o.role === 'hang').reduce((a, o) => a + o.remaining, 0);
  assert.ok(sells <= oms.position + 1e-12, 'exits never more than the position, even while being moved');
  assert.ok(mk.stats.hangsMoved > 0); assert.match(describeMaker(mk.status(clock)), /moved closer or resized \d+/);
});

await t('PR #76 average exit (Thierry): one exit for the whole position at average entry + 6 bp, redone when the position changes, ageing to breakeven', () => {
  const env = { ...ENV, MAX_POSITION: '0.002', QUOTE_EXIT_MODE: 'average', QUOTE_EXIT_BPS: '6', QUOTE_HANG_DECAY_S: '600', QUOTE_HANG_LOSS_BPS: '2',
    QUOTE_FILL_TARGET_PER_H: '0', QUOTE_SPREAD_MULT: '0' };
  let px = 100_000, clock = 0;
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(quoteConfig(env), { market, oms, now: () => clock });
  const exits = () => oms.resting().filter((o) => o.role === 'hang');
  mk.tick(0);
  oms.onTrade({ at: 50, px: 99_000, sz: 0.0004, side: 'SELL' });             // long from the bids
  for (clock = 100; clock <= 300; clock += 100) mk.tick(clock);
  assert.equal(exits().length, 1, 'one exit');
  const e1 = mk.entry.px;
  assert.equal(exits()[0].size, oms.position, 'for the whole position');
  near(exits()[0].price, Math.ceil(Math.max(e1 * 1.0006, px * 1.00015) * 10) / 10, 0.11, 'average entry + 6 bp');
  oms.onTrade({ at: clock, px: 98_000, sz: 0.0002, side: 'SELL' });           // the position grows
  for (clock += 100; clock <= 1_000; clock += 100) mk.tick(clock);
  assert.equal(exits().length, 1); assert.equal(exits()[0].size, oms.position, 'updated to the new size');
  near(exits()[0].price, Math.ceil(Math.max(mk.entry.px * 1.0006, px * 1.00015) * 10) / 10, 0.11, 'and the new average (still passive: 1.5 bp from the centre at least)');
  const fresh = exits()[0].price;
  px = mk.entry.px;
  for (; clock <= 700_000; clock += 100) {
    mk.tick(clock);
    const sells = [...oms.resting(), ...oms.inflight(clock)].filter((o) => o.side === 'SELL' && o.role === 'hang').reduce((a, o) => a + o.remaining, 0);
    assert.ok(sells <= oms.position + 1e-12, 'never more exit than position');
    if (oms.position <= 1e-12) break;
  }
  if (oms.position > 1e-12) assert.ok(exits()[0].price < fresh, 'aged toward breakeven');
  oms.onTrade({ at: clock, px: (exits()[0]?.price ?? px) + 0.1, sz: 1, side: 'BUY' });
  assert.ok(mk.stats.cycles.byExit >= 1 || oms.position <= 1e-12, 'closed by the exit');
});

await t('PR #79 never close at a loss: exits stop at breakeven, the reducing ladder never quotes past the entry', () => {
  const c = quoteConfig({ ...ENV, MAX_POSITION: '0.002', QUOTE_NO_LOSS_CLOSE: 'on', QUOTE_HANG_LOSS_BPS: '2', QUOTE_HANG_DECAY_S: '600' });
  const base = { centre: 100_000, halfBps: 3, depthBps: 10, bestBid: 99_900, bestAsk: 100_100, hanging: [], inflight: [], block: { BUY: false, SELL: false }, params: contractParams(null) };
  const book = quoteBook(c, { ...base, position: 0.001, noLossEntry: 100_050 });
  const asks = book.orders.filter((o) => o.side === 'SELL');
  assert.ok(asks.length && asks.every((o) => o.price >= 100_050), `asks at or above the 100,050 entry: ${asks.map((o) => o.price)}`);
  const short = quoteBook(c, { ...base, position: -0.001, noLossEntry: 99_960 });
  assert.ok(short.orders.filter((o) => o.side === 'BUY').every((o) => o.price <= 99_960), 'short: bids at or below the entry');
  const free = quoteBook(c, { ...base, position: 0.001, noLossEntry: null });
  assert.ok(free.orders.some((o) => o.side === 'SELL' && o.price < 100_050), 'off: as before');
  let clock = 0;
  const mk = new Maker(c, { market: { gate: () => ({ ok: true }), snapshot: () => ({}) }, oms: new PaperOms({ now: () => clock }), now: () => clock });
  near(mk.exitPrice({ entry: 100_000, at: 0, startBps: 6 }, 'SELL', 10_000_000, 99_000), 100_000, 0.11, 'after the decay: breakeven, not 2 bp below');
});

await t('PR #79 martingale: on drawdown, or after QUOTE_MARTI_TIME_S with the price against the entry; one try per wait', () => {
  const run = (envX, drop, until) => {
    const env = { ...ENV, MAX_POSITION: '0.002', QUOTE_MARTI_LEVELS: '1', QUOTE_MARTI_AFTER_S: '60', QUOTE_MARTI_STEP_BPS: '15', QUOTE_FILL_TARGET_PER_H: '0', QUOTE_SPREAD_MULT: '0', ...envX };
    let px = 100_000, clock = 0;
    const oms = new PaperOms({ now: () => clock });
    const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
    const mk = new Maker(quoteConfig(env), { market, oms, now: () => clock });
    mk.tick(0);
    oms.onTrade({ at: 100, px: 98_000, sz: 0.0004, side: 'SELL' });
    px = mk.entry.px * (1 - drop / 1e4);
    for (clock = 200; clock < until; clock += 100) mk.tick(clock);
    return mk.stats;
  };
  assert.equal(run({}, 5, 200_000).martiPlaced, 0, '5 bp drawdown, no timer: nothing');
  assert.equal(run({}, 20, 200_000).martiPlaced, 1, '20 bp drawdown: one');
  const timed = run({ QUOTE_MARTI_TIME_S: '600' }, 5, 700_000);
  assert.equal(timed.martiPlaced, 1, 'open 10 min, 5 bp against: one on the timer'); assert.equal(timed.martiByTime, 1);
  assert.equal(run({ QUOTE_MARTI_TIME_S: '600' }, -5, 700_000).martiPlaced, 0, 'in profit: the timer does not average up');
  const tries = run({ QUOTE_FAST_CANCEL_BPS: 'off' }, 20, 600_000);
  assert.ok(tries.martiPlaced <= 10, `at most one try per minute (${tries.martiPlaced} in 10 min)`);
});

await t('PR #85 flat rule: after QUOTE_FLAT_AFTER_S flat, width x0.6 and floor 1 bp (never inside the 1 s move), κ cap 20', () => {
  const c = quoteConfig({ ...ENV, QUOTE_FLAT_AFTER_S: '300', QUOTE_FLAT_RAMP_S: '600', QUOTE_FLAT_MULT: '0.6', QUOTE_FLAT_MIN_HALF_BPS: '1', QUOTE_FLAT_KAPPA_MAX: '20', QUOTE_KAPPA_ADAPT_MAX: '8' });
  const base = widths(c, { sigma1sBps: 0.1, apiSpreadBps: 10 });
  const full = widths(c, { sigma1sBps: 0.1, apiSpreadBps: 10, flat: 1 });
  assert.ok(full.halfBps < base.halfBps, `flat tightens (${base.halfBps} -> ${full.halfBps})`);
  assert.ok(full.halfBps >= 1 - 1e-9, 'never below the flat floor');
  const half = widths(c, { sigma1sBps: 0.1, apiSpreadBps: 10, flat: 0.5 });
  assert.ok(half.halfBps <= base.halfBps && half.halfBps >= full.halfBps, 'step by step');
  const vol = widths(c, { sigma1sBps: 8, apiSpreadBps: 10, flat: 1 });
  assert.ok(vol.halfBps >= widths(c, { sigma1sBps: 8, apiSpreadBps: 10 }).parts.vol - 1e-9, 'never inside the 1 s move');
  assert.equal(widths(c, { sigma1sBps: 0.1, apiSpreadBps: 10, flat: 0 }).halfBps, base.halfBps, 'flat 0: unchanged');

  // in the engine: flat for 5 min, then the ramp; only on defaults; a position resets it
  let clock = 0, px = 100_000;
  const oms = new PaperOms({ now: () => clock });
  const market = { gate: () => ({ ok: true }), snapshot: () => ({ reference: { src: 'perp', price: px }, apiVamp: px, apiBid: px - 50, apiAsk: px + 50, apiSpreadBps: 10, retailMid: px, retailVamp: px }) };
  const mk = new Maker(c, { market, oms, now: () => clock });
  mk.tick(0);
  for (clock = 1000; clock <= 299_000; clock += 1000) mk.tick(clock);
  assert.equal(mk.last.flat, 0, 'not yet: flat under 5 min');
  for (; clock <= 600_000; clock += 1000) mk.tick(clock);
  assert.ok(mk.last.flat > 0.4 && mk.last.flat < 0.6, `half way after 10 min (${mk.last.flat})`);
  for (; clock <= 920_000; clock += 1000) mk.tick(clock);
  assert.equal(mk.last.flat, 1, 'full after 15 min');
  assert.ok(Math.max(...Object.values(mk.last.kappas || {}).map(Number).filter(Number.isFinite), 0) <= 20 + 1e-9, 'κ within the raised cap');
  assert.match(describeMaker(mk.status()), /flat for 15 min: quotes tightened 100%/);
  oms.onTrade({ at: clock, px: 90_000, sz: 0.0004, side: 'SELL' });
  clock += 1000; mk.tick(clock);
  assert.equal(mk.last.flat, 0, 'a fill (position) resets it');
  const off = new Maker(quoteConfig({ ...ENV, QUOTE_FLAT_AFTER_S: '0' }), { market, oms: new PaperOms({ now: () => clock }), now: () => clock });
  for (let k = 0; k < 1_000; k++) off.tick(clock + k * 1000);
  assert.equal(off.last.flat, 0, 'QUOTE_FLAT_AFTER_S 0: off');
});

await t('PR #88 adaptive rest: fewer fills -> longer rest, more -> much shorter, 2-60 s, defaults only', () => {
  const c = quoteConfig({ ...ENV, QUOTE_MIN_REST_S: '30', QUOTE_REST_ADAPT: 'on', QUOTE_REST_MIN_S: '2', QUOTE_REST_MAX_S: '60' });
  assert.equal(restFor(c, { fillMult: 0.5 }), 60_000, 'fills at 1/4 of the target: 60 s');
  assert.equal(restFor(c, { fillMult: 1 }), 30_000, 'on target: QUOTE_MIN_REST_S');
  assert.equal(restFor(c, { fillMult: 2 }), 2_000, 'fills at 4x the target: 2 s');
  assert.ok(restFor(c, { fillMult: 1.4 }) < 30_000 && restFor(c, { fillMult: 1.4 }) > 2_000, 'in between');
  assert.ok(restFor(c, { fillMult: 0.8 }) > restFor(c, { fillMult: 0.9 }), 'step by step');
  assert.equal(restFor(c, { fillMult: 0.5, src: 'signal' }), 30_000, 'a signal: the fixed QUOTE_MIN_REST_S');
  assert.equal(restFor(quoteConfig({ ...ENV, QUOTE_MIN_REST_S: '30' }), { fillMult: 0.5 }), 30_000, 'off: fixed');
});

await t('PR #92 + PR #165 book cross: only a best opposite price strictly THROUGH a live order fills it, up to the size there, at our price, maker fee', () => {
  let clock = 0;
  const oms = new PaperOms({ now: () => clock, makerFeeBps: 0.5 });
  const b = oms.place({ side: 'BUY', price: 100_000, size: 0.0004 }, 0);
  const a = oms.place({ side: 'SELL', price: 100_100, size: 0.0004 }, 0);
  assert.equal(oms.onBook(5, 99_990, 99_995, 1, 1).length, 0, 'not live yet (ack)');
  assert.equal(oms.onBook(100, 99_990, 100_010, 1, 1).length, 0, 'not crossed');
  assert.equal(oms.onBook(150, 99_980, 100_000, 1, 1).length, 0, 'PR #165: the best ask touching our bid fills nothing');
  const f = oms.onBook(200, 99_980, 99_999.9, 1, 1);
  assert.equal(f.length, 1); assert.equal(f[0].id, b); assert.equal(f[0].price, 100_000); assert.equal(f[0].size, 0.0004); assert.equal(f[0].how, 'book');
  near(f[0].fee, 0.0004 * 100_000 * 0.5 / 1e4, 1e-9, 'maker fee');
  assert.equal(oms.position, 0.0004);
  assert.equal(oms.onBook(250, 100_100, 100_120, 1, 1).length, 0, 'best bid touching our ask: nothing');
  assert.equal(oms.onBook(300, 100_100.1, 100_120, 1, 1)[0].id, a, 'best bid through our ask');
  assert.equal(oms.position, 0);
  // an order already crossed when it went live is not filled (post-only would refuse it)
  const c = oms.place({ side: 'BUY', price: 100_200, size: 0.0004 }, 400);
  assert.equal(oms.onBook(500, 100_150, 100_190, 1, 1).length, 0, 'crossed from the start: left alone');
  assert.equal(oms.onBook(600, 100_150, 100_250, 1, 1).length, 0, 'uncrossed');
  assert.equal(oms.onBook(700, 100_150, 100_199.9, 1, 1)[0].id, c, 'then crossed: fills');
  // a cancelled order whose cancel has landed is not filled
  const d = oms.place({ side: 'SELL', price: 100_300, size: 0.0004 }, 800);
  oms.onBook(900, 100_150, 100_400, 1, 1); oms.cancel(d, 1000);
  assert.equal(oms.onBook(1100, 100_300.1, 100_400, 1, 1).length, 0, 'cancelled');
  // PR #165 size: capped by the size at the crossing price; the same crossing fills once; the rest waits for a new one
  const e = oms.place({ side: 'BUY', price: 100_000, size: 0.0004 }, 1200);
  oms.onBook(1300, 99_900, 100_100, 1, 1);
  assert.equal(oms.onBook(1400, 99_900, 99_999.9, 1, null).length, 0, 'no size known at the crossing price: no fill');
  const p1 = oms.onBook(1500, 99_900, 99_999.9, 1, 0.0001);
  assert.equal(p1[0].id, e); assert.equal(p1[0].size, 0.0001, 'only the 0.0001 BTC sitting at that ask');
  assert.equal(oms.onBook(1600, 99_900, 99_999.9, 1, 0.0001).length, 0, 'same crossing still showing: not counted twice');
  oms.onBook(1700, 99_900, 100_100, 1, 1);
  near(oms.onBook(1800, 99_900, 99_999.8, 1, 5)[0].size, 0.0003, 1e-12, 'back on our side, crossed again: the rest fills');
  // two of our bids share the size at the crossing price, best price first
  const g1 = oms.place({ side: 'BUY', price: 100_000, size: 0.0004 }, 1900), g2 = oms.place({ side: 'BUY', price: 99_999, size: 0.0004 }, 1900);
  oms.onBook(2000, 99_900, 100_100, 1, 1);
  const sh = oms.onBook(2100, 99_900, 99_998, 1, 0.0005);
  assert.deepEqual(sh.map((x) => [x.id, x.size]), [[g1, 0.0004], [g2, 0.0001]]);
  // off: the maker does not call it
  assert.equal(quoteConfig({ ...ENV, QUOTE_BOOK_CROSS: 'off' }).bookCross, false);
  assert.equal(quoteConfig(ENV).bookCross, true);
});

await t('PR #93 stuck check: fills by trade or book cross, time in a position and at MAX_POSITION', async () => {
  const { stuckLine } = await import('../src/replay-quotes.js');
  const ev = synthetic({ minutes: 30, apiHalfBps: 3 });
  const a = { label: 'today', ...runSession(ev, {}) }, b = { label: 'trades only', ...runSession(ev, { QUOTE_BOOK_CROSS: 'off' }) };
  const line = stuckLine([a, b]);
  assert.match(line, /^Stuck check:\n  today: \d+ fills \(\d+ by book cross\), in a position \d+% of the time, at its max \d+%, worst position [\d.]+ BTC, worst DD \$[\d.]+/);
  assert.match(line, /trades only: \d+ fills \(0 by book cross\)/);
  assert.ok(a.st.stats.inPosTicks >= (a.st.stats.atMaxTicks || 0));
  const { replayVariants } = await import('../src/replay-quotes.js');
  const x5 = replayVariants({ MAX_POSITION: '0.002' }).find((r) => r.label === 'max pos x5').env;
  assert.equal(Number(x5.MAX_POSITION), 0.01); assert.equal(x5.QUOTE_SIDE_MAX, '0.002', 'same resting volume per side');
  assert.equal(quoteConfig({ ...ENV, ...x5 }).maxPosition, 0.01);
});

await t('PR #93 last resort: after the martingale, the exit walks down from breakeven 0.5 bp/min, no cap, always passive', () => {
  const c = quoteConfig({ ...ENV, QUOTE_EXIT_MODE: 'average', QUOTE_NO_LOSS_CLOSE: 'on', QUOTE_HANG_DECAY_S: '3600', QUOTE_MARTI_LEVELS: '1', QUOTE_LAST_RESORT_S: '1800', QUOTE_LAST_RESORT_BPS_PER_MIN: '0.5' });
  let clock = 0;
  const oms = new PaperOms({ now: () => clock });
  const mk = new Maker(c, { market: { gate: () => ({ ok: true }), snapshot: () => ({}) }, oms, now: () => clock });
  oms.position = 0.002; mk.entry = { qty: 0.002, px: 100_000, since: 0, changed: 0, marti: 0 };
  const meta = { entry: 100_000, at: 0, startBps: 6, avgExit: true };
  assert.equal(mk.lastResort(10_000_000), 0, 'martingale not tried yet: no loss accepted');
  mk.entry.martiFirst = 3_600_000;   // tried (or no room) 1 h in
  assert.equal(mk.lastResort(3_600_000 + 1_799_000), 0, 'within 30 min of the martingale: still breakeven');
  near(mk.exitPrice(meta, 'SELL', 3_600_000 + 1_799_000, 99_000), 100_000, 0.11, 'breakeven');
  const t20 = 3_600_000 + 1_800_000 + 20 * 60_000;
  assert.equal(mk.lastResort(t20), 10, '20 min later: 10 bp');
  near(mk.exitPrice(meta, 'SELL', t20, 99_000), 99_900, 0.11, 'exit 10 bp below the entry');
  const t5h = 3_600_000 + 1_800_000 + 300 * 60_000;
  assert.equal(mk.lastResort(t5h), 150, 'no cap: 150 bp after 5 h');
  near(mk.exitPrice(meta, 'SELL', t5h, 99_500), 99_500 * (1 + c.absMinHalfBps / 1e4), 0.2, 'stops at the current price (passive)');
  assert.equal(mk.stats.lastResorts, 1);
  const off = new Maker(quoteConfig({ ...ENV, QUOTE_LAST_RESORT_S: '0' }), { market: { gate: () => ({ ok: true }), snapshot: () => ({}) }, oms, now: () => clock });
  off.entry = { ...mk.entry };
  assert.equal(off.lastResort(t5h), 0, 'off: never');
});

await t('PR #94 RPI orders: only an RPI trade THROUGH our price fills them, never a book cross; Pro orders unchanged', () => {
  const oms = new PaperOms({ now: () => 0, makerFeeBps: 0.5, rpiFeeBps: 0.7 });
  const r = oms.place({ side: 'BUY', price: 100_000, size: 0.0004, role: 'rpi' }, 0);
  const p = oms.place({ side: 'BUY', price: 99_990, size: 0.0004 }, 0);
  assert.equal(oms.onTrade({ at: 100, px: 99_980, sz: 1, side: 'SELL', rpi: false }).map((f) => f.id).join(), p, 'a Pro (non-RPI) trade fills only the Pro order');
  assert.equal(oms.onTrade({ at: 200, px: 100_000, sz: 1, side: 'SELL', rpi: true }).length, 0, 'an RPI trade AT our price: no fill (last in line)');
  assert.equal(oms.onBook(300, 99_900, 99_995).length, 0, 'the best ask crossing our RPI bid: no fill (Retail book can cross with no trade)');
  oms.onBook(350, 99_900, 100_050);
  assert.equal(oms.onBook(400, 99_900, 99_995).length, 0, 'still no book-cross fill after being seen uncrossed');
  const f = oms.onTrade({ at: 500, px: 99_999.9, sz: 0.0002, side: 'SELL', kind: 'RPI' });
  assert.equal(f.length, 1); assert.equal(f[0].id, r); assert.equal(f[0].size, 0.0002, 'up to the trade size'); assert.equal(f[0].role, 'rpi');
  near(f[0].fee, 0.0002 * 100_000 * 0.7 / 1e4, 1e-9, 'RPI fee');
  assert.equal(oms.counts.rpiFills, 1);
  // a Pro order still fills on an RPI trade (a Retail taker walking the book reaches Pro orders too), as before
  const q = oms.place({ side: 'SELL', price: 100_100, size: 0.0004 }, 600);
  assert.equal(oms.onTrade({ at: 700, px: 100_100, sz: 1, side: 'BUY', rpi: true }).length, 0, 'PR #165: at our price, nothing');
  assert.equal(oms.onTrade({ at: 700, px: 100_100.1, sz: 1, side: 'BUY', rpi: true })[0].id, q);
});

await t('PR #94 Pro + RPI: an RPI ladder in the Retail book beside the Pro one, one MAX_POSITION; none without a Retail book', () => {
  const E = { ...WR, QUOTE_RPI: 'on' };
  const c = quoteConfig(E);
  assert.equal(c.rpiShare, 0.5); assert.equal(c.rpiFeeBps, 0.5, 'RPI fee 0.5 bp assumed'); assert.equal(quoteConfig(WR).rpiShare, 0, 'off for Pro only');
  let clock = 1_000_000, rb = 99_995, ra = 100_005;
  const oms = new PaperOms({ now: () => clock, makerFeeBps: c.makerFeeBps, rpiFeeBps: c.rpiFeeBps });
  const market = { gate: () => ({ ok: true, reasons: [] }),
    snapshot: () => ({ reference: { src: 'perp', price: 100_000 }, apiVamp: 100_000, apiBid: 99_800, apiAsk: 100_200, apiSpreadBps: 40, retailMid: 100_000, retailVamp: 100_000, retailBid: rb, retailAsk: ra }) };
  const mk = new Maker(c, { market, oms, now: () => clock });
  for (let i = 0; i < 5; i++) { mk.tick(clock); clock += 100; }
  const rest = oms.resting(), rpi = rest.filter((o) => o.role === 'rpi'), pro = rest.filter((o) => o.role === 'ladder');
  assert.ok(rpi.length > 0 && pro.length > 0, 'both ladders rest');
  for (const side of ['BUY', 'SELL']) {
    const tot = rest.filter((o) => o.side === side).reduce((a, o) => a + o.remaining, 0);
    assert.ok(tot <= c.maxPosition + 1e-12, `${side}: everything resting fits MAX_POSITION`);
    near(rpi.filter((o) => o.side === side).reduce((a, o) => a + o.remaining, 0), c.sideMax * 0.5, 1e-9, `${side}: RPI gets half`);
  }
  for (const o of rpi) assert.ok(o.side === 'BUY' ? o.price < ra : o.price > rb, 'never crossing the Retail best price');
  assert.ok(mk.last.rpi && !mk.last.rpi.off);
  assert.match(describeMaker(mk.status()), /RPI ladder \(Retail book/);
  // the Retail book goes away: RPI orders are cancelled, Pro stays
  rb = null; ra = null;
  mk.tick(clock); clock += 100;
  assert.equal(oms.resting().filter((o) => o.role === 'rpi').length, 0);
  assert.ok(oms.resting().some((o) => o.role === 'ladder'));
  assert.equal(mk.last.rpi.off, 'no fresh Retail book');
  // Pro only: no RPI order ever
  const o2 = new PaperOms({ now: () => clock });
  const mk2 = new Maker(quoteConfig(WR), { market: { ...market, snapshot: () => ({ ...market.snapshot(), retailBid: 99_995, retailAsk: 100_005 }) }, oms: o2, now: () => clock });
  mk2.tick(clock);
  assert.equal(o2.resting().filter((o) => o.role === 'rpi').length, 0);
});

await t('PR #94 /replay: "Pro + RPI" row beside today, RPI fills only on RPI trades, and its line in the answer', async () => {
  const { replayVariants, rpiLine, describeReplay } = await import('../src/replay-quotes.js');
  assert.equal(replayVariants(WR)[1].label, 'Pro + RPI');
  // the synthetic market with a tight Retail book around the level, and some Retail takers (RPI trades) sweeping it
  let x = 3; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const ev = [];
  for (const e of synthetic({ minutes: 40, apiHalfBps: 3 })) {
    if (e.kind === 'paradex') {
      const rbx = Math.floor(e.level * (1 - 0.7e-4) * 10) / 10, rax = Math.ceil(e.level * (1 + 0.7e-4) * 10) / 10;
      ev.push({ ...e, rb: rbx, ra: rax });
      if (rnd() < 0.04) { const side = rnd() < 0.5 ? 'BUY' : 'SELL'; ev.push({ at: e.at + 2, kind: 'trade', px: side === 'BUY' ? e.level * (1 + 8e-4) : e.level * (1 - 8e-4), sz: 0.001, side, rpi: true }); }
    } else ev.push(e);
  }
  ev.sort((a, b) => a.at - b.at);
  const a = { label: 'today', ...runSession(ev, {}) }, b = { label: 'Pro + RPI', ...runSession(ev, { QUOTE_RPI: 'on' }) };
  assert.ok(b.st.counts.rpiFills > 0, 'RPI orders filled by RPI trades');
  assert.ok(!(a.st.counts.rpiFills > 0), 'Pro only never has RPI fills');
  assert.ok(b.fills.filter((f) => f.role === 'rpi').every((f) => f.how === 'trade'), 'never by book cross');
  const line = rpiLine([a, b]);
  assert.match(line, /^Pro \+ RPI vs Pro only: PnL \$-?[\d.]+ vs \$-?[\d.]+, fills \d+ \(\d+ on RPI orders/);
  assert.match(line, /0\.5 bp assumed \(unverified\)/);
  const text = describeReplay({ rows: 1, trades: ev.length, from: 0, to: 1, runs: [a, b] });
  assert.ok(text.includes('Pro + RPI vs Pro only'));
});

await t('PR #94 two books live: each records its own quotes, fills and orders under its own keys; the dashboard reads either', async () => {
  const { readBars, readOrders, readPerf, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_PREFIX, H1_MIN_PREFIX } = await import('../src/dashboard.js');
  let clock = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  const saved = {};
  const obs = new Observer(h1Config({ H1_FEED: 'on', PARADEX_RETAIL_BOOK_FEED: 'off' }), { now: () => clock, save: (e) => { Object.assign(saved, e); }, fetchFn: async () => ({ status: 503 }), setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  const fake = (name) => {
    const oms = new PaperOms({ now: () => clock });
    const mk = new Maker(quoteConfig({ ...WR, ...(name === 'rpi' ? { QUOTE_RPI: 'on' } : {}) }), { market: { gate: () => ({ ok: false, reasons: ['test'] }), snapshot: () => ({}) }, oms, now: () => clock });
    return { oms, mk };
  };
  const A = fake('pro'), B = fake('rpi');
  attachMaker(obs, A.mk);
  const rec = obs.addBook('rpi');
  attachMaker(obs, B.mk, rec);
  assert.equal(obs.book('rpi'), rec); assert.equal(obs.book('pro'), obs);
  obs.tick(clock);
  const id = B.oms.place({ side: 'BUY', price: 100_000, size: 0.0002, role: 'rpi' }, clock);
  clock += 50;
  B.oms.onTrade({ at: clock, px: 99_990, sz: 0.0002, side: 'SELL', rpi: true });
  assert.equal(rec.fills.length, 1, 'the RPI book records its fill'); assert.equal(obs.fills.length, 0, 'not in the Pro book');
  assert.equal(rec.orders.length, 1, 'its filled order');
  assert.equal(rec.unsaved().fills.length, 1);
  clock += 1000; obs.tick(clock);
  assert.ok(rec.qrows.length >= 1, 'its quote rows, once a second');
  clock += 60_000; obs.tick(clock);   // the minute ends: saved
  await new Promise((r) => setImmediate(r));
  const keys = Object.keys(saved);
  assert.ok(keys.some((k) => k.startsWith(H1_QUOTE_RPI_PREFIX)) && keys.some((k) => k.startsWith(H1_MIN_RPI_PREFIX)), 'saved under h1qr: / h1mr:');
  assert.ok(keys.some((k) => k.startsWith(H1_MIN_PREFIX)), 'Pro only still under h1m:');
  const list = async ({ prefix, start, end }) => new Map(Object.entries(saved).filter(([k]) => k.startsWith(prefix) && k >= start && k < end).sort());
  const o = await readOrders({ list, from: clock - 120_000, to: clock, book: 'rpi' });
  assert.equal(o.fills.length, 1); assert.equal(o.orders[0][3], 100_000);
  assert.equal((await readOrders({ list, from: clock - 120_000, to: clock })).fills.length, 0, 'Pro only has none');
  const bars = await readBars({ list, tf: '1m', to: clock, from: clock - 600_000, book: 'rpi' });
  assert.equal(bars.fills.length, 1);
  const perf = await readPerf({ list, from: clock - 600_000, to: clock, book: 'rpi' });
  assert.equal(perf.totals.fills, 1);
  void id; void H1_QUOTE_PREFIX;
});

await t('PR #95 no hanging exit: QUOTE_EXIT_MODE none never places an exit; the ladder closes the position', () => {
  const ev = synthetic({ minutes: 60, apiHalfBps: 3, tradeRate: 0.05 });
  const r = runSession(ev, { QUOTE_EXIT_MODE: 'none' });
  assert.equal(quoteConfig({ ...ENV, QUOTE_EXIT_MODE: 'none' }).exitMode, 'none');
  assert.equal(r.st.stats.hangs, 0, 'no exit placed');
  assert.ok(!r.fills.some((f) => f.role === 'hang'), 'no exit fill');
  assert.ok(r.st.counts.fills > 0);
  assert.ok(r.st.stats.maxAbsPos <= WR_MAX + 1e-12);
});

await t('PR #97 ATR p80 range: ladder depth = p80 of the price range over one rest period, flatter beta', () => {
  const r = new PriceRange({ hours: 1 });
  // 40 min, a saw of 10 $ every 30 s on 100,000 (1 bp per 30 s window)
  for (let t = 0; t < 2_400_000; t += 1000) r.update(t, 100_000 + ((t / 1000) % 30 < 15 ? 0 : 10));
  near(r.p(30, 80), 1, 0.01, '1 bp range over 30 s');
  assert.ok(r.p(1, 80) < 0.01, 'within one second: no range');
  const fresh = new PriceRange({ hours: 1 }); fresh.update(0, 100_000); fresh.update(600_000, 100_010);
  assert.equal(fresh.p(30), null, 'under 30 min of data: none');
  // in the engine: on defaults the depth follows the range and κ is capped
  const ev = synthetic({ minutes: 60, apiHalfBps: 3 });
  const a = runSession(ev, { QUOTE_RANGE_MODE: 'on', QUOTE_RANGE_KAPPA: '2' }), b = runSession(ev, {});
  assert.ok(a.st.stats.rangeN > 0, 'range used after 30 min');
  assert.ok(a.st.avgKappa < b.st.avgKappa, `κ lower (${a.st.avgKappa} vs ${b.st.avgKappa})`);
  assert.equal(quoteConfig(ENV).rangeMode, false, 'off by default');
});

await t('PR #98 centre RPI mid and the RPI ladder from the Retail touch (off = from the width, as PR #94)', () => {
  // centre = the Retail mid when asked, none without a Retail book
  const cr = quoteConfig({ ...WR, QUOTE_FAIR: 'retail-mid' });
  assert.equal(cr.fair, 'retail-mid');
  assert.deepEqual(centre(cr, { retailMid: 100_010, reference: { price: 100_000 } }, 0), { price: 100_010, src: 'retail-mid' });
  assert.equal(centre(cr, { retailMid: null, reference: { price: 100_000 } }, 0), null);
  // RPI ladder: the nearest level on each side at the Retail best price
  const run = (extra) => {
    const c = quoteConfig({ ...WR, QUOTE_RPI: 'on', ...extra });
    let clock = 1_000_000;
    const oms = new PaperOms({ now: () => clock, makerFeeBps: c.makerFeeBps, rpiFeeBps: c.rpiFeeBps });
    const market = { gate: () => ({ ok: true, reasons: [] }),
      snapshot: () => ({ reference: { src: 'perp', price: 100_000 }, apiVamp: 100_000, apiBid: 99_800, apiAsk: 100_200, apiSpreadBps: 40, retailMid: 100_000, retailVamp: 100_000, retailBid: 99_990, retailAsk: 100_010 }) };
    const mk = new Maker(c, { market, oms, now: () => clock });
    for (let i = 0; i < 5; i++) { mk.tick(clock); clock += 100; }
    const rpi = oms.resting().filter((o) => o.role === 'rpi');
    return { c, bid: Math.max(...rpi.filter((o) => o.side === 'BUY').map((o) => o.price)), ask: Math.min(...rpi.filter((o) => o.side === 'SELL').map((o) => o.price)) };
  };
  const on = run({}), off = run({ QUOTE_RPI_FROM_TOUCH: 'off' });
  assert.equal(on.c.rpiFromTouch, true, 'on by default'); assert.equal(off.c.rpiFromTouch, false);
  near(on.bid, 99_990, 0.11, 'nearest RPI bid at the Retail best bid'); near(on.ask, 100_010, 0.11, 'nearest RPI ask at the Retail best ask');
  assert.ok(off.bid !== on.bid || off.ask !== on.ask, `from the width differs (${off.bid}/${off.ask})`);
  assert.ok(off.bid < 100_010 && off.ask > 99_990, 'never crossing either way');
});

await t('PR #99 markouts: edge + Binance move at 1 s ... 5 min, measured on the price in force at each horizon; by side and Pro / RPI; spread $', async () => {
  const { MarkoutBook, HORIZONS_S } = await import('../src/markout.js');
  assert.deepEqual(HORIZONS_S, [1, 5, 30, 60, 300]);
  const done = [];
  const b = new MarkoutBook({ onDone: (r) => done.push(r) });
  b.onRef(0, 100_000);
  b.add({ at: 0, side: 'BUY', price: 99_990, size: 0.001 }, 100_000, 100_000);            // bought 1 bp under the centre
  b.add({ at: 0, side: 'SELL', price: 100_020, size: 0.001, role: 'rpi' }, 100_000, 100_000);   // sold 2 bp over it (RPI order)
  b.onRef(500, 100_000); b.onRef(1500, 100_010);      // 1 s due at 1000: measured on 100,000 (in force then), not 100,010
  b.onRef(5000, 100_010); b.onRef(30_000, 99_990); b.onRef(60_000, 99_980); b.onRef(300_000, 100_050);
  const r = b.result();
  near(r.BUY.edge, 1.0001, 0.01); near(r.SELL.edge, 2, 0.01);
  near(r.BUY.mv[1], 0, 1e-9, 'nothing moved by 1 s'); near(r.BUY.mv[5], 1, 0.01); near(r.SELL.mv[5], -1, 0.01);
  near(r.BUY.q[60], 1 - 2, 0.01, 'bought, then the price fell 2 bp: -1 bp at 1 min'); near(r.SELL.q[60], 2 + 2, 0.01);
  near(r.BUY.q[300], 1 + 5, 0.01); near(r.SELL.q[300], 2 - 5, 0.01, 'sold, then +5 bp: picked off at 5 min');
  assert.equal(r.rpi.fills, 1); near(r.rpi.edge, 2, 0.01); assert.equal(r.pro.fills, 1);
  assert.equal(r.all.good[60], 50);
  near(r.spreadUsd, 0.001 * 10 + 0.001 * 20, 1e-9, 'spread $ = side x (centre - price) x size');
  assert.equal(done.length, 2, 'both done after 5 min');
  b.add({ at: 400_000, side: 'BUY', price: 1, size: 1 }, null, null);
  assert.equal(done.length, 3, 'a fill with no reference is done at once, with no markout');
});

await t('PR #99 /replay: fill quality table and PnL split (spread + inventory - fees = PnL); long answers cut for Telegram', async () => {
  const { replayStored, replayVariants, describeReplay, chunkText } = await import('../src/replay-quotes.js');
  const { fakeStore } = await import('./bench-replay.mjs');
  const { BASE_ENV } = await import('./quote-replay.mjs');
  const out = await replayStored({ ...fakeStore(1), variants: replayVariants(BASE_ENV).slice(0, 2) });
  for (const r of out.runs) {
    near(r.split.spread + r.split.inventory - r.split.fees, r.st.pnl, 1e-9, r.label);
    assert.ok(r.mk.all.fills === r.st.counts.fills && r.mk.all.n[300] > 0, `${r.label}: every fill measured`);
    assert.equal(r.markoutBps, r.mk.all.mv[1], 'mkout = the 1 s move, as before');
  }
  assert.ok(out.runs[1].mk.rpi.fills > 0, 'Pro + RPI: RPI fills split out');
  const text = describeReplay(out);
  assert.match(text, /Fill quality, bp/); assert.match(text, /setting +fill +1s +5s +30s +1m +5m +spr\$ +inv\$/);
  assert.match(text, /Pro \+ RPI, RPI orders: /); assert.match(text, /today buys: /);
  const parts = chunkText('a\n'.repeat(3000) + 'b'.repeat(9000), 3800);
  assert.ok(parts.every((p) => p.length <= 3800)); assert.equal(parts.join('').replace(/\n/g, '').length, 3000 + 9000);
  assert.deepEqual(chunkText('x\ny', 3800), ['x\ny']);
});

await t('PR #100 a third paper book "No hanging exit": own keys, its config, /quotes table with three rows', () => {
  assert.deepEqual(BOOKS, ['pro', 'rpi', 'nohang', 'rpinohang']);
  assert.equal(parseBook('nohang'), 'nohang'); assert.equal(parseBook('rpi'), 'rpi'); assert.equal(parseBook(null), 'pro'); assert.equal(parseBook('x'), 'pro');
  assert.deepEqual(bookPrefixes('nohang'), { q: 'h1qn:', m: 'h1mn:' });
  assert.deepEqual(bookPrefixes('rpi'), { q: 'h1qr:', m: 'h1mr:' }); assert.deepEqual(bookPrefixes('pro'), { q: 'h1q:', m: 'h1m:' });
  const keys = BOOKS.flatMap((b) => Object.values(bookPrefixes(b)));
  assert.equal(new Set(keys).size, keys.length, 'every book has its own keys');
  // the worker builds it as Pro only with no exit order, even if the base env had RPI on or another exit mode
  const nc = quoteConfig({ ...WR, QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'average', ...{ QUOTE_RPI: 'off', QUOTE_EXIT_MODE: 'none' } });
  assert.equal(nc.exitMode, 'none'); assert.equal(nc.rpiShare, 0);
  const base = quoteConfig(WR);
  assert.equal(nc.maxPosition, base.maxPosition, 'same MAX_POSITION as the other books');
  // /quotes head: three rows; null with one book only
  const st = (pnl, fills) => ({ pnl, position: 0, maxDrawdown: 0.1, counts: { fills, rpiFills: 0 }, cfg: base });
  const head = describeBooks(BOOKS.map((b, i) => [BOOK_LABEL[b], st(i, i + 1)]));
  assert.match(head, /Pro only/); assert.match(head, /Pro \+ RPI/); assert.match(head, /No hanging exit\s+2\.00/);
  assert.match(head, /close only through the skewed ladder/);
  assert.equal(describeBooks([['Pro only', st(0, 0)], ['Pro + RPI', null], ['No hanging exit', null]]), null);
  assert.doesNotMatch(describeBooks([['Pro only', st(0, 0)], ['No hanging exit', st(1, 1)]]), /RPI = fills/);
});

await t('PR #104 cancel check: a cancelled order is kept as a ghost for 30 s, fills by the paper rules, judged by its 1 min markout', async () => {
  const { CancelCheck, cancelCheckLines } = await import('../src/cancel-check.js');
  let centre = 100_000;
  const cc = new CancelCheck({ centre: () => centre, feeBps: 0.5 });
  cc.onRef(0, 100_000); cc.onTick();
  // a bid at 99,990 cancelled for toxic flow at t = 1 s; an ask at 100,010 cancelled for a new cycle; one for the gate
  cc.onDone({ side: 'BUY', price: 99_990, remaining: 0.0002, role: 'ladder', clear: true }, 1000, 2);
  cc.onDone({ side: 'SELL', price: 100_010, remaining: 0.0002, role: 'ladder', clear: true }, 1000, 0);
  cc.onDone({ side: 'BUY', price: 99_000, remaining: 0.0002, role: 'ladder', clear: true }, 1000, 3);
  cc.onDone({ side: 'BUY', price: 99_000, remaining: 0.0002, role: 'ladder' }, 1000, 1);   // a fill is not a cancel
  // the price drops: a taker sells through the ghost bid at 5 s (it would have filled), then 1 min later it is 20 bp lower
  cc.onRef(4000, 99_900); centre = 99_900; cc.onTick();
  cc.onTrade({ at: 5000, px: 99_985, sz: 0.001, side: 'SELL' });
  cc.onTrade({ at: 6000, px: 99_980, sz: 0.001, side: 'SELL' });   // already filled in full: nothing more
  // the ask ghost: the book reaches it only after its 30 s window (no fill)
  cc.onBook(40_000, 100_010, 100_020);
  cc.onRef(65_000, 99_800); cc.onRef(66_000, 99_800);
  const r = cc.result();
  assert.deepEqual([r.toxic.cancelled, r.toxic.wouldFill, r.toxic.fills, r.toxic.measured], [1, 1, 1, 1]);
  assert.deepEqual([r.cycle.cancelled, r.cycle.wouldFill, r.pull.cancelled, r.pull.wouldFill], [1, 0, 1, 0]);
  // edge = (99,900 - 99,990) / 99,990 = -9.0 bp; move 1 min later = (99,800 - 99,900) / 99,900 = -10.0 bp -> about -19 bp
  near(r.toxic.markoutBps, -19.01, 0.02);
  assert.ok(r.toxic.usd < -0.03, `would have lost money (${r.toxic.usd})`);
  const txt = cancelCheckLines(r, 60);
  assert.match(txt, /Cancel check/); assert.match(txt, /toxic flow\s+1\s+1\s+100/); assert.match(txt, /toxic flow protected us \(\$0\.0\d saved\)/);
  // RPI ghosts fill only on RPI trades, strictly through; never by a book cross
  const c2 = new CancelCheck({ centre: () => 100_000 });
  c2.onRef(0, 100_000);
  c2.onDone({ side: 'BUY', price: 99_990, remaining: 0.0002, role: 'rpi', clear: true }, 0, 0);
  c2.onBook(100, 99_980, 99_985);
  c2.onTrade({ at: 200, px: 99_990, sz: 1, side: 'SELL', rpi: true });
  c2.onTrade({ at: 300, px: 99_980, sz: 1, side: 'SELL', rpi: false });
  assert.equal(c2.result().cycle.wouldFill, 0);
  c2.onTrade({ at: 400, px: 99_985, sz: 1, side: 'SELL', rpi: true });
  assert.equal(c2.result().cycle.wouldFill, 1);
});

await t('PR #104 cancel check runs inside a replay on today\'s row only', async () => {
  const { QuoteReplay, replayVariants } = await import('../src/replay-quotes.js');
  const ev = synthetic({ minutes: 20 });
  const qr = new QuoteReplay(WR, { cancelCheck: true });
  // a cancel sent but not landed yet at the end, or an order filled while its cancel was on its way: no ghost
  let landing = 0;
  const od = qr.oms.onDone; qr.oms.onDone = (o, t, how) => { if (how === 1 && o.cancelAt != null) landing++; od(o, t, how); };
  const on = qr.feed(ev).result();
  landing += [...qr.oms.orders.values()].filter((o) => o.cancelAt != null).length;
  const off = new QuoteReplay(WR).feed(ev).result();
  assert.equal(off.cancelCheck, null);
  const c = on.cancelCheck, k = on.st.counts.cancelBy;
  assert.equal(c.cycle.cancelled + c.toxic.cancelled + c.pull.cancelled, k.cycle + k.toxic + k.pull - landing, 'every landed cancel counted once');
  assert.ok(c.cycle.cancelled > 0);
  assert.deepEqual([on.st.counts.fills, on.st.pnl], [off.st.counts.fills, off.st.pnl], 'measuring changes nothing');
  assert.deepEqual(replayVariants(WR)[0].opts, { cancelCheck: true });
  assert.ok(replayVariants(WR).slice(1).every((v) => !v.opts?.cancelCheck));
});

await t('PR #105 internal ω: flow and EMA cross, each -1..+1, 0 until warm or when stale', async () => {
  const { InternalOmega } = await import('../src/internal-omega.js');
  const f = new InternalOmega({ mode: 'flow' });
  for (let t = 0; t <= 20_000; t += 100) f.onFlow(t, 0.3, 0.1);
  near(f.value(20_000), 0.5, 1e-9, '3x more buying: (0.3 - 0.1) / 0.4');
  assert.equal(new InternalOmega({ mode: 'flow' }).value(0), 0, 'no data');
  assert.equal(f.value(30_000), 0, 'flow stale 10 s');
  for (let t = 20_100; t <= 200_000; t += 100) f.onFlow(t, 0, 0.2);
  assert.ok(f.value(200_000) < -0.99, 'only sellers for 3 min: full lean short');
  f.onFlow(200_100, null, null); assert.ok(f.value(200_100) < -0.99, 'an old row (no flow) is ignored');
  const e = new InternalOmega({ mode: 'ema' });
  let px = 90_000, t = 0;
  for (; t < 10 * 60_000; t += 100) { px *= 1 + 1e-6 * Math.sin(t / 7000); e.onRef(t, px); }   // wiggle: sets the typical gap
  assert.ok(Math.abs(e.value(t)) <= 1, 'clamped');
  for (const end = t + 60_000; t < end; t += 100) { px *= 1 + 2e-6; e.onRef(t, px); }   // a steady rise
  assert.ok(e.value(t) > 0.5, `rising: lean long (${e.value(t)})`);
  const young = new InternalOmega({ mode: 'ema' }); for (let u = 0; u < 120_000; u += 100) young.onRef(u, 90_000 + u / 100);
  assert.equal(young.value(119_900), 0, 'EMA cross waits 3 min');
  const b = new InternalOmega({ mode: 'both' }); b.parts = null;
  for (let u = 0; u <= 20_000; u += 100) b.onFlow(u, 0.2, 0);
  near(b.value(20_000), 0.5, 1e-9, 'both = average (EMA not warm yet: 0)');
});

await t('PR #105 internal ω in the Maker: replaces the default ω (inventory skew on top), never a signal\'s ω; off by default', () => {
  const env = { ...WR, QUOTE_IOMEGA: 'flow' };
  assert.equal(quoteConfig(WR).iomega, 'off'); assert.equal(quoteConfig(env).iomega, 'flow');
  const buyers = (ev) => ev.flatMap((e) => (e.kind === 'ref' && e.at % 100 === 0 ? [e, { at: e.at, kind: 'flow', buy: 0.5, sell: 0.1 }] : [e]));
  const { QuoteReplay } = RQ;
  const r = new QuoteReplay(env).feed(buyers(synthetic({ minutes: 10 })));
  const L = r.maker.last;
  assert.equal(L.params.omegaSrc, 'internal'); near(L.params.omega, 4 / 6, 1e-9);
  near(L.lean, Math.max(-1, Math.min(1, L.params.omega + r.cfg.invGain * (0 - r.oms.position / r.cfg.maxPosition))), 1e-9, 'lean = ω + inventory pull');
  const st = r.result().st.iomega; assert.ok(st.longPct > 50 && st.shortPct === 0, JSON.stringify(st));
  const sig = { v: 1, ts: 1_700_000_000_000, ttl_s: 1e9, qstar: 0, omega: -0.3, kappa: 5 };
  const s2 = new QuoteReplay(env, { signal: () => sig }).feed(buyers(synthetic({ minutes: 5 })));
  assert.equal(s2.maker.last.params.omega, -0.3, 'a signal\'s ω wins');
  assert.equal(new QuoteReplay(WR).feed(buyers(synthetic({ minutes: 5 }))).maker.last.params.omega, 0, 'off: ω stays 0');
});

await t('PR #105 /replay: three internal ω rows and their line', async () => {
  const { replayStored, replayVariants, describeReplay } = await import('../src/replay-quotes.js');
  const { fakeStore } = await import('./bench-replay.mjs');
  const labels = replayVariants(WR).map((v) => v.label);
  for (const l of ['ω flow', 'ω EMA cross', 'ω flow + EMA']) assert.ok(labels.includes(l), l);
  assert.ok(!labels.includes('ω + walls'), 'no order-book term (Thierry: the DEX book has no influence)');
  const out = await replayStored({ ...fakeStore(1), variants: replayVariants(WR).filter((v) => v.label === 'today' || v.label.startsWith('ω')) });
  const txt = describeReplay(out);
  assert.match(txt, /Internal ω \(Binance perp/); assert.match(txt, /ω flow: leaning long \d+% \/ short \d+%/);
  assert.match(txt, /ω flow \+ EMA: leaning long/);
});

await t('PR #107 a fourth paper book "Pro + RPI, no hanging exit": own keys, RPI on and no exit order, in the /quotes table', () => {
  assert.equal(parseBook('rpinohang'), 'rpinohang');
  assert.deepEqual(bookPrefixes('rpinohang'), { q: 'h1qrn:', m: 'h1mrn:' });
  const rn = quoteConfig({ ...WR, QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'none' });
  assert.equal(rn.exitMode, 'none'); assert.equal(rn.rpiShare, 0.5);
  const st = (pnl) => ({ pnl, position: 0, maxDrawdown: 0.1, counts: { fills: 3, rpiFills: 1 }, cfg: rn });
  const head = describeBooks(BOOKS.map((b, i) => [BOOK_LABEL[b], st(i)]));
  assert.match(head, /Pro \+ RPI, no hanging exit\s+3\.00/);
  const lines = head.split('\n').slice(1, 6);
  assert.equal(new Set(lines.map((l) => l.indexOf('PnL$') >= 0 ? l.indexOf('PnL$') + 4 : l.search(/\d\.\d\d(?=\s+\d+\s+\d+)/) + 4)).size, 1, 'columns line up with the longest name');
  assert.match(head, /RPI = fills/); assert.match(head, /No hanging exit = no exit order/);
});

if (fails) { console.log(`\n${fails} step-2 test(s) FAILED`); process.exit(1); }
console.log('\nall step-2 tests passed');
