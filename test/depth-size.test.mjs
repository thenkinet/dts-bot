// depth-size.test.mjs: the 1-hour depth size test (depth-size.js), on hand-made books.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { Lob } from '../src/lob.js';
import { Feed } from '../src/feed.js';
import { DepthSizer, changedLevels, describeDepthSize, yearCost } from '../src/depth-size.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const gzip = async (bytes) => gzipSync(bytes).length;

// A snapshot message of the top levels: bids/asks as [[price, size]].
const snap = (bids, asks, seq) => ({ update_type: 's', seq_no: seq, last_updated_at: 1_800_000_000_000 + seq,
  inserts: [...bids.map(([price, size]) => ({ side: 'BUY', price, size })), ...asks.map(([price, size]) => ({ side: 'SELL', price, size }))], deletes: [] });
const ladder = (from, step, n, size = 0.1) => Array.from({ length: n }, (_, i) => [from + i * step, size]);

await t('changedLevels: new size, new level and removed level all count', () => {
  const prev = new Map([['B100', 1], ['B99', 2], ['S101', 1]]);
  const next = new Map([['B100', 1], ['B99', 3], ['S102', 1]]);
  assert.deepEqual(changedLevels(prev, next).sort(), [['B99', 3], ['S101', 0], ['S102', 1]].sort());
});

await t('an unchanged book is not a change; a change in level 10 counts for top 15 but not top 5', async () => {
  const lob = new Lob('BTC-USD-PERP'), z = new DepthSizer();
  const bids = ladder(100_000, -1, 15), asks = ladder(100_001, 1, 15);
  let at = 1_800_000_000_000;
  lob.apply(snap(bids, asks, 1), at); z.onBook('api', lob, at);
  at += 50; lob.apply(snap(bids, asks, 2), at); z.onBook('api', lob, at);           // same book
  const b2 = bids.map(([p, s], i) => [p, i === 9 ? 0.5 : s]);
  at += 50; lob.apply(snap(b2, asks, 3), at); z.onBook('api', lob, at);             // level 10 changed
  const m = await z.measure({ gzip });
  assert.equal(m.books.api.msgs, 3);
  assert.equal(m.books.api.tops[15].changes, 2);   // the first message (empty -> 30 levels) + level 10
  assert.equal(m.books.api.tops[15].levels, 31);
  assert.equal(m.books.api.tops[5].changes, 1);    // only the first message touches the top 5
  assert.equal(m.books.api.full.changes, 2);
  assert.ok(m.books.api.tops[15].bytes > 0 && m.books.api.full.bytes > m.books.api.tops[15].bytes / 31);
});

await t('projection: an hour scaled to a day, gzip ratio applied; the year cost counts the 10 GB free', async () => {
  const lob = new Lob('BTC-USD-PERP'), z = new DepthSizer();
  let at = 1_800_000_000_000;
  for (let i = 0; i <= 72_000; i++) {                // one hour of 50 ms messages, the best bid size moving each time
    lob.apply(snap([[100_000, 0.1 + (i % 7) / 100], ...ladder(99_999, -1, 14)], ladder(100_001, 1, 15), i), at);
    z.onBook('api', lob, at); at += 50;
  }
  const m = await z.measure({ gzip });
  assert.ok(Math.abs(m.minutes - 60) < 0.01);
  const top = m.books.api.tops[15];
  assert.ok(top.gzRatio > 0 && top.gzRatio < 1);
  const expect = (top.bytes * 24 * top.gzRatio) / 1e9;
  assert.ok(Math.abs(top.gbPerDayGz - expect) / expect < 0.01);
  assert.deepEqual(yearCost(0.01), { gb: 3.65, usdPerMonth: 0 });
  assert.ok(Math.abs(yearCost(0.1).usdPerMonth - (36.5 - 10) * 0.015) < 1e-9);
  const text = describeDepthSize(m);
  assert.match(text, /READY/);
  assert.match(text, /Top 15 levels, changes only/);
  assert.match(text, /Retail book: 0 messages/);
});

await t('not ready before ~an hour; stops counting after 3 h', async () => {
  const lob = new Lob('BTC-USD-PERP'), z = new DepthSizer();
  let at = 1_800_000_000_000;
  lob.apply(snap([[100, 1]], [[101, 1]], 1), at); z.onBook('api', lob, at);
  at += 10 * 60_000; lob.apply(snap([[100, 2]], [[101, 1]], 2), at); z.onBook('api', lob, at);
  assert.match(describeDepthSize(await z.measure({ gzip })), /NOT READY YET/);
  at += 3 * 3_600_000; z.onBook('api', lob, at);
  assert.equal(z.done, true);
  assert.equal(z.books.api.msgs, 2);
  assert.match(describeDepthSize(await z.measure({ gzip })), /finished/);
});

await t('default gzip (CompressionStream) works; empty sizer says it is starting', async () => {
  const lob = new Lob('BTC-USD-PERP'), z = new DepthSizer();
  lob.apply(snap(ladder(100, -1, 15), ladder(101, 1, 15), 1), 1000); z.onBook('retail', lob, 1000);
  lob.apply(snap(ladder(100, -1, 15, 0.2), ladder(101, 1, 15), 2), 61_000); z.onBook('retail', lob, 61_000);
  const m = await z.measure();
  assert.ok(m.books.retail.tops[15].gzRatio > 0);
  assert.match(describeDepthSize(null), /starting/);
});

await t('the Feed hands both books to the sizer after applying them, and a broken sizer never breaks the feed', () => {
  const f = new Feed({ market: 'BTC-USD-PERP', binanceSymbol: 'BTCUSDT' });
  const z = new DepthSizer(); f.depthSize = z;
  f.onParadex('order_book', snap(ladder(100_000, -1, 15), ladder(100_001, 1, 15), 1), 1_800_000_000_000);
  f.onParadex('order_book_retail', snap(ladder(100_000, -1, 15), ladder(100_000.5, 1, 15), 1), 1_800_000_000_010);
  assert.equal(z.books.api.msgs, 1);
  assert.equal(z.books.retail.msgs, 1);
  assert.equal(z.books.api.top[15].levels, 30);
  f.depthSize = { onBook() { throw new Error('boom'); } };
  f.onParadex('order_book', snap(ladder(100_000, -1, 15), ladder(100_001, 1, 15), 2), 1_800_000_000_050);
  assert.ok(f.lob.best().bid === 100_000);
});

console.log(fails ? `\n${fails} FAILED` : '\nall depth-size tests passed');
if (fails) process.exit(1);
