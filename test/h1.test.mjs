// H1 read-only feed: order book and fair price, own orders, trades, sockets, lead-lag, snapshots.
import assert from 'node:assert/strict';
import { Lob } from '../src/lob.js';
import { ReadOnlyOms } from '../src/oms.js';
import { Trades } from '../src/trades.js';
import { Series, leadLag, describeLag, followThrough, describeFollow, priceAt } from '../src/leadlag.js';
import { Socket } from '../src/socket.js';
import { paradexSocket, channels, family } from '../src/paradex-ws.js';
import { binanceSockets, binancePerpSocket } from '../src/binance-ws.js';
import { Feed, SNAPSHOT_COLS } from '../src/feed.js';
import { Observer, h1Config, restBooks, snapshotsCsv, tradesCsv, H1_SNAP_PREFIX } from '../src/recorder.js';
import { describeFeed, describeLatency, placeLabel } from '../src/reports/feed.js';
import { fakeFetch } from './fake-ws.mjs';
import { TradeBookRace, describeRace } from '../src/race.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const flushAsync = () => new Promise((r) => setImmediate(r));
const book = (bids, asks, type = 's') => ({ update_type: type, seq_no: 1, last_updated_at: 1000, market: 'BTC-USD-PERP', deletes: [],
  inserts: [...bids.map(([price, size]) => ({ side: 'BUY', price: String(price), size: String(size) })), ...asks.map(([price, size]) => ({ side: 'SELL', price: String(price), size: String(size) }))], updates: [] });

await t('Book: a snapshot replaces everything; changes insert, update and delete levels', () => {
  const l = new Lob('BTC-USD-PERP');
  l.apply(book([[100, 1], [99, 2]], [[101, 1], [102, 3]]), 5);
  assert.deepEqual(l.best(), { bid: 100, bidSize: 1, ask: 101, askSize: 1 });
  l.apply({ update_type: 'd', deletes: [{ side: 'BUY', price: '100', size: '0' }], inserts: [{ side: 'SELL', price: '100.5', size: '2' }], updates: [{ side: 'BUY', price: '99', size: '5' }] }, 6);
  assert.deepEqual(l.best(), { bid: 99, bidSize: 5, ask: 100.5, askSize: 2 });
  l.apply(book([[90, 1]], [[91, 1]]), 7);
  assert.equal(l.bids.size, 1); assert.equal(l.asks.size, 1);
});

await t('VAMP: depth-weighted mid, a thin touch barely moves it, a wall does', () => {
  const l = new Lob('X');
  // $1,000 of depth per side: bid 100 x 10 = $1,000 exactly; ask 101 x 1 then 103 x 100.
  l.apply(book([[100, 10]], [[101, 1], [103, 100]]), 1);
  const v = l.vamp({ depthUsd: 1000 });
  // ask side: 101 USD at 101, then 899 USD at 103 -> vwap = 1000 / (1 + 899/103)
  const askV = 1000 / (1 + 899 / 103);
  assert.ok(Math.abs(v.fair - (100 + askV) / 2) < 1e-9);
  assert.ok(v.fair > (100 + 101) / 2, 'the fair price leans toward the thin side');
  assert.equal(v.filled, true);
  assert.equal(new Lob('Y').vamp(), null);
});

await t('VAMP can sit outside the best prices when one side is thin (Paradex, 2026-11-29: fair above the ask)', () => {
  const l = new Lob('X');
  // deep bids near the touch, a thin ask touch then a gap: buying $25k walks far up the book
  l.apply(book([[58384.6, 1]], [[58484.2, 0.01], [58650, 1]]), 1);
  const v = l.vamp({ depthUsd: 25_000 });
  assert.ok(v.fair > 58484.2, `fair ${v.fair} is above the best ask, and that is correct here`);
});

await t('/feed shows the book behind the fair price and the trade count', () => {
  const f = new Feed({ market: 'BTC-USD-PERP', depthUsd: 25_000 });
  f.onParadex('order_book', book([[58384.6, 1]], [[58484.2, 0.01], [58650, 1]]), 1);
  f.onParadex('trades', { id: 1, price: '58400', size: '0.01', side: 'BUY', created_at: 1 }, 1000);
  const st = { ...f.status(3000), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 };
  const text = describeFeed(st, {});
  assert.match(text, /API book: 1 bids \(\$58k\) best 58384\.6 · 2 asks \(\$59k\) best 58484\.2/);
  assert.match(text, /  average price for \$25k: selling 58384\.60 · buying 586\d\d\.\d\d/);
  assert.doesNotMatch(text, /Retail book/, 'no Retail line before the Retail book arrives');
  assert.match(text, /Paradex trades: 1, last 2 s ago/);
  assert.doesNotMatch(text, /Paradex's best/, 'no line until Paradex sends its own best prices');
  f.onParadex('order_book', { ...book([[58384.6, 1]], [[58484.2, 1]]), best_api: { bid: 58384.6, ask: 58484.2 }, best_interactive: { bid: 58491.7, ask: 58492.4 } }, 2);
  assert.doesNotMatch(describeFeed({ ...f.status(3000), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {}), /Paradex's best/,
    'the line is gone: both books are shown in full instead');
});

await t('Spreads: API and Retail books in bp, now and p50/p99/max over the last hour, saved in each snapshot row', () => {
  const f = new Feed({ market: 'BTC-USD-PERP', depthUsd: 25_000 });
  const H = 3_600_000, t0 = 10 * H;
  // 100 one-second samples: the API book 17 bp wide with one wider moment; the Retail book about 0.1 bp
  for (let i = 0; i < 100; i++) {
    const at = t0 + i * 1000, apiAsk = i === 50 ? 58700 : 58484.2;
    f.onParadex('order_book', book([[58384.6, 1]], [[apiAsk, 1]]), at);
    f.onParadex('order_book_retail', book([[58430.1, 3], [58384.6, 1]], [[58430.8, 3], [apiAsk, 1]]), at + 20);
    f.onParadex('order_book', book([[58384.6, 1]], [[apiAsk, 1]]), at + 50);   // same second: not sampled twice
  }
  const now = t0 + 99_500, st = f.status(now);
  assert.equal(f.spreads.t.length, 100);
  assert.equal(st.spreads.now.api.toFixed(1), '17.0');
  assert.equal(st.spreads.now.retail.toFixed(2), '0.12');
  assert.equal(st.spreads.hour.api.p50.toFixed(1), '17.0');
  assert.equal(st.spreads.hour.api.max.toFixed(1), '53.9');
  assert.equal(st.spreads.hour.retail.p50.toFixed(2), '0.12');
  assert.equal(st.spreads.hour.retailTighterPct, 100);
  assert.equal(st.bookRetail.bid.best, 58430.1);
  assert.equal(st.fair.fair, (58384.6 + 58484.2) / 2, 'the fair price uses the API book only');
  const text = describeFeed({ ...st, sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {});
  assert.match(text, /Retail book: 2 bids \(\$234k\) best 58430\.1 · 2 asks \(\$234k\) best 58430\.8/);
  assert.match(text, /Spread bp   now   p50   p99   max/);
  assert.match(text, /API 1 h    17\.0  17\.0  53\.9  53\.9/);
  assert.match(text, /Ret 1 h     0\.1   0\.1   0\.1   0\.1/);
  assert.doesNotMatch(text, /API 24 h/, 'less than an hour of data: the 24 h rows would repeat the 1 h ones');
  assert.match(text, /Data: last 2 min, 1 sample\/s/);
  assert.match(text, /Retail tighter than API 100% of the time/);
  assert.doesNotMatch(text, /Paradex's best/, 'Paradex leaves its own best prices blank on these feeds: no line');
  const row = f.snapshot(now);
  assert.deepEqual(SNAPSHOT_COLS.slice(9, 14), ['apiSpreadBps', 'retailSpreadBps', 'retailBid', 'retailAsk', 'retailVamp']);
  assert.equal(SNAPSHOT_COLS[14], 'perpUsd');   // PR #60 (PR #67 adds perpBuy, perpSell after it)
  assert.equal(row[14], null, 'no perp yet: empty');   // PR #60
  assert.deepEqual(row.slice(15, 17), [null, null], 'no perp yet: no flow either');   // PR #67
  assert.equal(SNAPSHOT_COLS[17], 'hlUsd'); assert.equal(row[17], null, 'no Hyperliquid yet: empty');   // PR #167
  assert.deepEqual(row.slice(9, 14), [17.04, 0.12, 58430.1, 58430.8, 58430.45], 'the Retail book is saved too, for offline analysis');
  assert.equal(row.length, SNAPSHOT_COLS.length);
  // a Retail book silent for over 5 s counts as missing
  assert.equal(f.spreadsNow(now + 6000).retail, null);
  // older than 24 h: dropped; samples 2 h old count in the 24 h table only
  f.spreads.add(t0 + 2 * H, 20, 1);
  assert.equal(f.status(t0 + 2 * H).spreads.hour.api.n, 1);
  assert.equal(f.status(t0 + 2 * H).spreads.day.api.n, 101);
  assert.match(describeFeed({ ...f.status(t0 + 2 * H), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {}), /API 24 h         17\.0/);
  f.spreads.add(t0 + 25 * H, 20, 1);
  assert.deepEqual(f.spreads.t, [t0 + 2 * H, t0 + 25 * H], 'the first 100 samples are now over 24 h old');
});

await t('Spreads: no table before any book; a missing Retail book is "-"; no "Data: last 1 min" without samples', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  assert.doesNotMatch(describeFeed({ ...f.status(2), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {}), /Spread bp/);
  f.onParadex('order_book', book([[100, 1]], [[101, 1]]), 2000);
  const text = describeFeed({ ...f.status(2500), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {});
  assert.match(text, /Ret 1 h       -     -     -     -/);
  assert.match(text, /Data: last 1 min/);
  const g = new Feed({ market: 'BTC-USD-PERP' });
  g.onParadex('order_book', book([], []), 1);
  assert.doesNotMatch(describeFeed({ ...g.status(2), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {}), /Data: last/);
});

await t('Paradex\'s own best prices, when its book message carries them, are used for Retail', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  f.onParadex('order_book', { ...book([[58384.6, 1]], [[58484.2, 1]]), best_api: { bid: 58384.6, ask: 58484.2 }, best_interactive: { bid: 58491.7, ask: 58492.4 } }, 2);
  assert.equal(f.spreadsNow(3000).retail.toFixed(2), '0.12');
  // all blank (the plain snapshot feed): nothing kept
  const g = new Feed({ market: 'BTC-USD-PERP' });
  g.onParadex('order_book', { ...book([[1, 1]], [[2, 1]]), best_api: { bid: null, ask: null }, best_interactive: { bid: null, ask: null } }, 2);
  assert.equal(g.bookBest, undefined);
});

await t('REST check: both books read over REST, shown next to the live ones; a refusal is shown, not fatal', async () => {
  const calls = [];
  const fetchFn = async (u) => {
    calls.push(u);
    if (u.endsWith('/interactive?depth=15')) return { ok: false, status: 401, text: async () => '{"error":"NOT_AUTHENTICATED"}' };
    if (u.includes('/trades?')) return { ok: true, status: 200, text: async () => JSON.stringify({ results: [{ created_at: Date.now() - 3000 }, { created_at: Date.now() - 60_000 }] }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ bids: [['58384.6', '0.5'], ['58300', '1']], asks: [['58484.2', '2']] }) };
  };
  const rest = await restBooks({ base: 'https://api.prod.paradex.trade/v1', market: 'BTC-USD-PERP', depthUsd: 25_000, fetchFn });
  assert.deepEqual(calls, ['https://api.prod.paradex.trade/v1/orderbook/BTC-USD-PERP?depth=15', 'https://api.prod.paradex.trade/v1/orderbook/BTC-USD-PERP/interactive?depth=15',
    'https://api.prod.paradex.trade/v1/trades?market=BTC-USD-PERP&page_size=100']);
  assert.equal(rest.trades.n, 2); assert.equal(Math.round(rest.trades.lastAgoMs / 1000), 3);
  assert.equal(rest.api.bid.best, 58384.6); assert.equal(rest.api.bid.levels, 2);
  assert.match(rest.retail.error, /HTTP 401/);
  const f = new Feed({ market: 'BTC-USD-PERP' });
  const text = describeFeed({ ...f.status(1), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 }, {}, rest);
  assert.match(text, /REST check/);
  assert.match(text, /API book: 2 bids \(\$87k\) best 58384\.6 · 1 asks \(\$117k\) best 58484\.2/);
  assert.match(text, /Retail book: HTTP 401/);
  assert.match(text, /Trades: 2 in the last 60 s, last 3 s ago/);
  const down = await restBooks({ base: 'x', market: 'M', depthUsd: 1, fetchFn: async () => { throw new Error('network down'); } });
  assert.deepEqual(down, { api: { error: 'network down' }, retail: { error: 'network down' }, trades: { error: 'network down' } });
});

await t('Trades arriving on both connections are counted once; the Retail mid is recorded for lead-lag', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  const tr = { id: 'abc', price: '58400', size: '0.01', side: 'BUY', created_at: 1 };
  f.onParadex('trades', tr, 10); f.onParadex('trades', { ...tr }, 12); f.onParadex('trades', { ...tr, id: 'def' }, 13);
  assert.equal(f.trades.recent.length, 2);
  assert.equal(f.trades.drain().length, 2);
  assert.equal(f.status(20).trades.count, 2, 'the count leaves out duplicates');
  f.onParadex('order_book_retail', book([[100, 1]], [[101, 1]]), 5);
  assert.deepEqual(f.series.paradexRetail.last(), [5, 100.5]);
});

await t('CSV export: rows of every saved minute under the newest columns; older minutes get blanks', () => {
  const old = { cols: ['t', 'bid', 'ask'], rows: [[1, 100, 101]] };
  const now = { cols: SNAPSHOT_COLS, rows: [SNAPSHOT_COLS.map((c, i) => (c === 'retailVamp' ? null : i))] };
  const lines = snapshotsCsv([old, now]).trim().split('\n');
  assert.equal(lines[0], SNAPSHOT_COLS.join(','));
  assert.equal(lines[1], ['1', '100', '101', ...Array(SNAPSHOT_COLS.length - 3).fill('')].join(','));
  assert.equal(lines[2].split(',').length, SNAPSHOT_COLS.length);
  assert.equal(lines[2].split(',')[SNAPSHOT_COLS.indexOf('retailVamp')], '', 'a null is an empty cell');
  // PR #69: rpi column; rows saved before it get a blank there
  assert.equal(tradesCsv([{ rows: [[5, 6, 100.5, 0.01, 1]] }, { rows: [[7, 8, 100.6, 0.02, -1, 1]] }]), 't,at,price,size,side,rpi\n5,6,100.5,0.01,1,\n7,8,100.6,0.02,-1,1\n');
  const f = new Feed({ market: 'BTC-USD-PERP' });
  const st = { ...f.status(1), sockets: [], depthUsd: 25_000, upMs: 0, snapshotMs: 100 };
  assert.doesNotMatch(describeFeed(st, { hour: { spanMs: 5 * 60_000 } }), /Last \d+ min \(100 ms/, 'under 11 min: same as the 10 min block, not shown');
  assert.match(describeFeed(st, { hour: { spanMs: 3_600_000 } }), /Last 60 min \(100 ms steps\):\nBinance spot vs Paradex Retail mid: not enough data yet/);
  assert.equal(h1Config({}).keepMs, 7 * 86_400_000); assert.equal(h1Config({ H1_KEEP_DAYS: '2' }).keepMs, 2 * 86_400_000);
});

await t('Latency budget: one way = age + Paradex clock offset; plus our work and a REST round trip', async () => {
  const st = { ageMs: { book: 57, bbo: 33 } };
  const lines = describeLatency(st, { n: 5, rttMedian: 28, rttMin: 25, clockOffset: -16 });
  const text = lines.join('\n');
  assert.match(text, /Paradex -> us, book \(one way\)\s+41  age 57, Paradex clock -16/);
  assert.match(text, /Paradex -> us, best bid\/ask\s+17/);
  assert.match(text, /us -> Paradex -> us \(REST\)\s+28  best 25, 5 tries/);
  assert.match(text, /= cancel answered after a move\s+69/);
  assert.match(text, /Placing a new order adds our signing, ~\d+ ms .*a cancel needs none/);
  assert.match(text, /Retail orders are delayed by\s+300/);
  assert.deepEqual(describeLatency(st, null), []);
  const err = describeLatency(st, { n: 7, rttMedian: 40, rttMin: 38, clockOffset: 12, clockOffsetErr: 19, clockOffsetRange: [5, 70] }).join('\n');
  assert.match(err, /Paradex clock \+12 ±19/);
  assert.match(err, /Paradex clock vs ours: 12 ms from the fastest try \(±19\); all tries 5 to 70/);
  assert.doesNotMatch(text, /pause-flag/, 'no Control line unless it was measured');
  const withCtrl = describeLatency(st, { n: 5, rttMedian: 28, rttMin: 25, clockOffset: -16 }, { n: 0, engineWhere: null, controlWhere: null }).join('\n');
  assert.match(withCtrl, /pause-flag check \(Control\)\s+\?  no answer/);
  assert.match(withCtrl, /Where: engine \?, pause flag \?/);
  assert.equal(placeLabel('colo=ICN loc=KR'), 'ICN (KR)'); assert.equal(placeLabel('oops'), null);
  assert.match(describeLatency(st, { n: 0, rttMedian: null, rttMin: null, clockOffset: null }).join('\n'), /no answer/);
  const { bench } = await import('./bench-feed.mjs');
  assert.ok(bench({ n: 2000 }).perMsgUs < 1000, 'our work per book message stays well under 1 ms');
});

await t('VAMP leaves our own resting orders out of the book', () => {
  const l = new Lob('X');
  l.apply(book([[100, 1], [99, 1]], [[101, 1]]), 1);
  const own = [{ side: 'BUY', price: 100, remaining: 1 }];   // the whole best bid is ours
  assert.equal(l.best(own).bid, 99);
  assert.ok(l.vamp({ depthUsd: 50, own }).bidVwap === 99);
  assert.ok(l.vamp({ depthUsd: 50 }).bidVwap === 100);
});

await t('OMS is read-only and tracks resting orders and fills', () => {
  const o = new ReadOnlyOms();
  for (const k of ['placeOrder', 'cancelOrder', 'cancelAll', 'modifyOrder']) assert.equal(o[k], undefined);
  o.onOrder({ id: 'a', market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', price: '100', size: '0.1', remaining_size: '0.1', status: 'OPEN' }, 1);
  o.onOrder({ id: 's', market: 'BTC-USD-PERP', side: 'SELL', type: 'STOP_MARKET', price: '0', size: '0.1', remaining_size: '0.1', status: 'UNTRIGGERED' }, 1);
  assert.equal(o.resting('BTC-USD-PERP').length, 1, 'stops are not in the book');
  o.onOrder({ id: 'a', market: 'BTC-USD-PERP', side: 'BUY', price: '100', size: '0.1', remaining_size: '0', status: 'CLOSED' }, 2);
  assert.equal(o.resting('BTC-USD-PERP').length, 0);
  o.onFill({ id: 'f1', order_id: 'a', market: 'BTC-USD-PERP', side: 'BUY', price: '100', size: '0.1', liquidity: 'MAKER', fee: '0.0005', created_at: 2 }, 3);
  assert.equal(o.fills[0].liquidity, 'MAKER');
});

await t('Trades: every trade kept and drained once per save, stale ones leave memory', () => {
  const tr = new Trades({ keepMs: 1000 });
  tr.onTrade({ id: 1, price: '100', size: '0.1', side: 'BUY', created_at: 10 }, 12);
  tr.onTrade({ id: 2, price: '0', size: '1', side: 'SELL' }, 13);             // bad: ignored
  tr.onTrade({ id: 3, price: '101', size: '0.2', side: 'SELL', created_at: 2000, trade_type: 'RPI' }, 2005);
  assert.deepEqual(tr.drain(), [[10, 12, 100, 0.1, 1, 0], [2000, 2005, 101, 0.2, -1, 1]], 'last column: 1 = RPI trade (PR #69)');
  assert.deepEqual(tr.drain(), []);
  assert.equal(tr.recent.length, 1);
});

await t('Slow lead-lag and follow-through: B copies half of each A move 1.5 s later', () => {
  const a = new Series(), b = new Series();
  let pa = 100, seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const moves = [];
  for (let t = 0; t < 600_000; t += 700 + Math.floor(rnd() * 600)) {   // a move every ~1 s for 10 min
    const r = (rnd() - 0.5) * 0.002; pa *= Math.exp(r); a.push(t, pa); moves.push([t + 1500, r / 2]);
  }
  let pb = 100; for (const [t, r] of moves) { pb *= Math.exp(r); b.push(t, pb); }
  assert.equal(priceAt(b, -1), null); assert.equal(priceAt(b, 1500), b.at(0)[1]);
  const fast = leadLag(a, b, { stepMs: 5, maxLagMs: 300 });
  assert.ok(fast.corr < 0.05, 'at 5 ms within 0.3 s, a 1.5 s delay is invisible');
  const slow = leadLag(a, b, { stepMs: 100, maxLagMs: 3000 });
  assert.equal(slow.lagMs, 1500); assert.ok(slow.corr > 0.9);
  assert.match(describeLag('Binance spot', 'Paradex Retail mid', slow), /Binance spot leads Paradex Retail mid by 1500 ms/);
  const f = followThrough(a, b, {});
  const share = Object.fromEntries(f.shares);
  assert.ok(Math.abs(share[0]) < 0.05, `nothing at once: ${share[0]}`);
  assert.ok(Math.abs(share[1000]) < 0.1, `little within 1 s: ${share[1000]}`);
  assert.ok(Math.abs(share[2000] - 0.5) < 0.05, `half within 2 s: ${share[2000]}`);
  assert.ok(Math.abs(share[5000] - 0.5) < 0.15, `about half within 5 s (later moves add noise): ${share[5000]}`);
  assert.match(describeFollow('Binance', 'Retail mid', f), /^Retail mid after a Binance move: -?\d+% at once, -?\d+% within 1 s, [45]\d% within 2 s, -?\d+% within 5 s \(\d+ moves in \d+ s\)$/);
  assert.match(describeFollow('Binance', 'fair', null), /not enough data/);
});

await t('Series: one point per change, a ring that keeps the newest', () => {
  const s = new Series(3);
  s.push(1, 10); s.push(2, 10); s.push(3, 11); s.push(4, 12); s.push(5, 13);
  assert.equal(s.length, 3);
  assert.deepEqual(s.at(0), [3, 11]); assert.deepEqual(s.last(), [5, 13]);
});

// Two series where B copies A's moves `lag` ms later, plus noise moves of its own.
function lagged(lagMs, { n = 400, every = 150, seed = 7 } = {}) {
  let x = seed; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const a = new Series(), b = new Series();
  let pa = 100_000, pb = 100_010;
  a.push(0, pa); b.push(0, pb);
  for (let i = 1; i <= n; i++) {
    const t0 = i * every + Math.floor(rnd() * 40);
    const r = (rnd() - 0.5) * 2e-4;
    pa *= 1 + r; a.push(t0, pa);
    pb *= 1 + r; b.push(t0 + lagMs, pb);
    if (rnd() < 0.3) { pb *= 1 + (rnd() - 0.5) * 5e-5; b.push(t0 + lagMs + 60, pb); }
  }
  return { a, b };
}

await t('Lead-lag finds a 25 ms lead (and its sign), to the 5 ms step', () => {
  const { a, b } = lagged(25);
  const r = leadLag(a, b, { stepMs: 5, maxLagMs: 300 });
  assert.ok(Math.abs(r.lagMs - 25) <= 5, `got ${r.lagMs}`);
  assert.ok(r.corr > 0.5 && r.corr > r.corrAtZero);
  const back = leadLag(b, a, { stepMs: 5, maxLagMs: 300 });
  assert.ok(Math.abs(back.lagMs + 25) <= 5);
  assert.match(describeLag('Binance spot', 'Paradex best', r), /Binance spot leads Paradex best by (20|25|30) ms/);
  assert.match(describeLag('A', 'B', null), /not enough data/);
});

await t('Lead-lag with 100 ms buckets would hide a 25 ms lead (why we keep ms)', () => {
  const { a, b } = lagged(25);
  const r = leadLag(a, b, { stepMs: 100, maxLagMs: 300 });
  assert.equal(r.lagMs, 0, 'at 100 ms steps the lead collapses to 0');
});

await t('Paradex socket: subscribes to public channels only, no login, nothing else sent', async () => {
  const f = fakeFetch(); const got = [];
  const s = paradexSocket({ market: 'BTC-USD-PERP', fetchFn: f, onData: (fam, d, at, ch) => got.push([fam, ch, at]), now: () => 42 });
  await s.start();
  const ws = f.find('paradex');
  assert.equal(ws.url, 'https://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1', 'the binary-format address first');
  assert.deepEqual(ws.sent.map((m) => m.method), ['subscribe', 'subscribe', 'subscribe', 'subscribe']);
  assert.deepEqual(ws.sent.map((m) => m.params.channel), channels('BTC-USD-PERP'));
  ws.emit({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'bbo.BTC-USD-PERP', data: { bid: '1', ask: '2' } } });
  assert.deepEqual(got, [['bbo', 'bbo.BTC-USD-PERP', 42]]);
  ws.emit({ jsonrpc: '2.0', id: 2, error: { code: -32600, message: 'bad channel' } });
  assert.match(s.stats.errors[0], /order_book.*bad channel/);
  assert.equal(family('order_book.BTC-USD-PERP.snapshot@15@50ms'), 'order_book');
});

await t('Paradex socket with a login: auth first, then our orders and fills too', async () => {
  const f = fakeFetch();
  const s = paradexSocket({ market: 'BTC-USD-PERP', fetchFn: f, getJwt: async () => 'JWT', onData: () => {} });
  await s.start();
  const ws = f.find('paradex');
  assert.deepEqual(ws.sent[0], { jsonrpc: '2.0', method: 'auth', params: { bearer: 'JWT' }, id: 1 });
  assert.ok(ws.sent.some((m) => m.params.channel === 'orders.BTC-USD-PERP'));
  assert.ok(ws.sent.some((m) => m.params.channel === 'fills.BTC-USD-PERP'));
  assert.ok(ws.sent.every((m) => ['auth', 'subscribe'].includes(m.method)), 'only auth and subscribe are ever sent');
});

await t('Paradex 400 at the handshake: the reply is kept, the next address is tried, a User-Agent is sent', async () => {
  const f = fakeFetch({ refuse: { 'ws.api.prod.paradex.trade/v1': 400 } });   // the docs' address, with or without SBE
  const retries = [];
  const s = paradexSocket({ market: 'BTC-USD-PERP', fetchFn: f, onData: () => {}, setTimer: (fn) => retries.push(fn) });
  await s.start();
  assert.equal(s.state, 'retrying');
  assert.equal(s.stats.tried['https://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1'], 'HTTP 400: refused');
  assert.equal(f.inits[0].headers['User-Agent'], 'dts-bot (Cloudflare Workers)');
  assert.equal(f.inits[0].headers.Upgrade, 'websocket');
  retries.shift()(); await flushAsync();
  assert.equal(s.stats.tried['https://ws.api.prod.paradex.trade/v1'], 'HTTP 400: refused');
  retries.shift()(); await flushAsync();
  assert.equal(s.state, 'open', 'the third address (ws-public) answered');
  assert.equal(s.stats.url, 'https://ws-public.api.prod.paradex.trade/v1');
  const text = describeFeed({ sockets: [{ name: 'paradex', state: s.state, ...s.stats }], bbo: null, fair: null, gapBps: {}, ageMs: {}, fills: [], depthUsd: 25000, upMs: 0, snapshotMs: 100 }, {});
  assert.match(text, /· ws\.api\.prod\.paradex\.trade\/v1 → HTTP 400: refused/);
  assert.match(text, /· ws-public\.api\.prod\.paradex\.trade\/v1 → connected/);
});

await t('A 5xx (server trouble) keeps the same address; only a refusal (4xx) moves on', async () => {
  const g = async () => new Response('busy', { status: 503 });
  const s = new Socket({ name: 'x', url: ['https://a/ws', 'https://b/ws'], fetchFn: g, setTimer: () => {} });
  await s.start();
  assert.equal(s.url, 'https://a/ws');
  assert.equal(s.stats.lastError, 'HTTP 503: busy');
});

await t('Socket: a refusal or a drop is retried with a growing pause', async () => {
  const timers = [];
  const f = fakeFetch({ refuse: { nope: 403 } });
  const s = new Socket({ name: 'x', url: 'https://nope/ws', fetchFn: f, setTimer: (fn, ms) => timers.push(ms) });
  await s.start();
  assert.equal(s.state, 'retrying'); assert.equal(s.stats.lastError, 'HTTP 403: refused');
  const ok = new Socket({ name: 'y', url: 'https://fine/ws', fetchFn: f, setTimer: (fn, ms) => { timers.push(ms); fn(); } });
  await ok.start();
  assert.equal(ok.state, 'open');
  f.find('fine').drop();                 // the connection drops: reconnect at once in this test
  await flushAsync();
  assert.equal(ok.state, 'open'); assert.equal(ok.stats.connects, 2);
  assert.deepEqual(timers, [1000, 1000]);
  ok.stop(); assert.equal(ok.state, 'stopped');
});

await t('Binance: two public spot streams, bid/ask and trades parsed; USDT taken as USD (PR #64: no USDC/USDT stream)', async () => {
  const f = fakeFetch(); const feed = new Feed({ market: 'BTC-USD-PERP' });
  const socks = binanceSockets({ fetchFn: f, onEvent: (e) => feed.onBinance(e), now: () => 1000 });
  for (const s of socks) await s.start();
  assert.deepEqual(f.sockets.map((s) => s.url), [
    'https://data-stream.binance.vision/ws/btcusdt@bookTicker', 'https://data-stream.binance.vision/ws/btcusdt@aggTrade']);
  f.sockets[0].emit({ u: 1, s: 'BTCUSDT', b: '100000', B: '1', a: '100002', A: '1' });
  assert.equal(feed.binanceUsd(), 100001);
  feed.onBinance({ kind: 'bbo', symbol: 'USDCUSDT', bid: 1.0001, ask: 1.0001, at: 1000 });   // even if one arrived: ignored
  assert.equal(feed.binanceUsd(), 100001, '1 USD = 1 USDT = 1 USDC');
  f.sockets[1].emit({ e: 'aggTrade', E: 975, s: 'BTCUSDT', p: '100001', q: '0.01', T: 974, m: true });
  assert.equal(feed.status(1000).ageMs.binanceTrades, 25);
});

await t('Binance perp through the relay (PR #52): private link, bid/ask and age, USD, /feed lines', async () => {
  const relay = fakeFetch(); const spot = fakeFetch(); let clock = 1000;
  const feed = new Feed({ market: 'BTC-USD-PERP' });
  const sock = binancePerpSocket({ relayFetch: relay, slot: 'relay-2', onEvent: (e) => feed.onBinance(e), now: () => clock });
  await sock.start();
  assert.equal(relay.sockets[0].url, 'https://dts-probe/perp?slot=relay-2&symbol=btcusdt&pack=1');
  assert.equal(sock.name, 'binance perp (relay relay-2)');
  relay.sockets[0].emit({ e: 'bookTicker', u: 1, s: 'BTCUSDT', b: '100010', B: '2', a: '100012', A: '3', T: 985, E: 988 });
  assert.equal(feed.binancePerpUsd(), 100011);
  assert.equal(feed.status(1000).ageMs.binancePerp, 12);
  relay.sockets[0].emit({ e: 'aggTrade', s: 'BTCUSDT', p: '100011', q: '0.1', T: 990, E: 991, m: false });   // read, not a bbo
  assert.equal(feed.series.binancePerp.length, 1);
  // PR #136: a packed list [best bid/ask, trade] is read in order, as two messages would be.
  const seenKinds = [], feedP = new Feed({ market: 'BTC-USD-PERP' });
  const packedFetch = fakeFetch(); const sockQ = binancePerpSocket({ relayFetch: packedFetch, slot: 'relay-2', onEvent: (e) => { seenKinds.push(e.kind); feedP.onBinance(e); }, now: () => clock });
  await sockQ.start();
  packedFetch.sockets[0].emit([{ e: 'bookTicker', u: 2, s: 'BTCUSDT', b: '100020', B: '2', a: '100022', A: '3', T: 995, E: 996 }, { e: 'aggTrade', s: 'BTCUSDT', p: '100021', q: '0.1', T: 996, E: 997, m: true }]);
  assert.deepEqual(seenKinds, ['perpBbo', 'perpTrade']);
  assert.equal(feedP.binancePerpUsd(), 100021);
  packedFetch.sockets[0].emit([null, 7, 'x']);   // junk inside a list: ignored
  assert.equal(seenKinds.length, 2);
  for (const s of binanceSockets({ fetchFn: spot, onEvent: (e) => feed.onBinance(e), now: () => clock })) await s.start();
  spot.sockets[0].emit({ u: 1, s: 'BTCUSDT', b: '100000', B: '1', a: '100002', A: '1' });
  const st = feed.status(1000);
  assert.ok(Math.abs(st.gapBps.perpVsSpot - (10 / 100001) * 10_000) < 1e-9);
  // Observer: the perp socket only with both the link and a slot; "off" turns it off.
  const cfg = h1Config({ H1_FEED: 'on', MARKET: 'BTC-USD-PERP', PERP_RELAY_SLOT: 'relay-2' });
  assert.equal(cfg.perpSlot, 'relay-2');
  assert.equal(h1Config({ PERP_RELAY_SLOT: 'off' }).perpSlot, null);
  assert.equal(h1Config({}).perpSlot, null);
  const deps = { fetchFn: fakeFetch(), now: () => clock, every: () => 1, stopEvery: () => {}, setTimer: () => {} };
  const withRelay = new Observer(cfg, { ...deps, relayFetch: fakeFetch() });
  assert.ok(withRelay.sockets.some((s) => s.name === 'binance perp (relay relay-2)'));
  assert.ok(!new Observer(cfg, deps).sockets.some((s) => /perp/.test(s.name)), 'no link, no perp socket');
  const text = describeFeed(withRelay.status(), withRelay.leadLag());
  assert.doesNotMatch(text, /Binance perp vs/, 'no perp lines before any perp price');
  withRelay.feed.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 1, ask: 3, exchTs: 990, at: 1000 });
  const text2 = describeFeed(withRelay.status(), withRelay.leadLag());
  assert.match(text2, /Binance perp 2\.0 USD/);
  assert.match(text2, /Binance perp best 10 ms, trades \? \(via relay\)/);
  assert.match(text2, /Binance perp vs Binance spot: not enough data yet/);
  // PR #58: slot "auto"; the relay's hello names the slot and city, and /feed shows it.
  assert.equal(h1Config({ PERP_RELAY_SLOT: 'auto' }).perpSlot, 'auto');
  const relay2 = fakeFetch();
  const sock2 = binancePerpSocket({ relayFetch: relay2, slot: 'auto', onEvent: (e) => withRelay.feed.onBinance(e), now: () => clock });
  await sock2.start();
  assert.equal(relay2.sockets[0].url, 'https://dts-probe/perp?slot=auto&symbol=btcusdt&pack=1');
  relay2.sockets[0].emit({ e: 'relayHello', slot: 'relay-0', where: 'colo=NRT loc=JP' });
  assert.deepEqual(withRelay.feed.perpRelay, { slot: 'relay-0', where: 'colo=NRT loc=JP', at: 1000 });
  // PR #161: the relay's health note becomes its own event (for relay-watch.js), never a price.
  const hs = []; const relayH = fakeFetch();
  const sockH = binancePerpSocket({ relayFetch: relayH, slot: 'small-0', onEvent: (e) => hs.push(e), now: () => clock });
  await sockH.start();
  relayH.sockets[0].emit({ e: 'relayHealth', slot: 'small-0', vcpu: 1, cpuPct: 21, loopLagMs: 3, ratePerS: 1087, ageMs: -57 });
  assert.deepEqual(hs.at(-1), { kind: 'perpRelayHealth', symbol: '', slot: 'small-0', vcpu: 1, cpuPct: 21, loopLagMs: 3, ratePerS: 1087, ageMs: -57, where: null, binanceRttMs: null, at: 1000 });
  // PR #176: with the relay's city and its round trip to Binance
  relayH.sockets[0].emit({ e: 'relayHealth', slot: 'small-0', vcpu: 1, cpuPct: 21, loopLagMs: 3, ratePerS: 1087, ageMs: -57, where: 'colo=NRT loc=JP', binanceRttMs: 5 });
  assert.equal(hs.at(-1).where, 'colo=NRT loc=JP'); assert.equal(hs.at(-1).binanceRttMs, 5);
  sockH.stop?.();
  // PR #136: the next connection tells dts-probe which slot to ask first.
  const relay3 = fakeFetch();
  const sock3 = binancePerpSocket({ relayFetch: relay3, slot: 'auto', onEvent: () => {}, now: () => clock, setTimer: (fn) => setTimeout(fn, 5) });
  await sock3.start();
  relay3.sockets[0].emit({ e: 'relayHello', slot: 'relay-0', where: 'colo=NRT' });
  relay3.sockets[0].drop();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(relay3.inits.at(-1).url, 'https://dts-probe/perp?slot=auto&symbol=btcusdt&pack=1&last=relay-0');
  sock3.stop?.();
  assert.equal(withRelay.feed.binancePerpUsd(), 2, 'a hello is not a price');
  assert.match(describeFeed(withRelay.status(), withRelay.leadLag()), /Binance perp best 10 ms, trades \? \(via relay relay-0, colo=NRT loc=JP\)/);
});

await t('Observer: a snapshot row every 100 ms, saved once a minute with the trades', async () => {
  let clock = 59_000; const saved = []; const f = fakeFetch();
  const cfg = h1Config({ H1_FEED: 'on', MARKET: 'BTC-USD-PERP' });
  assert.equal(cfg.snapshotMs, 100);
  const obs = new Observer(cfg, { fetchFn: f, now: () => clock, save: (e) => saved.push(e), every: () => 1, stopEvery: () => {}, setTimer: () => {} }).start();
  await flushAsync();
  const px = f.findFirst('paradex');
  const retail = f.find('paradex');
  assert.notEqual(px, retail, 'the Retail book has its own connection');
  assert.deepEqual(retail.sent.map((m) => m.params.channel), ['order_book.BTC-USD-PERP.interactive@15@100ms', 'trades.BTC-USD-PERP', 'markets_summary.BTC-USD-PERP']);
  px.emit({ method: 'subscription', params: { channel: 'order_book.BTC-USD-PERP.snapshot@15@50ms', data: book([[100, 1000]], [[101, 1000]]) } });
  retail.emit({ method: 'subscription', params: { channel: 'order_book.BTC-USD-PERP.interactive@15@100ms', data: book([[100.4, 5]], [[100.6, 5]]) } });
  px.emit({ method: 'subscription', params: { channel: 'bbo.BTC-USD-PERP', data: { bid: '100', ask: '101', bid_size: '1', ask_size: '1', last_updated_at: 58_990 } } });
  px.emit({ method: 'subscription', params: { channel: 'trades.BTC-USD-PERP', data: { id: 't', price: '100.5', size: '0.01', side: 'BUY', created_at: 58_995 } } });
  for (; clock < 60_250; clock += 100) obs.tick(clock);   // what the 100 ms timer does
  await flushAsync();
  assert.equal(saved.length, 1);
  const k = Object.keys(saved[0]);
  assert.ok(k.some((x) => x.startsWith(H1_SNAP_PREFIX)));
  const snap = saved[0][k.find((x) => x.startsWith(H1_SNAP_PREFIX))];
  assert.equal(snap.everyMs, 100);
  assert.equal(snap.rows[0][5], 100.5, 'fair price column');
  assert.equal(snap.rows.length, 10, '10 rows in the last second of the minute');
  assert.equal(snap.rows[1][0] - snap.rows[0][0], 100);
  assert.equal(obs.rows.length, 3, 'the new minute has started');
  const text = describeFeed(obs.status(), obs.leadLag());
  assert.match(text, /Who leads \(last 10 min, 100 ms steps, up to 3 s\)/);
  assert.match(text, /Retail mid after Binance: not enough data yet/);
  assert.match(text, /read-only/); assert.match(text, /Fair \(VAMP, \$25k a side\) 100\.50/);
  assert.match(text, /Retail book: 1 bids .* best 100\.4/);
  assert.equal(obs.feed.lob.best().bid, 100, 'the Retail book does not touch the API one');
  assert.equal(h1Config({ H1_FEED: 'on', PARADEX_RETAIL_BOOK_FEED: 'off' }).retailBook, null);
  obs.stop(); assert.ok(!obs.running());
});

await t('H1 is off unless H1_FEED = "on"', () => {
  assert.equal(h1Config({}).on, false);
  assert.equal(h1Config({ H1_FEED: 'on', SNAPSHOT_MS: '250' }).snapshotMs, 250);
  assert.match(describeFeed(null), /off/);
});

await t('trade vs best price race (PR #72): trade first, book first, ties, not caught up', () => {
  const r = new TradeBookRace();
  r.onBook(1000, 100, 101);
  r.onTrade(1005, 'SELL', 99);          // bid still 100 > 99: trade first
  r.onBook(1012, 99.5, 101);            // not yet (99.5 > 99)
  r.onBook(1020, 98.5, 101);            // caught up: 15 ms
  r.onBook(1030, 98.5, 100.5);          // ask moves first...
  r.onTrade(1034, 'BUY', 101);          // ...ask 100.5 < 101? that's trade first (book shows a lower ask) -> pending
  r.onBook(1040, 98.5, 101.5);          // caught up: 6 ms
  r.onBook(1050, 97, 101.5);            // bid moved past 98 at 1050
  r.onTrade(1058, 'SELL', 98);          // book first by 8 ms
  r.onTrade(1060, 'SELL', 97);          // at the best: tie
  r.onTrade(1061, 'BUY', 200);          // trade first, never caught up
  r.onBook(4000, 97, 101.5);            // > 2 s later: counted as not caught up
  const st = r.stats(4000);
  assert.equal(st.n, 3); assert.equal(Math.round(st.tradeFirstPct), 67);
  assert.equal(st.tradeFirst.n, 2); assert.equal(st.tradeFirst.p50, 15);
  assert.equal(st.bookFirst.n, 1); assert.equal(st.bookFirst.p50, 8);
  assert.equal(st.ties, 1); assert.equal(st.notCaughtUp, 1);
  assert.match(describeRace('Perp', st), /Perp: trade first 67%\. Trade first 2 .*book first 1 \(median 8 ms/);
  assert.match(describeRace('Spot', new TradeBookRace().stats(0)), /no timed trades yet/);
  assert.equal(r.stats(4000 + 3_600_001).n, 0, 'only the last hour counts');
});

await t('trade vs best price race is fed by the Binance streams and shown in /feed', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 100, ask: 101, exchTs: 990, at: 1000 });
  f.onBinance({ kind: 'perpTrade', symbol: 'BTCUSDT', price: 99, size: 1, side: 'SELL', exchTs: 1001, at: 1004 });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 98, ask: 101, exchTs: 1003, at: 1010 });
  f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: 100, ask: 101, exchTs: null, at: 1000 });
  f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: 99, ask: 101, exchTs: null, at: 1003 });
  f.onBinance({ kind: 'trade', symbol: 'BTCUSDT', price: 100, size: 1, side: 'SELL', exchTs: 1001, at: 1009 });
  const st = f.status(1010);
  assert.equal(st.race.perp.tradeFirst.p50, 6); assert.equal(st.race.spot.bookFirst.p50, 6);
  assert.equal(st.ageMs.binancePerpTrades, 3);
  const text = describeFeed({ ...st, sockets: [], fills: [], depthUsd: 25000, upMs: 0, snapshotMs: 100 }, {});
  assert.match(text, /Trade vs best price on Binance/); assert.match(text, /Perp \(via relay\): trade first 100%/);
  assert.match(text, /Spot: trade first 0%/);
});

await t('PR #209: the race trims old samples at most once every 10 s on the feed path, and stats stay exact', () => {
  const r = new TradeBookRace();
  let shifted = 0;
  const realSplice = Array.prototype.splice;
  r.samples.splice = function (...a) { shifted++; return realSplice.apply(this, a); };
  let t0 = 0;
  for (; t0 < 3_700_000; t0 += 100) r.add(t0, 5);      // a steady 10 samples a second for over an hour
  shifted = 0;
  for (let i = 0; i < 1000; i++, t0 += 100) r.add(t0, 5);   // 100 s more: the oldest keep falling out of the hour
  assert.ok(shifted <= 11, `at most one trim per 10 s (was one per sample, ~1000), got ${shifted}`);
  const st = r.stats(t0);
  assert.equal(st.n, 36_000, 'stats() trims exactly: only the last hour counts');
});

await t('PR #217: book levels are sorted once per change and shared; our orders give a filtered copy; a change re-sorts', async () => {
  const lob = new Lob('BTC-USD-PERP');
  lob.apply({ update_type: 's', inserts: [{ side: 'BUY', price: '100', size: '1' }, { side: 'BUY', price: '101', size: '2' }, { side: 'SELL', price: '103', size: '1' }, { side: 'SELL', price: '102', size: '3' }] }, 1);
  const b1 = lob.levels('BUY');
  assert.deepEqual(b1, [[101, 2], [100, 1]]);
  assert.equal(lob.levels('BUY'), b1, 'same array until the book changes');
  assert.throws(() => lob.levels('BUY').push([1, 1]), TypeError, 'the shared array is frozen (Gemini review)');
  assert.deepEqual(lob.levels('SELL'), [[102, 3], [103, 1]]);
  assert.deepEqual(lob.levels('buy'), b1, 'side name in any case');
  const mine = lob.levels('BUY', [{ side: 'BUY', price: 101, remaining: 2 }, { side: 'SELL', price: 102, remaining: 1 }]);
  assert.deepEqual(mine, [[100, 1]], 'our own size taken out');
  assert.deepEqual(lob.levels('BUY'), [[101, 2], [100, 1]], 'the shared array is untouched');
  assert.deepEqual(lob.best(), { bid: 101, bidSize: 2, ask: 102, askSize: 3 });
  lob.apply({ update_type: 'd', deletes: [{ side: 'BUY', price: '101' }], inserts: [{ side: 'BUY', price: '99', size: '5' }], updates: [] }, 2);
  assert.notEqual(lob.levels('BUY'), b1);
  assert.deepEqual(lob.levels('BUY'), [[100, 1], [99, 5]]);
  assert.equal(lob.vamp({ depthUsd: 50 }).filled, true);
});

if (fails) { console.log(`\n${fails} h1 test(s) FAILED`); process.exit(1); }
console.log('\nall h1 tests passed');
