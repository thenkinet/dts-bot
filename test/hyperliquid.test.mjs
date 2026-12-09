// PR #167: Hyperliquid BTC perp feed, its recording and archive, open interest and funding for every venue, and the
// backup reference price (Binance perp -> Hyperliquid -> Binance spot).
import assert from 'node:assert/strict';
import { hlEvents, hyperliquidSocket, PING_MS } from '../src/hyperliquid-ws.js';
import { Feed, SNAPSHOT_COLS, CTX_COLS } from '../src/feed.js';
import { pickReference, RecordedPrices } from '../src/market-view.js';
import { FEEDS, describeGate, NO_REFERENCE } from '../src/health.js';
import { venueEntries, H1_HL_BBO_PREFIX, H1_HL_TRADE_PREFIX, H1_CTX_PREFIX, Observer, h1Config } from '../src/recorder.js';
import { hyperliquidSource } from '../src/archive/source-hyperliquid.js';
import { contextSource, contextMarkets } from '../src/archive/source-context.js';
import { SOURCES } from '../src/archive/sources.js';
import { binanceContext, openInterest } from '../src/binance-rest.js';
import { ReplayMarket, rowsToEvents } from '../src/replay-quotes.js';
import { prefixOf, keepFor } from '../desk/src/recorder.js';

let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.stack?.split('\n').slice(0, 3).join('\n      ')}`); } };

// --- messages ---------------------------------------------------------------------------------------------------
const BBO = { channel: 'bbo', data: { coin: 'BTC', time: 1000, bbo: [{ px: '90000.0', sz: '1.5', n: 3 }, { px: '90001.0', sz: '0.7', n: 2 }] } };
const TRADES = { channel: 'trades', data: [
  { coin: 'BTC', side: 'B', px: '90001.0', sz: '0.01', hash: '0x', time: 1001, tid: 11, users: ['a', 'b'] },
  { coin: 'BTC', side: 'A', px: '90000.0', sz: '0.02', hash: '0x', time: 1002, tid: 12, users: ['a', 'b'] }] };
const CTX = { channel: 'activeAssetCtx', data: { coin: 'BTC', ctx: { markPx: '90000.5', midPx: '90000.5', oraclePx: '89990.0', funding: '0.0000125', openInterest: '30000.5', premium: '0.0001', dayNtlVlm: '1' } } };

await t('messages: best bid/ask, trades (B = buy taker, A = sell taker), asset context; the rest ignored', () => {
  const [b] = hlEvents(BBO, 1050);
  assert.deepEqual(b, { kind: 'hlBbo', coin: 'BTC', bid: 90000, ask: 90001, bidSize: 1.5, askSize: 0.7, exchTs: 1000, at: 1050 });
  const tr = hlEvents(TRADES, 1060);
  assert.equal(tr.length, 2);
  assert.deepEqual([tr[0].side, tr[1].side, tr[0].id, tr[1].exchTs], ['BUY', 'SELL', 11, 1002]);
  const [c] = hlEvents(CTX, 1070);
  assert.deepEqual([c.kind, c.funding, c.openInterest, c.oracle, c.mark, c.premium], ['hlCtx', 0.0000125, 30000.5, 89990, 90000.5, 0.0001]);
  assert.deepEqual(hlEvents({ channel: 'pong' }, 1), []);
  assert.deepEqual(hlEvents({ channel: 'subscriptionResponse', data: {} }, 1), []);
  assert.deepEqual(hlEvents({ channel: 'bbo', data: { coin: 'BTC', time: 1, bbo: [null, { px: '1', sz: '1', n: 1 }] } }, 1), [], 'a missing side: no price');
});

await t('socket: public subscriptions only (bbo, trades, asset context for BTC), a ping every 30 s, other coins dropped', async () => {
  const sent = [], events = [];
  let onMsg = null, clock = 0;
  const ws = { accept() {}, send: (x) => sent.push(JSON.parse(x)), close() {}, addEventListener: (k, f) => { if (k === 'message') onMsg = f; } };
  const sock = hyperliquidSocket({ coin: 'BTC', onEvent: (e) => events.push(e), fetchFn: async (url, init) => { assert.equal(url, 'https://api.hyperliquid.xyz/ws'); assert.equal(init.headers.Upgrade, 'websocket'); return { webSocket: ws }; }, now: () => clock, setTimer: () => {} });
  await sock.start();
  assert.deepEqual(sent.map((m) => [m.method, m.subscription.type, m.subscription.coin]), [['subscribe', 'bbo', 'BTC'], ['subscribe', 'trades', 'BTC'], ['subscribe', 'activeAssetCtx', 'BTC']]);
  assert.ok(sent.every((m) => !JSON.stringify(m).match(/user|order|key|sign/i)), 'no account, no order, nothing private');
  onMsg({ data: JSON.stringify(BBO) });
  onMsg({ data: JSON.stringify({ channel: 'bbo', data: { coin: 'ETH', time: 1, bbo: [{ px: '3000', sz: '1' }, { px: '3001', sz: '1' }] } }) });
  assert.equal(events.length, 1, 'another coin is not ours');
  events.length = 0;
  for (clock = 1000; clock < PING_MS; clock += 1000) { onMsg({ data: JSON.stringify(CTX) }); sock.watch(clock); }
  assert.equal(sent.length, 3, 'no ping before 30 s');
  clock = PING_MS; sock.watch(clock); assert.deepEqual(sent.at(-1), { method: 'ping' });
  onMsg({ data: '{"channel":"pong"}' });
  clock = PING_MS + 14_000; assert.equal(sock.watch(clock), null, 'the pong keeps it alive');
});

// --- feed ------------------------------------------------------------------------------------------------------
const feedWith = () => { const f = new Feed({ market: 'BTC-USD-PERP' }); f.recordVenues(); return f; };
const ev = (m, at) => hlEvents(m, at);

await t('feed: Hyperliquid mid, recorded rows, trade listeners, hlUsd in each 100 ms row', () => {
  const f = feedWith(), heard = [];
  f.hlTradeListeners.add((x) => heard.push(x));
  for (const e of [...ev(BBO, 1050), ...ev(TRADES, 1060), ...ev(CTX, 1070)]) f.onHyperliquid(e);
  assert.equal(f.hlMid(), 90000.5);
  assert.equal(heard.length, 2); assert.deepEqual(heard[0], { t: 1001, at: 1060, px: 90001, sz: 0.01, side: 'BUY', id: 11 });
  const row = f.snapshot(1100);
  assert.equal(row[SNAPSHOT_COLS.indexOf('hlUsd')], 90000.5);
  const v = f.drainVenues();
  assert.deepEqual(v.hlBbo, [[1000, 1050, 90000, 90001, 1.5, 0.7]]);
  assert.deepEqual(v.hlTrades, [[1001, 1060, 90001, 0.01, 1, 11], [1002, 1060, 90000, 0.02, -1, 12]]);
  assert.equal(v.ctx.length, 1);
  const c = Object.fromEntries(CTX_COLS.map((k, i) => [k, v.ctx[0][i]]));
  assert.equal(c.venue, 'hyperliquid'); assert.equal(c.openInterest, 30000.5);
  assert.ok(Math.abs(c.funding8h - 0.0001) < 1e-12, 'hourly funding x 8 = per 8 h');
  assert.equal(c.index, 89990); assert.equal(c.premium, 0.0001);
  assert.equal(f.drainVenues().hlBbo.length, 0, 'drained once');
  assert.equal(f.lastAt('hl'), 1070, 'alive = any market message');
});

await t('context rows: one when something changed, at most one a second per venue; Binance and Paradex too', () => {
  const f = feedWith();
  f.onBinanceContext({ t: 5000, at: 5010, openInterest: 80000, funding: 0.0001, mark: 90010, index: 90000 });
  f.onBinanceContext({ t: 5500, at: 5510, openInterest: 80001, funding: 0.0001, mark: 90010, index: 90000 });   // < 1 s later
  f.onBinanceContext({ t: 7000, at: 7010, openInterest: 80000, funding: 0.0001, mark: 90010, index: 90000 });   // nothing changed
  f.onBinanceContext({ t: 8000, at: 8010, openInterest: 80002, funding: 0.0001, mark: 90010, index: 90000 });
  f.onParadex('markets_summary', { mark_price: '90005', underlying_price: '90000', last_traded_price: '90004', funding_rate: '0.00005', open_interest: '120.5', created_at: 8100 }, 8120);
  const rows = f.drainVenues().ctx;
  assert.deepEqual(rows.map((r) => [r[0], r[3]]), [['binance', 80000], ['binance', 80002], ['paradex', 120.5]]);
  assert.ok(Math.abs(rows[0][8] - (90010 / 90000 - 1)) < 1e-12, 'premium = mark / index - 1');
  assert.equal(rows[0][5], 0.0001, 'Binance funding is already per 8 h');
});

// --- reference: the backup ------------------------------------------------------------------------------------
await t('reference order: Binance perp, then Hyperliquid + its gap, then spot + its gap, then Hyperliquid alone, then spot', () => {
  const now = 100_000, fresh = { at: now - 100 }, stale = { at: now - 10_000 };
  const perp = { price: 90_010, ...fresh }, hl = { price: 90_000, ...fresh }, spot = { price: 89_950, ...fresh };
  const hlGap = { v: 10 / 90_000, at: now - 1000 }, basis = { v: 60 / 89_950, at: now - 1000 };
  assert.equal(pickReference({ perp, hl, hlGap, spot, basis }, now).src, 'perp');
  const r = pickReference({ perp: { ...perp, ...stale }, hl, hlGap, spot, basis }, now);
  assert.equal(r.src, 'hl'); assert.ok(Math.abs(r.price - 90_010) < 1e-6, 'Hyperliquid + gap = where the Binance perp would be');
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl: { ...hl, ...stale }, hlGap, spot, basis }, now).src, 'spot');
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl, hlGap: null, spot, basis }, now).src, 'spot', 'no Hyperliquid gap known yet: spot + its gap first');
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl, hlGap: null, spot, basis: null }, now).src, 'hl-raw', 'no gap at all: Hyperliquid (a perp) before plain spot');
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl: { ...hl, ...stale }, spot, basis: null }, now).src, 'spot-raw');
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl: { ...hl, ...stale }, spot: { ...spot, ...stale } }, now), null);
  assert.equal(pickReference({ perp: { ...perp, ...stale }, hl, hlGap: { ...hlGap, at: now - 2 * 3_600_000 }, spot, basis }, now).src, 'spot', 'a gap older than an hour is not trusted');
  assert.equal(pickReference({ perp, spot, basis }, now).src, 'perp', 'old callers (no hl) unchanged');
  assert.equal(FEEDS.hl.role, 'reference'); assert.equal(FEEDS.hl.staleMs, 3000);
  assert.match(describeGate({ ok: true, reference: { src: 'hl' } }), /reference Hyperliquid perp \+ last gap to the Binance perp/);
  assert.match(NO_REFERENCE, /Binance perp, Hyperliquid and Binance spot all stale/);
});

await t('live feed: the gap follows perp / Hyperliquid while both are fresh; the quoting hears Hyperliquid only when it is the reference', () => {
  const f = feedWith();
  let told = 0;
  f.refListeners.add(() => told++);
  f.onHyperliquid({ kind: 'hlBbo', coin: 'BTC', bid: 89_999, ask: 90_001, exchTs: 1, at: 1000 });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 90_009, ask: 90_011, exchTs: 1, at: 1010 });
  assert.ok(Math.abs(f.hlGap.v - (90_010 / 90_000 - 1)) < 1e-12);
  told = 0;
  f.onHyperliquid({ kind: 'hlBbo', coin: 'BTC', bid: 90_000, ask: 90_002, exchTs: 2, at: 1100 });
  assert.equal(told, 0, 'perp live: a Hyperliquid change does not wake the quoting (no extra work on the trading path)');
  assert.equal(f.reference(1100).src, 'perp');
  f.onHyperliquid({ kind: 'hlBbo', coin: 'BTC', bid: 90_001, ask: 90_003, exchTs: 3, at: 4000 });   // perp silent 3 s
  assert.equal(told, 1, 'perp silent: each Hyperliquid change is a new reference');
  const r = f.reference(4000);
  assert.equal(r.src, 'hl'); assert.ok(Math.abs(r.price - 90_002 * (1 + f.hlGap.v)) < 1e-6);
  assert.equal(f.status(4000).hyperliquid.mid, 90_002);
});

// --- recorder, desk, archive -----------------------------------------------------------------------------------
await t('recorder: settings, minute keys (busy minutes split like the Binance trades), the desk keeps them 48 h', () => {
  const cfg = h1Config({ H1_FEED: 'on', H1_HYPERLIQUID: 'on' });
  assert.equal(cfg.hyperliquid, true); assert.equal(cfg.hlCoin, 'BTC'); assert.equal(cfg.binanceCtxMs, 10_000);
  assert.equal(h1Config({ BINANCE_CONTEXT_S: '0' }).binanceCtxMs, 0);
  assert.equal(h1Config({}).hyperliquid, false, 'off unless "on"');
  const big = Array.from({ length: 2500 }, (_, i) => [i, i, 1, 2, 1, 1]);
  const e = venueEntries(60_000, { hlBbo: big, hlTrades: [[1, 2, 3, 4, 1, 5]], ctx: [['hyperliquid', 1, 1, 2, 3, 24, 5, 6, 7]] });
  const keys = Object.keys(e).sort();
  assert.deepEqual(keys, ['h1hb:000000000060000', 'h1hb:000000000060000:1', 'h1ht:000000000060000', 'h1x:000000000060000']);
  for (const k of keys) assert.ok(prefixOf(k), `the desk accepts ${k}`);
  for (const p of [H1_HL_BBO_PREFIX, H1_HL_TRADE_PREFIX, H1_CTX_PREFIX]) assert.equal(keepFor(p, { keepMs: 7, shortKeepMs: 2 }), 2);
});

await t('recorder: one Hyperliquid connection when on; Binance open interest read in the background through the named relay slot', async () => {
  const urls = [], saved = [];
  let clock = 1_000_000;
  const relayFetch = async (u) => { urls.push(u); return new Response(u.includes('openInterest') ? JSON.stringify({ openInterest: '80000.5', time: 999_000 }) : JSON.stringify({ markPrice: '90010', indexPrice: '90000', lastFundingRate: '0.0001', time: 999_500 }), { status: 200 }); };
  const fetchFn = async () => ({ status: 503, text: async () => 'no', webSocket: null });
  const cfg = h1Config({ H1_FEED: 'on', H1_HYPERLIQUID: 'on', PERP_RELAY_SLOT: 'small-0' });
  const obs = new Observer(cfg, { save: async (x) => saved.push(x), getJwt: null, fetchFn, relayFetch, now: () => clock, setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  assert.equal(obs.sockets.filter((s) => s.name.startsWith('hyperliquid')).length, 1);
  assert.ok(obs.health.keys.includes('hl'));
  obs.tick(clock);
  await new Promise((r) => setTimeout(r, 10));
  const ctxUrls = () => urls.filter((u) => !u.includes('/fapi/v1/time'));   // PR #194: the clock reads (3 a minute) aside
  assert.equal(ctxUrls().length, 2);
  assert.equal(urls.length - ctxUrls().length, 3, 'PR #194: Binance clock read through the relay, best of 3');
  assert.ok(urls.every((u) => u.includes('slot=small-0')), 'the running relay is asked, no other container woken');
  assert.deepEqual(obs.feed.binanceCtx && [obs.feed.binanceCtx.openInterest, obs.feed.binanceCtx.funding], [80000.5, 0.0001]);
  obs.tick(clock + 5000); await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctxUrls().length, 2, 'every 10 s, not every tick');
  clock += 61_000; obs.tick(clock); await new Promise((r) => setTimeout(r, 10));
  const keys = saved.flatMap((x) => Object.keys(x));
  assert.ok(keys.some((k) => k.startsWith('h1x:')), 'the minute is saved with its context rows');
  const off = new Observer(h1Config({ H1_FEED: 'on' }), { save: async () => {}, fetchFn, now: () => clock, setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  assert.equal(off.sockets.some((s) => s.name.startsWith('hyperliquid')), false, 'off: no connection');
  assert.ok(!off.health.keys.includes('hl'));
});

await t('binanceContext / openInterest: slot passed (never "auto"); a failed read = null', async () => {
  const urls = [];
  const ok = async (u) => { urls.push(u); return new Response('{"openInterest":"1","time":5}', { status: 200 }); };
  await openInterest(ok, 'BTCUSDT', 'small-0');
  assert.ok(urls.every((u) => u.includes('slot=small-0')));
  urls.length = 0; await openInterest(ok, 'BTCUSDT', 'auto');
  assert.ok(urls.every((u) => !u.includes('slot=')));
  assert.equal(await binanceContext(async () => new Response('x', { status: 500 }), 'BTCUSDT', { slot: 'small-0' }), null);
});

const rangeOf = (data) => async (prefix, from, to) => Object.entries(data).filter(([k]) => k.startsWith(prefix) && Number(k.slice(prefix.length, prefix.length + 15)) >= from && Number(k.slice(prefix.length, prefix.length + 15)) < to);
await t('archive: Hyperliquid trades and best bid/ask, venue=hyperliquid market=BTC-PERP, shared columns', async () => {
  const H = 3_600_000 * 500;
  const data = venueEntries(H + 60_000, { hlBbo: [[1, 2, 90000, 90001, 1.5, 0.7]], hlTrades: [[1, 2, 90001, 0.01, 1, 11]], ctx: [] });
  assert.ok(SOURCES.includes(hyperliquidSource) && SOURCES.includes(contextSource), 'one line each in sources.js');
  assert.equal(hyperliquidSource.market({}), 'BTC-PERP');
  assert.equal(hyperliquidSource.enabled({ H1_HYPERLIQUID: 'on' }), true);
  const out = await hyperliquidSource.collect(H, { readRange: rangeOf(data), market: 'BTC-PERP' });
  const pieces = {};
  for (const [k, d] of Object.entries(out)) { pieces[k] = ''; const r = await d.stream(async (x) => { pieces[k] += x; }); d.count = r.lines; }
  assert.equal(out.trades.dataset, 'trades'); assert.equal(out.trades.venue, 'hyperliquid');
  assert.equal(pieces.trades, 'hyperliquid,BTC-PERP,1,2,90001,0.01,1,,11\n', 'TRADES: venue, market, t, at, price, size, side, rpi (blank), id');
  assert.equal(pieces.bbo, 'hyperliquid,BTC-PERP,1,2,90000,90001,1.5,0.7\n');
  assert.deepEqual(hyperliquidSource.quality(out), { trades: 1, bboChanges: 1 });
});

await t('archive: open interest and funding, one "context" file per venue, same columns', async () => {
  const H = 3_600_000 * 500;
  const data = venueEntries(H + 60_000, { hlBbo: [], hlTrades: [], ctx: [
    ['binance', 1, 2, 80000, 0.0001, 0.0001, 90010, 90000, 0.0001], ['hyperliquid', 3, 3, 30000, 0.00001, 0.00008, 90000, 89990, 0.0001], ['paradex', 4, 5, 120, 0.00005, 0.00005, 90005, 90000, null]] });
  const env = { MARKET: 'BTC-USD-PERP' };
  assert.deepEqual(contextMarkets(env), { binance: 'BTCUSDT-PERP', hyperliquid: 'BTC-PERP', paradex: 'BTC-USD-PERP' });
  const out = await contextSource.collect(H, { readRange: rangeOf(data), env });
  assert.deepEqual(Object.keys(out).sort(), ['binance-context', 'hyperliquid-context', 'paradex-context']);
  assert.equal(out['binance-context'].market, 'BTCUSDT-PERP'); assert.equal(out['binance-context'].dataset, 'context');
  assert.deepEqual(out['binance-context'].lines, ['binance,BTCUSDT-PERP,1,2,80000,0.0001,0.0001,90010,90000,0.0001']);
  assert.deepEqual(out['paradex-context'].lines, ['paradex,BTC-USD-PERP,4,5,120,0.00005,0.00005,90005,90000,']);
  assert.equal(contextSource.enabled({ BINANCE_CONTEXT_S: '0' }), false);
});

// --- replay: the same backup as live ----------------------------------------------------------------------------
await t('replay: hlUsd rows give the same fallback as live (Binance perp stopped -> Hyperliquid + gap)', () => {
  const cols = SNAPSHOT_COLS, row = (t, perp, spot, hl) => cols.map((c) => ({ t, perpUsd: perp, binanceUsd: spot, hlUsd: hl, bid: 90000, ask: 90002 }[c] ?? null));
  const rows = [];
  for (let t = 0; t <= 4000; t += 100) rows.push(row(t, 90_010 + (t % 200 ? 0.5 : 0), 89_950 + (t % 200 ? 0.5 : 0), 90_000 + (t % 200 ? 0.5 : 0)));
  for (let t = 4100; t <= 12_000; t += 100) rows.push(row(t, 90_010, 89_950 + (t % 200 ? 0.5 : 0), 90_000 + (t % 200 ? 0.5 : 0)));   // perp frozen
  const m = new ReplayMarket();
  let last = null;
  for (const e of rowsToEvents({ cols, rows })) if (e.kind === 'ref') last = m.onRef(e);
  assert.equal(last.src, 'hl', 'perp unchanged > 5 s while the others move = stopped; Hyperliquid takes over');
  const rp = new RecordedPrices(); rp.update(1, 2, 0, null);
  assert.equal(rp.view('hl', 0), null, 'older rows without hlUsd: no Hyperliquid');
});

// --- engine busy: the cost of one message ----------------------------------------------------------------------
await t('engine work per Hyperliquid message stays tiny (parse + feed, measured here, not on Cloudflare)', () => {
  const f = feedWith();
  const texts = [JSON.stringify(BBO), JSON.stringify(TRADES), JSON.stringify(CTX)];
  const n = 30_000, t0 = performance.now();
  for (let i = 0; i < n; i++) for (const e of hlEvents(JSON.parse(texts[i % 3]), i)) f.onHyperliquid(e);
  const us = ((performance.now() - t0) / n) * 1000;
  console.log(`      ${us.toFixed(2)} microseconds per message`);
  assert.ok(us < 50, `${us} us per message`);
});

if (failed) { console.log(`\n${failed} hyperliquid test(s) FAILED`); process.exit(1); }
console.log('hyperliquid: all passed');
