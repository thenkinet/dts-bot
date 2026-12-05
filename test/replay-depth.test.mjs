// replay-depth.test.mjs: /replay on every recorded change of Paradex's book (src/replay-depth.js, quantpylib review item 5).
import assert from 'node:assert/strict';
import { depthToEvents, BookMerge, mergeBooks, BOOK_TRUST_MS } from '../src/replay-depth.js';
import { DepthRecorder, DEPTH_COLS, H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX } from '../src/depth-rec.js';
import { DEPTH_PREFIX, DEPTH_RETAIL_PREFIX, minuteReader } from '../src/data-run.js';
import { Lob, vampOf } from '../src/lob.js';
import { replayStored, replayVariants, describeReplay, ReplayMarket, rowsToEvents, tradesToEvents } from '../src/replay-quotes.js';
import { runningSlots } from '../src/slots.js';
import { fakeStore } from './bench-replay.mjs';
import { BASE_ENV } from './quote-replay.mjs';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

function lobOf(bids, asks, at) {
  const l = new Lob('BTC-USD-PERP');
  l.apply({ update_type: 's', inserts: [...bids.map(([p, s]) => ({ side: 'BUY', price: p, size: s })), ...asks.map(([p, s]) => ({ side: 'SELL', price: p, size: s }))], seq_no: 1, last_updated_at: at - 3 }, at);
  return l;
}

await t('prefixes: the jobs read the recorder\'s book keys', async () => {
  assert.equal(DEPTH_PREFIX, H1_DEPTH_PREFIX); assert.equal(DEPTH_RETAIL_PREFIX, H1_DEPTH_RETAIL_PREFIX);
  const seen = [];
  await minuteReader(async (o) => { seen.push(o.prefix); return new Map(); })('depth', 0, 1);
  await minuteReader(async (o) => { seen.push(o.prefix); return new Map(); })('depthRetail', 0, 1);
  assert.deepEqual(seen, ['h1d:', 'h1dr:']);
});

await t('vampOf = the live Lob.vamp (moved, same math): thin and deep books', async () => {
  const l = lobOf([[100, 50], [99.9, 400]], [[100.2, 30], [100.3, 500]], 1000);
  for (const d of [1_000, 25_000, 1e9]) assert.deepEqual(l.vamp({ depthUsd: d }), vampOf(l.levels('BUY'), l.levels('SELL'), d));
  assert.equal(vampOf([], [[1, 1]]), null);
});

await t('a recorded minute (DepthRecorder) back into book events: same levels, our arrival time; other minutes give none', async () => {
  const rec = new DepthRecorder();
  const bids = Array.from({ length: 20 }, (_, i) => [90_000 - i * 0.5, 0.1 + i]), asks = Array.from({ length: 20 }, (_, i) => [90_001 + i * 0.5, 0.2 + i]);
  rec.onBook('api', lobOf(bids, asks, 5000), 5000);
  rec.onBook('api', lobOf(bids.slice(1), asks, 5100), 5100);
  rec.onBook('retail', lobOf([[90_000.4, 1]], [[90_000.6, 1]], 5050), 5050);
  const e = rec.entries(0, (p, m) => `${p}${m}`);
  const api = depthToEvents(e['h1d:0'], 'api'), ret = depthToEvents(e['h1dr:0'], 'retail');
  assert.equal(api.length, 2);
  assert.deepEqual(api[0], { at: 5000, kind: 'book', book: 'api', bids: bids.slice(0, 15), asks: asks.slice(0, 15) });
  assert.deepEqual(api[1].bids[0], bids[1]);
  assert.deepEqual(ret[0], { at: 5050, kind: 'book', book: 'retail', bids: [[90_000.4, 1]], asks: [[90_000.6, 1]] });
  assert.deepEqual(depthToEvents({ cols: ['t', 'bid'], rows: [[1, 2]] }, 'api'), [], 'a 100 ms rows minute is not a book');
  assert.deepEqual(DEPTH_COLS.slice(0, 4), ['t', 'at', 'seq', 'bid_px_1']);
});

const row = (at, extra = {}) => ({ at, kind: 'paradex', level: 100, bid: 99, ask: 101, vamp: 100.05, retailVamp: 100.02, rb: 99.98, ra: 100.02, ...extra });
const book = (at, bids, asks, which = 'api') => ({ at, kind: 'book', book: which, bids, asks });

await t('merge: book changes become Paradex events at their own time; best, 2nd level, VAMP from the book when deep enough', async () => {
  const m = new BookMerge({ depthUsd: 1000 });
  assert.equal(m.onBook(book(5, [[99.5, 1]], [[100.5, 1]])), null, 'nothing before the first row');
  m.onRow(row(10));
  const deep = m.onBook(book(20, [[99.6, 20], [99.5, 5]], [[100.4, 20], [100.6, 5]]));
  assert.deepEqual({ at: deep.at, bid: deep.bid, ask: deep.ask, bid2: deep.bid2, ask2: deep.ask2, src: deep.src }, { at: 20, bid: 99.6, ask: 100.4, bid2: 99.5, ask2: 100.6, src: 'depth' });
  near(deep.vamp, 100, 1e-9);
  const thin = m.onBook(book(30, [[99.6, 0.1]], [[100.4, 0.1]]));
  assert.equal(thin.vamp, 100.05, 'the 15 levels hold less than the VAMP depth: the row\'s fair price');
  assert.equal(thin.rb, 99.98, 'no Retail book recorded yet: the row\'s');
  const r = m.onBook(book(40, [[100, 3]], [[100.01, 3]], 'retail'));
  assert.deepEqual([r.rb, r.ra], [100, 100.01]); near(r.level, 100.005, 1e-9);
});

await t('merge: a book whose recording stopped is dropped after 30 s unless the rows still agree with it', async () => {
  const m = new BookMerge({ depthUsd: 1 });
  m.onRow(row(0));
  m.onBook(book(100, [[99, 1]], [[101, 1]]));
  assert.equal(m.onRow(row(100 + BOOK_TRUST_MS + 5000)).src, 'depth', 'quiet book, rows agree (99 / 101): kept');
  const moved = m.onRow(row(100 + BOOK_TRUST_MS + 6000, { bid: 98, ask: 100 }));
  assert.deepEqual([moved.src, moved.bid, moved.ask, moved.bid2], ['row', 98, 100, null], 'rows moved, book silent: rows');
  assert.equal(m.onRow(row(100 + 1000, { bid: 98, ask: 100 })).src, 'depth', 'within 30 s the book is trusted');
  assert.ok(m.stats.fromDepth >= 2 && m.stats.fromRows >= 1);
});

await t('no book recorded: the events are exactly the rows\' (same array), so older windows replay as before', async () => {
  const ev = [row(1), { at: 2, kind: 'trade' }];
  assert.equal(mergeBooks(ev, [], new BookMerge()), ev);
});

// fakeStore plus a recorded book: between two rows the book moves (a change every 25 ms), 2nd levels 0.5 away.
function withBook(hours, { bookMinutes = Infinity } = {}) {
  const s = fakeStore(hours);
  const cache = new Map();
  const rowsAt = async (a, b) => s.readMinutes('rows', a, b);
  const readMinutes = async (kind, a, b) => {
    if (kind !== 'depth' && kind !== 'depthRetail') return s.readMinutes(kind, a, b);
    if (kind === 'depthRetail') return [];
    const out = [];
    for (const m of await rowsAt(a, b)) {
      const t0 = m.rows[0][0];
      if ((t0 - s.from) / 60_000 >= bookMinutes) continue;
      if (!cache.has(t0)) {
        const rec = new DepthRecorder();
        const I = (c) => m.cols.indexOf(c);
        for (const r of m.rows) for (let k = 0; k < 4; k++) {
          const at = r[I('t')] + k * 25, bid = Math.round((r[I('bid')] + k * 0.1) * 10) / 10, ask = Math.round((r[I('ask')] + k * 0.1) * 10) / 10;
          rec.onBook('api', lobOf([[bid, 0.2], [bid - 0.5, 0.3]], [[ask, 0.2], [ask + 0.5, 0.3]], at), at);
        }
        cache.set(t0, Object.values(rec.entries(0, (p) => p)));
      }
      for (const x of cache.get(t0)) if (x.cols?.[2] === 'seq') out.push(x);
    }
    return out;
  };
  return { ...s, readMinutes };
}

await t('replay over a recorded book: every change replayed, 2nd levels seen, said in the answer; without one, same result as before', async () => {
  const plain = fakeStore(0.5);
  const a = await replayStored({ ...plain, variants: replayVariants(BASE_ENV) });
  const b = await replayStored({ ...plain, variants: replayVariants(BASE_ENV), sliceMs: 10 * 60_000 });
  assert.deepEqual(a.runs.map((r) => [r.label, r.st.counts, r.st.pnl]), b.runs.map((r) => [r.label, r.st.counts, r.st.pnl]), 'slice size changes nothing');
  assert.match(describeReplay(a), /Paradex book: the 100 ms rows \(no book changes recorded/);
  const d = await replayStored({ ...withBook(0.5), variants: replayVariants(BASE_ENV), slots: runningSlots({ SLOT_QMM: 'on' }) });
  assert.ok(d.book.bookEvents > 0.99 * 0.5 * 60 * 600 * 4, 'about 4 changes per row (identical tops are recorded once)');
  assert.ok(d.book.fromDepth > 0.99 * (d.book.fromDepth + d.book.fromRows));
  assert.match(describeReplay(d), /Paradex book: every change replayed where recorded \(71,\d{3} changes; 100% of Paradex updates from the recorded book/);
  assert.ok(d.runs[0].st.stats.ticks > 0);
  assert.ok(d.slots?.length, 'the qmm slot ran over the book');
});

await t('replay market: the 2nd-best prices reach the strategies (the qmm quoter stays behind them, as live); none for RPI', async () => {
  const mk = new ReplayMarket({ now: () => 0 });
  mk.onParadex({ at: 0, kind: 'paradex', bid: 99, ask: 101, bid2: 98.5, ask2: 101.5, vamp: 100, rb: 99.9, ra: 100.1 });
  const s = mk.snapshot(0);
  assert.deepEqual([s.apiBid2, s.apiAsk2], [98.5, 101.5]);
  const rpi = new ReplayMarket({ rpi: true, now: () => 0 });
  rpi.onParadex({ at: 0, kind: 'paradex', bid: 99, ask: 101, bid2: 98.5, ask2: 101.5, vamp: 100, rb: 99.9, ra: 100.1 });
  assert.deepEqual([rpi.snapshot(0).apiBid2, rpi.snapshot(0).apiAsk2], [null, null]);
  const old = new ReplayMarket({ now: () => 0 });
  old.onParadex(rowsToEvents({ cols: ['t', 'bid', 'ask', 'fair', 'perpUsd'], rows: [[0, 99, 101, 100, 100]] }).find((e) => e.kind === 'paradex'));
  assert.deepEqual([old.snapshot(0).apiBid2, old.snapshot(0).apiAsk2], [null, null], 'rows only: unknown, as before');
  assert.ok(tradesToEvents);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
