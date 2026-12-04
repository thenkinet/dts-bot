// PR #124: Paradex top 15 levels at each change (depth-rec.js) and its archive source.
import assert from 'node:assert/strict';
import { DepthRecorder, DEPTH_COLS, DEPTH_ROWS_PER_KEY, H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX } from '../src/depth-rec.js';
import { Lob } from '../src/lob.js';
import { Feed } from '../src/feed.js';
import { h1Key, h1Config, Observer } from '../src/recorder.js';
import { paradexBookSource, PARADEX_BOOK_PREFIXES } from '../src/archive/source-paradex-book.js';
import { SOURCES } from '../src/archive/sources.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const snap = (bids, asks, seq, ts) => ({ update_type: 's', seq_no: seq, last_updated_at: ts,
  inserts: [...bids.map(([p, s]) => ({ side: 'BUY', price: String(p), size: String(s) })), ...asks.map(([p, s]) => ({ side: 'SELL', price: String(p), size: String(s) }))] });

await t('one row per change of the top 15 (whole book), none when nothing changed; blanks for missing levels', () => {
  const d = new DepthRecorder(), lob = new Lob('BTC-USD-PERP');
  lob.apply(snap([[100, 1], [99, 2]], [[101, 3]], 1, 1000), 1005);
  assert.equal(d.onBook('api', lob, 1005), true);
  lob.apply(snap([[100, 1], [99, 2]], [[101, 3]], 2, 1050), 1055);
  assert.equal(d.onBook('api', lob, 1055), false, 'same top 15: not saved');
  lob.apply({ seq_no: 3, last_updated_at: 1100, updates: [{ side: 'SELL', price: '101', size: '2.5' }] }, 1104);
  assert.equal(d.onBook('api', lob, 1104), true);
  const e = d.entries(60_000, h1Key);
  const rows = e[h1Key(H1_DEPTH_PREFIX, 60_000)].rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].length, DEPTH_COLS.length);
  assert.deepEqual(rows[1].slice(0, 7), [1100, 1104, 3, 100, 1, 99, 2]);
  assert.equal(rows[1][DEPTH_COLS.indexOf('bid_px_3')], null);
  assert.deepEqual([rows[1][DEPTH_COLS.indexOf('ask_px_1')], rows[1][DEPTH_COLS.indexOf('ask_sz_1')]], [101, 2.5]);
  assert.equal(e[h1Key(H1_DEPTH_RETAIL_PREFIX, 60_000)], undefined, 'no retail rows: no key');
});

await t('a busy minute is split over keys that all sort inside the minute', () => {
  const d = new DepthRecorder(), lob = new Lob('X');
  for (let i = 0; i < DEPTH_ROWS_PER_KEY * 2 + 5; i++) { lob.apply(snap([[100, 1 + i]], [[101, 1]], i, i), i); d.onBook('retail', lob, i); }
  const keys = Object.keys(d.entries(120_000, h1Key)).sort();
  assert.equal(keys.length, 3);
  assert.ok(keys.every((k) => k >= h1Key(H1_DEPTH_RETAIL_PREFIX, 120_000) && k < h1Key(H1_DEPTH_RETAIL_PREFIX, 180_000)));
});

await t('the feed records both books when H1_DEPTH = "on"; off by default', () => {
  assert.equal(new Observer(h1Config({}), { save: async () => {}, fetchFn: async () => ({}) }).feed.depthRec, undefined);
  const o = new Observer(h1Config({ H1_DEPTH: 'on' }), { save: async () => {}, fetchFn: async () => ({}) });
  assert.ok(o.feed.depthRec);
  o.feed.onParadex('order_book', snap([[100, 1]], [[101, 1]], 1, 5), 9);
  o.feed.onParadex('order_book_retail', snap([[100.5, 1]], [[100.6, 1]], 1, 5), 9);
  const e = o.feed.depthRec.entries(0, h1Key);
  assert.equal(e[h1Key(H1_DEPTH_PREFIX, 0)].rows.length, 1);
  assert.equal(e[h1Key(H1_DEPTH_RETAIL_PREFIX, 0)].rows[0][3], 100.5);
});

await t('archive: hourly, venue paradex, book-top15 and book-retail-top15 with the depth columns', async () => {
  assert.ok(SOURCES.includes(paradexBookSource));
  assert.equal(paradexBookSource.enabled({}), false);
  assert.equal(paradexBookSource.keepHours({}), 48);
  const hour = Date.parse('2026-12-04T10:00:00Z');
  const row = [hour + 1, hour + 5, 7, 100, 1, ...new Array(28).fill(null), 101, 2, ...new Array(28).fill(null)];
  const store = { [h1Key(H1_DEPTH_PREFIX, hour)]: { cols: DEPTH_COLS, rows: [row] }, [`${h1Key(H1_DEPTH_PREFIX, hour)}:1`]: { cols: DEPTH_COLS, rows: [row] } };
  const out = await paradexBookSource.collect(hour, { readRange: async (prefix, from, to) => {
    assert.ok(PARADEX_BOOK_PREFIXES.includes(prefix) && to - from <= 600_000);
    return Object.entries(store).filter(([k]) => k.startsWith(prefix) && k >= h1Key(prefix, from) && k < h1Key(prefix, to));
  } });
  assert.deepEqual(Object.keys(out), ['book-top15']);
  assert.equal(out['book-top15'].venue, 'paradex');
  assert.equal(out['book-top15'].lines.length, 2);
  assert.equal(out['book-top15'].minutes, 1);
  assert.ok(out['book-top15'].lines[0].startsWith(`${hour + 1},${hour + 5},7,100,1,,`));
  assert.deepEqual(paradexBookSource.quality(out), { apiChanges: 2, retailChanges: 0 });
});

if (fails) { console.log(`\n${fails} depth recording test(s) FAILED`); process.exit(1); }
console.log('\nAll depth recording tests passed.');
