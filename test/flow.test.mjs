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
  assert.equal(SNAPSHOT_COLS.at(-2), 'perpBuy', 'new columns go last, so older rows keep their meaning');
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

await t('Trend follower: buying pressure building -> long, filled 300 ms later at the Retail ask; fading -> exit at the bid', () => {
  // Quiet noise for 3 min, then buying ramps up for 40 s while the price rises, then selling.
  const noise = (tt) => (Math.sin(tt / 777) * 0.01);
  const net = (tt) => (tt < 180_000 ? noise(tt) : tt < 220_000 ? 0.05 : tt < 300_000 ? -0.05 : noise(tt));
  const px = (tt) => (tt < 180_000 ? 100_000 : tt < 260_000 ? 100_000 + (tt - 180_000) / 100 : 100_800 - (tt - 260_000) / 100);
  const tf = new TrendFollower(trendConfig({})).feed(allRows(minutes({ ms: 6 * 60_000, px, net })));
  const r = tf.result();
  assert.ok(r.longs >= 1, `went long (${JSON.stringify(r)})`);
  assert.ok(tf.trades.some((x) => x.dir > 0 && x.entry > 100_050 && x.exit > x.entry), 'a long bought into the rise and sold higher');
  assert.ok(r.orders <= 30 * 6 + 3, 'never more than the Retail limit of 30 a minute');
  const held = new TrendFollower(trendConfig({}, { minHoldS: 15 })).feed(allRows(minutes({ ms: 6 * 60_000, px, net }))).result();
  assert.ok(held.avgHoldS >= 15 && held.orders < r.orders, 'a minimum hold trades less');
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

await t('Trend follower: Paradex Retail limits (3/s, 30/min, 300/h, 1,000/day) are never exceeded', () => {
  assert.deepEqual(RETAIL_LIMITS.map((x) => x[1]), [3, 30, 300, 1000]);
  const tf = new TrendFollower(trendConfig({}));
  let ok = 0; for (let i = 0; i < 10; i++) if (tf.allowed(500)) { tf.sent.push(500); ok++; }
  assert.equal(ok, 3, '3 in one second');
  let n = 0; for (let s = 0; s < 120; s++) if (tf.allowed(2000 + s * 1000)) { tf.sent.push(2000 + s * 1000); n++; }
  assert.ok(n <= 30 * 2 + 3, `about 30 a minute (${n} in 2 min)`);
});

await t('Trend follower: a gap in the record closes the position; rows without flow do nothing', () => {
  const tf = new TrendFollower(trendConfig({}));
  tf.pos = 1; tf.entry = { px: 100, at: 0 };
  tf.row({ t: 0, rb: 100, ra: 101, net: 0 }); tf.row({ t: 10_000, rb: 102, ra: 103, net: 0 });
  assert.equal(tf.pos, 0); assert.equal(tf.trades[0].why, 'gap'); near(tf.trades[0].bp, 200, 1e-9);
  const old = new TrendFollower(trendConfig({})).feed(allRows(minutes({ ms: 3 * 60_000, net: () => null }))).result();
  assert.equal(old.trades, 0); assert.equal(old.flowH, 0);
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
  const net = (tt) => (tt < 180_000 ? Math.sin(tt / 777) * 0.01 : tt < 220_000 ? 0.05 : -0.05);
  const px = (tt) => (tt < 180_000 ? 100_000 : 100_000 + (tt - 180_000) / 200);
  const mins = minutes({ ms: 6 * 60_000, px, net });
  let reads = 0;
  const readMinutes = async (kind, a, b) => { reads++; return kind === 'trades' ? [] : [...mins.entries()].filter(([m]) => m >= a && m < b).map(([, v]) => v); };
  const env = { QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' };
  const out = await flowStored({ readMinutes, from: 0, to: 6 * 60_000, env, makerVariants: makerFlowVariants(env), QuoteReplay, rowsToEvents, tradesToEvents });
  assert.equal(reads, 2, 'rows and trades read once for all settings');
  assert.equal(out.trend.length, 5); assert.equal(out.makers.length, 4);
  const text = describeFlow(out);
  for (const s of ['A. Retail trend follower', 'your rule, 1 min', 'no speed bump', 'B. Pro maker', '+ flow alarm p99', 'Unverified']) assert.ok(text.includes(s), s);
  const empty = describeFlow(await flowStored({ readMinutes: async () => [], from: 0, to: 3_600_000, env, makerVariants: [], QuoteReplay, rowsToEvents, tradesToEvents }));
  assert.ok(empty.includes('No Binance order flow saved'));
});

await t('No order path: flow.js never sends anything', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/flow.js', import.meta.url), 'utf8');
  for (const bad of ['fetch(', 'paradex-client', 'executor', 'WebSocket']) assert.ok(!src.includes(bad), bad);
});

if (fails) { console.log(`\n${fails} flow test(s) FAILED`); process.exit(1); }
console.log('\nflow tests passed');
