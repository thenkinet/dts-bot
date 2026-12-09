// PR #67: Binance perp order flow (recorded in each 100 ms row) and the two paper studies of /flow:
// the Retail trend follower and the Pro maker's flow alarm. Nothing here touches the network.
import assert from 'node:assert/strict';
import { Feed, SNAPSHOT_COLS } from '../src/feed.js';
import { pct, WindowSum, Samples, flowRows, trendConfig, TrendFollower, FlowAlarm, flowStored, makerFlowVariants, describeFlow, RETAIL_LIMITS } from '../src/flow.js';
import { QuoteReplay, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);
globalThis.fetch = () => { throw new Error('network used in a flow test'); };

await t('Feed: Binance perp market buys and sells go into each 100 ms row, then start again from 0', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 100, ask: 101, exchTs: 1, at: 1 });
  f.onBinance({ kind: 'perpTrade', symbol: 'BTCUSDT', price: 100, size: 0.5, side: 'BUY', exchTs: 1, at: 2 });
  f.onBinance({ kind: 'perpTrade', symbol: 'BTCUSDT', price: 100, size: 0.2, side: 'SELL', exchTs: 1, at: 3 });
  f.onBinance({ kind: 'perpTrade', symbol: 'BTCUSDT', price: 100, size: 0.3, side: 'BUY', exchTs: 1, at: 4 });
  f.onBinance({ kind: 'perpTrade', symbol: 'ETHUSDT', price: 1, size: 9, side: 'BUY', exchTs: 1, at: 4 });   // other symbol: ignored
  f.onBinance({ kind: 'trade', symbol: 'BTCUSDT', price: 100, size: 9, side: 'BUY', exchTs: 1, at: 4 });      // spot: not counted
  const I = (c) => SNAPSHOT_COLS.indexOf(c);
  const r1 = f.snapshot(100);
  assert.equal(r1[I('perpBuy')], 0.8); assert.equal(r1[I('perpSell')], 0.2);
  const r2 = f.snapshot(200);
  assert.equal(r2[I('perpBuy')], 0); assert.equal(r2[I('perpSell')], 0);
  const none = new Feed({ market: 'BTC-USD-PERP' }).snapshot(100);
  assert.equal(none[I('perpBuy')], null, 'blank before the perp feed has spoken');
  assert.equal(SNAPSHOT_COLS.indexOf('perpBuy'), 15, 'new columns go last, so older rows keep their meaning');   // PR #167 added hlUsd after perpSell
});

await t('Percentiles and a running window sum', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(pct(s, 50), 5); assert.equal(pct(s, 75), 8); assert.equal(pct(s, 90), 9); assert.equal(pct(s, 100), 10); assert.equal(pct([], 50), null);
  const sm = new Samples(5); for (const x of [5, 1, 4, 2, 3, 9, 9]) sm.push(x);   // keeps the last 5: 4 2 3 9 9
  assert.deepEqual(sm.sorted, [2, 3, 4, 9, 9]); assert.equal(sm.p(50), 4);
  const w = new WindowSum(1000);
  w.push(0, 1); w.push(500, 2); assert.equal(w.push(999, 3), 6); assert.equal(w.push(1000, 0), 5, 'the point at 0 leaves at 1000');
});

// Minutes of rows: Retail book around px(t), flow net(t) per row.
function minutes({ from = 0, ms = 10 * 60_000, px = () => 100_000, net = () => 0, half = 0.7 } = {}) {
  const I = Object.fromEntries(SNAPSHOT_COLS.map((c, i) => [c, i]));
  const out = new Map();
  for (let tt = from; tt < from + ms; tt += 100) {
    const m = tt - (tt % 60_000);
    if (!out.has(m)) out.set(m, { cols: SNAPSHOT_COLS, rows: [] });
    const r = SNAPSHOT_COLS.map(() => null), p = px(tt), n = net(tt);
    Object.assign(r, { [I.t]: tt, [I.bid]: p - 5, [I.ask]: p + 5, [I.fair]: p, [I.perpUsd]: p, [I.binanceUsd]: p, [I.retailBid]: p - half, [I.retailAsk]: p + half,
      [I.perpBuy]: n == null ? null : Math.max(0, n), [I.perpSell]: n == null ? null : Math.max(0, -n) });
    out.get(m).rows.push(r);
  }
  return out;
}
const allRows = (mins) => [...mins.values()].flatMap((m) => flowRows(m));

// Seeded noise, so runs are repeatable.
const rng = (seed = 7) => { let x = seed; return () => ((x = (x * 16807) % 2147483647) / 2147483647); };

await t('Trend follower: the rule, once per bar, against the last bars\' percentiles (long side and mirrored short side)', () => {
  const tf = new TrendFollower(trendConfig({}));
  for (let i = 1; i <= 100; i++) tf.hist.push(i);   // last 60 bars: 41..100 -> p10 46, p25 55, p50 70, p75 85, p90 94
  let clock = 0;
  const go = (of) => { tf.inflight = null; clock += 120_000; tf.decide({ t: clock, rb: 99, ra: 101 }, of); return tf.inflight?.target ?? tf.pos; };
  assert.equal(go(90), 1, 'p75 < OF <= p90: go long');
  assert.equal(go(95), 0, 'above p90 while flat: nothing');
  assert.equal(go(60), 0, 'between p50 and p75 while flat: nothing');
  assert.equal(go(50), -1, 'p10 <= OF < p25: go short (mirror)');
  assert.equal(go(40), 0, 'below p10 while flat: nothing');
  tf.pos = 1; tf.entry = { px: 100, at: 0 };
  assert.equal(go(80), 1, 'long, between p50 and p90: hold');
  assert.equal(go(95), 0, 'long, above p90: exit');
  assert.equal(go(65), 0, 'long, below p50: exit');
  assert.equal(go(50), -1, 'long, then a short signal: exit and go short in one order');
  tf.pos = -1;
  assert.equal(go(60), -1, 'short, between p10 and p50: hold');
  assert.equal(go(40), 0, 'short, below p10: exit');
  assert.equal(go(75), 0, 'short, above p50: exit');
});

await t('Trend follower: 1-minute bars and volume bars both decide about once a minute, far under the Retail limits', () => {
  const r = rng();
  const net = (tt) => (r() - 0.5) * 0.4;
  const rows = allRows(minutes({ ms: 4 * 3_600_000, px: (tt) => 100_000 + Math.sin(tt / 600_000) * 300, net }));
  for (const bars of ['time', 'volume']) {
    const res = new TrendFollower(trendConfig({ FLOW_BARS: bars })).feed(rows).result();
    assert.ok(res.barsPerH > 40 && res.barsPerH < 80, `${bars}: ${res.barsPerH} bars an hour`);
    assert.ok(res.trades > 0, `${bars}: it trades`);
    assert.ok(res.ordersPerH <= 60, `${bars}: ${res.ordersPerH} orders an hour`);
    assert.equal(res.blocked, 0, `${bars}: never near the Retail limits`);
  }
});

await t('Trend follower: a long bought on a buying bar is filled 300 ms later at the Retail ask', () => {
  const tf = new TrendFollower(trendConfig({}));
  for (let i = 1; i <= 60; i++) tf.hist.push(i);
  tf.decide({ t: 1000, rb: 100_000, ra: 100_001 }, 50);   // p75 45, p90 54: long
  assert.equal(tf.inflight.side, 'BUY');
  tf.row({ t: 1100, rb: 100_000, ra: 100_001, net: 0, vol: 0 });
  assert.equal(tf.pos, 0, 'not yet: the speed bump');
  tf.row({ t: 1400, rb: 100_002, ra: 100_003, net: 0, vol: 0 });
  assert.equal(tf.pos, 1); assert.equal(tf.entry.px, 100_003, 'the ask 320 ms after the signal');
  near(tf.result().delayCostBp, 0.2, 1e-4);
});

await t('Trend follower: the IOC finds nothing when the price runs past its limit during the bump', () => {
  const tf = new TrendFollower(trendConfig({}, { slipBps: 1 }));
  tf.inflight = { at: 0, target: 1, side: 'BUY', sigPx: 100_000, limit: 100_010 };
  tf.land({ t: 320, rb: 100_019, ra: 100_020 });
  assert.equal(tf.pos, 0); assert.equal(tf.result().missed, 1);
  tf.inflight = { at: 1000, target: 1, side: 'BUY', sigPx: 100_000, limit: 100_010 };
  tf.land({ t: 1320, rb: 100_004, ra: 100_005 });
  assert.equal(tf.pos, 1); near(tf.result().delayCostBp, 0.5, 1e-9);
});

await t('Trend follower: Paradex Retail limits (3/s, 30/min, 500/h, 2,000/day) are never exceeded', () => {
  assert.deepEqual(RETAIL_LIMITS.map((x) => x[1]), [3, 30, 500, 2000]);   // PR #191: Paradex support's figures
  const tf = new TrendFollower(trendConfig({}));
  let ok = 0; for (let i = 0; i < 10; i++) if (tf.allowed(500)) { tf.sent.push(500); ok++; }
  assert.equal(ok, 3, '3 in one second');
  let n = 0; for (let s = 0; s < 120; s++) if (tf.allowed(2000 + s * 1000)) { tf.sent.push(2000 + s * 1000); n++; }
  assert.ok(n <= 30 * 2 + 3, `about 30 a minute (${n} in 2 min)`);
});

await t('Trend follower: a gap in the record closes the position; rows without flow do nothing', () => {
  const tf = new TrendFollower(trendConfig({}));
  tf.pos = 1; tf.entry = { px: 100, at: 0 };
  tf.row({ t: 0, rb: 100, ra: 101, net: 0, vol: 0 }); tf.row({ t: 10_000, rb: 102, ra: 103, net: 0, vol: 0 });
  assert.equal(tf.pos, 0); assert.equal(tf.trades[0].why, 'gap'); near(tf.trades[0].bp, 200, 1e-9);
  const old = new TrendFollower(trendConfig({})).feed(allRows(minutes({ ms: 3 * 60_000, net: () => null }))).result();
  assert.equal(old.trades, 0); assert.equal(old.flowH, 0); assert.equal(old.bars, 0);
});

await t('Flow alarm: a 1 s burst of market buys far above the last minutes pulls our asks', () => {
  const a = new FlowAlarm({ pct: 99 });
  let fired = null;
  let quiet = 0;
  for (let tt = 0; tt < 300_000; tt += 100) if (a.onRow(tt, Math.sin(tt / 333) * 0.01)) quiet++;
  assert.ok(quiet < 3000 * 0.03, `rare in quiet times (${quiet} rows of 3,000)`);
  for (let tt = 300_000; tt < 301_000; tt += 100) fired = fired || a.onRow(tt, 2);
  assert.equal(fired, 'SELL');
  let down = null; for (let tt = 305_000; tt < 306_000; tt += 100) down = down || a.onRow(tt, -2);
  assert.equal(down, 'BUY');
  const cold = new FlowAlarm(); assert.equal(cold.onRow(0, 50), null, 'no alarm before 2 min of history');
});

await t('Maker replay with QUOTE_FLOW_CANCEL = "on": the alarm pulls the side in the way; off by default', () => {
  const net = (tt) => (tt > 400_000 && tt < 401_000 ? 3 : Math.sin(tt / 333) * 0.01);
  const ev = [...minutes({ ms: 8 * 60_000, net }).values()].flatMap((m) => rowsToEvents(m));
  const env = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
  const on = new QuoteReplay({ ...env, QUOTE_FLOW_CANCEL: 'on' }).feed(ev).result();
  const off = new QuoteReplay(env).feed(ev).result();
  assert.ok(on.st.stats.flowCancels >= 1, `flow cancels ${on.st.stats.flowCancels}`);
  assert.ok(!off.st.stats.flowCancels);
});

await t('/flow: both studies over saved minutes, read once; the answer names what is unverified', async () => {
  const r = rng(3);
  const mins = minutes({ ms: 90 * 60_000, px: (tt) => 100_000 + Math.sin(tt / 600_000) * 200, net: () => (r() - 0.5) * 0.4 });
  let reads = 0;
  const readMinutes = async (kind, a, b) => { reads++; return kind === 'trades' ? [] : [...mins.entries()].filter(([m]) => m >= a && m < b).map(([, v]) => v); };
  const env = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
  const out = await flowStored({ readMinutes, from: 0, to: 90 * 60_000, env, makerVariants: makerFlowVariants(env), QuoteReplay, rowsToEvents, tradesToEvents });
  assert.equal(reads, 18, 'rows and trades read once for all settings (9 slices of 10 min)');
  assert.equal(out.trend.length, 5); assert.equal(out.makers.length, 7);
  const text = describeFlow(out);
  for (const s of ['A. Retail trend follower', '1-min bars', 'volume bars', 'no bump', 'B. Pro maker', '+ flow alarm p99', 'RPI maker', 'RPI strict fills', 'RPI + flow p99', 'Unverified']) assert.ok(text.includes(s), s);
  const empty = describeFlow(await flowStored({ readMinutes: async () => [], from: 0, to: 3_600_000, env, makerVariants: [], QuoteReplay, rowsToEvents, tradesToEvents }));
  assert.ok(empty.includes('No Binance order flow saved'));
});

// PR #69: the RPI maker (paper). Same quoting, posted as RPI orders: the Retail book, Retail takers only.
const resting = (r, at, side) => [...r.oms.orders.values()].filter((o) => o.side === side && at >= o.liveAt && o.cancelAt == null).sort((a, b) => b.price - a.price);

await t('RPI maker: quotes sit against the Retail book; only trades marked RPI fill them; strict needs a trade through our price', () => {
  const ev = [...minutes({ ms: 3 * 60_000, half: 0.7 }).values()].flatMap((m) => rowsToEvents(m));
  assert.ok(ev.some((e) => e.kind === 'paradex' && e.rb === 100_000 - 0.7 && e.ra === 100_000 + 0.7), 'Retail best bid/ask carried in the events');
  const env = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
  const mk = (x) => new QuoteReplay({ ...env, ...x }).feed(ev);
  const pro = mk({}), rpi = mk({ QUOTE_VENUE: 'rpi' }), strict = mk({ QUOTE_VENUE: 'rpi', QUOTE_RPI_FILL: 'strict' });
  const at = ev.at(-1).at;
  const [b] = resting(rpi, at, 'BUY'), [s] = resting(rpi, at, 'SELL');
  assert.ok(b && s, 'the RPI maker quotes both sides');
  assert.ok(b.price < 100_000 + 0.7 && s.price > 100_000 - 0.7, `post-only against the Retail book (bid ${b.price}, ask ${s.price})`);
  assert.equal(resting(strict, at, 'BUY')[0].price, b.price, 'strict quotes the same way');
  // A Pro (non-RPI) taker sell far through every bid: fills the Pro maker, never the RPI maker.
  const big = { at: at + 1, kind: 'trade', px: 99_000, sz: 0.0001, side: 'SELL', rpi: false };
  pro.feed([big]); rpi.feed([big]);
  assert.equal(pro.result().st.counts.fills, 1);
  assert.equal(rpi.result().st.counts.fills, 0, 'non-RPI trades never reach RPI orders');
  // A Retail taker on RPI liquidity, exactly at our bid: PR #165, no row fills at our price any more (full-cross rule).
  const atBid = { at: at + 2, kind: 'trade', px: b.price, sz: 0.0001, side: 'SELL', rpi: true };
  rpi.feed([atBid]); strict.feed([atBid]);
  assert.equal(rpi.result().st.counts.fills, 0, 'PR #165: a trade at our price fills nothing');
  assert.equal(strict.result().st.counts.fills, 0, 'strict: RPI orders are last in line at their price');
  rpi.feed([{ ...atBid, at: at + 3, px: b.price - 0.1 }]); strict.feed([{ ...atBid, at: at + 3, px: b.price - 0.1 }]);
  assert.equal(rpi.result().st.counts.fills, 1, 'a trade through our price fills');
  assert.equal(strict.result().st.counts.fills, 1, 'strict: a trade through our price fills');
  assert.equal(rpi.result().rpiTrades, 2);
});

await t('RPI maker: no Retail book, no quotes; trades saved before PR #69 never fill it and /flow says so', async () => {
  const mins = minutes({ ms: 3 * 60_000 });
  for (const m of mins.values()) for (const r of m.rows) { r[SNAPSHOT_COLS.indexOf('retailBid')] = null; r[SNAPSHOT_COLS.indexOf('retailAsk')] = null; }
  const env = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
  const r = new QuoteReplay({ ...env, QUOTE_VENUE: 'rpi' }).feed([...mins.values()].flatMap((m) => rowsToEvents(m))).result();
  assert.equal(r.st.counts.placed, 0, 'nothing placed without the Retail book');
  assert.deepEqual(tradesToEvents({ rows: [[1, 2, 100, 0.1, -1]] })[0].rpiKnown, false);
  assert.equal(tradesToEvents({ rows: [[1, 2, 100, 0.1, -1, 1]] })[0].rpi, true);
  const tr = new Map([[0, { rows: [[1000, 1000, 100_000, 0.001, -1], [2000, 2000, 100_000, 0.001, 1, 0], [3000, 3000, 100_000, 0.001, -1, 1]] }]]);
  const fm = minutes({ ms: 10 * 60_000, net: () => 0.01 });
  const readMinutes = async (kind, a, b) => [...(kind === 'trades' ? tr : fm).entries()].filter(([m]) => m >= a && m < b).map(([, v]) => v);
  const out = await flowStored({ readMinutes, from: 0, to: 10 * 60_000, env, makerVariants: makerFlowVariants(env), QuoteReplay, rowsToEvents, tradesToEvents });
  assert.equal(out.trades, 3); assert.equal(out.rpiKnown, 2); assert.equal(out.rpiTrades, 1);
  const text = describeFlow(out);
  assert.ok(text.includes('1 of them RPI'), text);
  assert.ok(text.includes('saved before PR #69'), text);
});

await t('No order path: flow.js never sends anything', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/flow.js', import.meta.url), 'utf8');
  for (const bad of ['fetch(', 'paradex-client', 'executor', 'WebSocket']) assert.ok(!src.includes(bad), bad);
});

if (fails) { console.log(`\n${fails} flow test(s) FAILED`); process.exit(1); }
console.log('\nflow tests passed');
