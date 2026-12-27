// PR #114: the long-term archive (src/archive). A fake R2 bucket and a fake engine store; nothing touches the network.
import assert from 'node:assert/strict';
import { runArchive, archiveHour, hoursDue, filePath, indexPath, hourOfIndex, settingsSnapshot, archiveStatus, gzip, MAX_HOURS_PER_RUN, LAST_RUN_KEY, orderAfterStop, gzipPieces, wrap } from '../src/archive/archive.js';
import { SOURCES } from '../src/archive/sources.js';
import { dtsSource, DTS_PREFIXES, minuteDatasets } from '../src/archive/source-dts.js';
import { TRADES, CANDLES, FUNDING } from '../src/archive/schemas.js';
import { paradexHistorySource, klineRow, HISTORY_TIMING } from '../src/archive/source-paradex-history.js';
HISTORY_TIMING.pageMs = 0; HISTORY_TIMING.retryMs = 0;   // no real waits in tests
import { binanceResearchSource, BINANCE_DAILY } from '../src/archive/source-binance-research.js';
import { createHash } from 'node:crypto';
import { binanceLiveSource, BINANCE_LIVE_PREFIXES } from '../src/archive/source-binance-live.js';
import { Feed, BIN_TRADE_COLS } from '../src/feed.js';
import { binanceTradeEntries, H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, H1_BIN_PERP_BBO_PREFIX, BIN_TRADES_PER_KEY } from '../src/recorder.js';
import { HL_BBO_COLS } from '../src/feed.js';
import { bestOffset, measure, StampCounter, ClockWatch, CLOCK_COLS } from '../src/clock-watch.js';
import { clockSource } from '../src/archive/source-clock.js';
import { CLOCK } from '../src/archive/schemas.js';
import { venueEntries, H1_CLOCK_PREFIX, VENUE_PREFIXES, clockReaders } from '../src/recorder.js';
import { deskRangeReader, inPartOrder } from '../src/archive/desk-read.js';
import { H1_DEPTH_PREFIX, DepthRecorder, DEPTH_ROWS_PER_KEY } from '../src/depth-rec.js';
import { paradexBookSource } from '../src/archive/source-paradex-book.js';
import { BBO } from '../src/archive/schemas.js';
import { binancePerpSocket } from '../src/binance-ws.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { TRADE_COLS } from '../src/trades.js';
import { H1_SNAP_PREFIX, H1_TRADE_PREFIX, h1Key } from '../src/recorder.js';
import { BOOKS, bookPrefixes, QUOTE_COLS, ACCT_COLS, H1_ACCT_PREFIX } from '../src/dashboard.js';
import { SAMPLE_PREFIX } from '../src/market-watch.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
globalThis.fetch = () => { throw new Error('network used in an archive test'); };
const H = 3_600_000;

// A stand-in for an R2 bucket binding: put, get, list (prefix, startAfter, cursor, limit, include).
class FakeBucket {
  constructor() { this.objects = new Map(); this.puts = 0; this.lists = 0; }
  async put(key, body, opts = {}) {
    this.puts++;
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body);
    this.objects.set(key, { key, bytes, size: bytes.length, customMetadata: opts.customMetadata || {}, httpMetadata: opts.httpMetadata || {} });
  }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { ...o, text: async () => new TextDecoder().decode(o.bytes), json: async () => JSON.parse(new TextDecoder().decode(o.bytes)), arrayBuffer: async () => o.bytes.buffer };
  }
  async list({ prefix = '', startAfter, cursor, limit = 1000, include = [] } = {}) {
    this.lists++;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
    const from = cursor ? Number(cursor) : 0;
    const page = keys.slice(from, from + limit);
    const objects = page.map((k) => ({ key: k, size: this.objects.get(k).size, ...(include.includes('customMetadata') ? { customMetadata: this.objects.get(k).customMetadata } : {}) }));
    const truncated = from + limit < keys.length;
    return { objects, truncated, cursor: truncated ? String(from + limit) : undefined };
  }
}

async function gunzip(bytes) {
  const ds = new DecompressionStream('gzip');
  const out = new Response(ds.readable).text();
  const w = ds.writable.getWriter(); await w.write(bytes); await w.close();
  return out;
}

// A fake engine store holding `hours` of recording ending at `end`, `rowsPerMin` 100 ms rows a minute.
function fakeEngine({ end, hours = 3, rowsPerMin = 600, skipMinutes = new Set() }) {
  const store = new Map();
  for (let m = end - hours * H; m < end; m += 60_000) {
    if (skipMinutes.has(m)) continue;
    const rows = Array.from({ length: rowsPerMin }, (_, i) => SNAPSHOT_COLS.map((c, j) => (c === 't' ? m + i * 100 : j === 1 ? 92000.1 : 92000 + j)));
    store.set(h1Key(H1_SNAP_PREFIX, m), { cols: SNAPSHOT_COLS, everyMs: 100, rows });
    store.set(h1Key(H1_TRADE_PREFIX, m), { cols: TRADE_COLS, rows: [[m + 5, m + 60, 92001.5, 0.01, 1, 0], [m + 7, m + 70, 92000.5, 0.02, -1, 1]] });
    store.set(h1Key(H1_ACCT_PREFIX, m), [m, 1000, 1, 0.5, 999]);
    store.set(h1Key(SAMPLE_PREFIX, m + 1234), { t: m + 1234, pd: { bid: 92000, ask: 92001, ms: 9 }, bn: null, mark: 92000.4, last: 92001, index: 91990 });
    for (const b of BOOKS) {
      store.set(h1Key(bookPrefixes(b).q, m), { cols: QUOTE_COLS, rows: [[m, 91990, 92010, 0, 1.5, 1, null, 92000, null]], fills: b === 'pro' ? [[m + 3, 1, 91990, 0.0002, 0, 92000, 0.001]] : [], act: [600, 590, 0, 2, 1, 0, 30, 10, 1, 0, 0] });
      store.set(h1Key(bookPrefixes(b).m, m), { row: [m, 92000, 92001, 92000.5, 92002], fills: [] });
    }
  }
  const calls = [];
  const readRange = async (prefix, from, to) => {
    assert.ok(DTS_PREFIXES.includes(prefix), `unexpected prefix ${prefix}`);
    assert.ok(to - from <= H, 'one hour at most per call');
    calls.push(prefix);
    const lo = h1Key(prefix, from), hi = h1Key(prefix, to);
    return [...store.entries()].filter(([k]) => k.startsWith(prefix) && k >= lo && k < hi).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  };
  return { store, readRange, calls };
}

const env = { ARCHIVE_PARADEX_HISTORY: 'off', MARKET: 'BTC-USD-PERP', H1_KEEP_DAYS: '7', SNAPSHOT_MS: '100', QUOTE_LEVELS: '5', QUOTE_EXIT_BPS: '6',
  PARADEX_PRIVATE_KEY: 'secret', PARADEX_RETAIL_ACCOUNT: '0xabc', ADMIN_TOKEN: 'x', TELEGRAM_USER_IDS: '1', MAX_POSITION: '0.002' };

await t('paths: venue / market / dataset / date folders, hour in the file name; progress files sort by time', () => {
  const hour = Date.parse('2026-12-04T09:00:00Z');
  assert.equal(filePath({ venue: 'paradex', market: 'BTC-USD-PERP', dataset: 'trades', hour }),
    'v1/venue=paradex/market=BTC-USD-PERP/dataset=trades/date=2026-12-04/paradex_BTC-USD-PERP_trades_2026-12-04_09h.csv.gz');
  const k = indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour });
  assert.equal(k, 'v1/_index/source=dts/market=BTC-USD-PERP/date=2026-12-04/09h.json');
  assert.equal(hourOfIndex(k), hour);
  assert.ok(indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour: hour + H }) > k);
  assert.ok(indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour: hour + 15 * H }) > indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour: hour + 14 * H }));
});

await t('settings snapshot: the recording and quoting settings, never a key, token, account or Telegram id', () => {
  const s = settingsSnapshot(env);
  assert.deepEqual(Object.keys(s).sort(), ['ARCHIVE_PARADEX_HISTORY', 'H1_KEEP_DAYS', 'MARKET', 'MAX_POSITION', 'QUOTE_EXIT_BPS', 'QUOTE_LEVELS', 'SNAPSHOT_MS']);
  assert.ok(!JSON.stringify(s).includes('secret') && !JSON.stringify(s).includes('0xabc'));
});

await t('one hour: every dataset as a gzip CSV with its header, rows complete, progress file written last', async () => {
  const end = Date.parse('2026-12-04T10:00:00Z');
  const eng = fakeEngine({ end, hours: 1 });
  const bucket = new FakeBucket();
  const hour = end - H;
  const order = [];
  const put = bucket.put.bind(bucket);
  bucket.put = async (k, b, o) => { order.push(k); return put(k, b, o); };
  const rec = await archiveHour({ bucket, source: dtsSource, market: 'BTC-USD-PERP', hour, env, readRange: eng.readRange, now: end + 5 * 60_000, version: 'PR #114' });
  assert.ok(order.at(-1).includes('/_index/'), 'progress file last');
  assert.equal(rec.rows, 36000); assert.equal(rec.rowsPct, 100);
  assert.equal(rec.version, 'PR #114'); assert.equal(rec.settings.QUOTE_LEVELS, '5');
  const names = Object.keys(rec.files).sort();
  for (const n of ['rows', 'trades', 'account', 'rest-sample', 'paper-pro-quotes', 'paper-pro-fills', 'paper-pro-activity', 'paper-pro-minutes', 'paper-rpinohang-quotes']) assert.ok(names.includes(n), `missing ${n}`);
  assert.ok(!names.includes('paper-rpi-fills'), 'an empty dataset writes no file');
  const rows = await gunzip((await bucket.get(rec.files.rows.key)).bytes);
  const lines = rows.trim().split('\n');
  assert.equal(lines[0], SNAPSHOT_COLS.join(','));
  assert.equal(lines.length, 36001);
  const trades = (await gunzip((await bucket.get(rec.files.trades.key)).bytes)).trim().split('\n');
  assert.equal(trades[0], TRADES.join(','), 'trades use the shared columns, with venue and market');
  assert.equal(trades[1], `paradex,BTC-USD-PERP,${hour + 5},${hour + 60},92001.5,0.01,1,0,`);
  assert.ok(rec.files.trades.key.includes('venue=paradex/'));
  assert.ok(rec.files.rows.key.includes('venue=dts/'));
  const act = (await gunzip((await bucket.get(rec.files['paper-pro-activity'].key)).bytes)).trim().split('\n');
  assert.ok(act[1].startsWith(`${hour},600,590`), 'activity rows carry their minute');
  // 6 reads of 10 minutes for the rows, then one per other prefix: nothing bigger than an hour.
  assert.equal(eng.calls.filter((p) => p === H1_SNAP_PREFIX).length, 6);
});

await t('older rows: a minute saved with fewer columns maps by name (blanks for the new ones)', () => {
  const old = { cols: SNAPSHOT_COLS.slice(0, 14), rows: [SNAPSHOT_COLS.slice(0, 14).map((_, i) => i)] };
  const out = minuteDatasets('rows', [[h1Key(H1_SNAP_PREFIX, 0), old]]);
  assert.equal(out.rows.lines[0].split(',').length, SNAPSHOT_COLS.length);
  assert.ok(out.rows.lines[0].endsWith(',,,'));
});

await t('cron: oldest hours first, at most 4 a run, done hours never redone; settings only for the fresh hour', async () => {
  const now = Date.parse('2026-12-04T12:05:00Z');
  const eng = fakeEngine({ end: Date.parse('2026-12-04T12:00:00Z'), hours: 6 });
  const bucket = new FakeBucket();
  const keepEnv = { ...env, H1_KEEP_DAYS: '1' };   // look back 24 h: 6 hours with data, the rest empty
  const r1 = await runArchive({ sources: SOURCES, env: { ...keepEnv, ARCHIVE: bucket }, readRange: eng.readRange, now, version: 'PR #114' });
  assert.equal(r1[0].error, null);
  assert.equal(r1[0].saved.length, MAX_HOURS_PER_RUN);
  assert.equal(r1[0].saved[0].hour, Date.parse('2026-12-03T12:00:00Z'), 'the oldest kept hour comes first');
  assert.equal(r1[0].due, 24);
  let runs = 1;
  while ((await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: keepEnv, now })).length) {
    await runArchive({ sources: SOURCES, env: { ...keepEnv, ARCHIVE: bucket }, readRange: eng.readRange, now, version: 'PR #114' }); runs++;
  }
  assert.equal(runs, 6);
  const before = bucket.puts;
  const again = await runArchive({ sources: SOURCES, env: { ...keepEnv, ARCHIVE: bucket }, readRange: eng.readRange, now, version: 'PR #114' });
  assert.equal(again[0].saved.length, 0); assert.equal(bucket.puts, before, 'nothing redone');
  const last = await (await bucket.get(indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour: Date.parse('2026-12-04T11:00:00Z') }))).json();
  assert.equal(last.version, 'PR #114');
  const old = await (await bucket.get(indexPath({ source: 'dts', market: 'BTC-USD-PERP', hour: Date.parse('2026-12-04T07:00:00Z') }))).json();
  assert.equal(old.version, null, 'a catch-up hour does not claim today\'s settings'); assert.equal(old.settings, null);
  // An hour that is not over (or ended under 3 min ago) is not touched.
  const r = await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: keepEnv, now: Date.parse('2026-12-04T13:02:00Z') });
  assert.deepEqual(r, [], 'the 12h hour ended only 2 min ago: not yet');
  const r2 = await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: keepEnv, now: Date.parse('2026-12-04T13:04:00Z') });
  assert.deepEqual(r2, [Date.parse('2026-12-04T12:00:00Z')]);
});

await t('an engine error stops that run; the next run retries the same hour (no progress file for it)', async () => {
  const now = Date.parse('2026-12-04T12:05:00Z');
  const eng = fakeEngine({ end: Date.parse('2026-12-04T12:00:00Z'), hours: 2 });
  const bucket = new FakeBucket();
  let n = 0;
  const flaky = async (...a) => { if (++n === 3) throw new Error('engine read h1s: -> HTTP 500'); return eng.readRange(...a); };
  const r = await runArchive({ sources: SOURCES, env: { ...{ ...env, ARCHIVE: bucket }, H1_KEEP_DAYS: '1' }, readRange: flaky, now, version: 'x' });
  assert.match(r[0].error, /HTTP 500/);
  assert.equal(r[0].saved.length, 0);
  const due = await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: { ...env, H1_KEEP_DAYS: '1' }, now });
  assert.equal(due[0], Date.parse('2026-12-03T12:00:00Z'));
});

await t('/archive status: hours saved, still to save, incomplete hours, last hour size; says so when no bucket', async () => {
  assert.match(await archiveStatus({ sources: SOURCES, env }), /dts: bucket ARCHIVE not connected yet/);
  const end = Date.parse('2026-12-04T12:00:00Z');
  const skip = new Set(Array.from({ length: 20 }, (_, i) => end - H + i * 60_000));   // 11h: 20 minutes missing
  const eng = fakeEngine({ end, hours: 2, skipMinutes: skip });
  const bucket = new FakeBucket();
  const e1 = { ...env, H1_KEEP_DAYS: '1' };
  const now = end + 5 * 60_000;
  for (let i = 0; i < 7; i++) await runArchive({ sources: SOURCES, env: { ...e1, ARCHIVE: bucket }, readRange: eng.readRange, now, version: 'x' });
  const text = await archiveStatus({ sources: [dtsSource], env: { ...e1, ARCHIVE: bucket }, now });
  assert.match(text, /dts \(BTC-USD-PERP\): 24 hours saved, 2026-12-03 12h to 2026-12-04 11h UTC/);
  assert.match(text, /To save: 0 hours/);
  assert.match(text, /Incomplete hours \(100 ms rows under 95%\): 23, latest 2026-12-04 11h UTC/);   // 22 empty hours + the gappy 11h
  assert.match(text, /100 ms rows 66\.7% complete/);
});

await t('PR #126: a run stops starting new hours after its time budget, reports before each source, and /archive says where an unfinished run stopped', async () => {
  const now = Date.parse('2026-12-04T12:05:00Z');
  const eng = fakeEngine({ end: Date.parse('2026-12-04T12:00:00Z'), hours: 6 });
  const bucket = new FakeBucket();
  let clockMs = 0;
  const progress = [];
  const slow = async (...a) => { clockMs += 30_000; return eng.readRange(...a); };   // each engine read "takes" 30 s
  const r = await runArchive({ sources: [dtsSource], env: { ...env, H1_KEEP_DAYS: '1', ARCHIVE: bucket }, readRange: slow, now, version: 'x',
    clock: () => clockMs, budgetMs: 60_000, onProgress: (rep, current) => { progress.push(current); } });
  assert.deepEqual(progress, ['dts']);
  assert.equal(r[0].saved.length, 1, 'one hour, then out of time');
  assert.equal(r[0].paused, true);
  assert.equal(r[0].error, null);
  // Recorder sources come first: they are the ones the engine deletes.
  assert.deepEqual(SOURCES.slice(0, 3).map((x) => x.kind), ['recorder', 'recorder', 'recorder']);
  // A run that never finished.
  await bucket.put(LAST_RUN_KEY, JSON.stringify({ at: now - 50 * 60_000, startedAt: now - 52 * 60_000, done: false, current: 'paradex-history',
    report: [{ source: 'dts', saved: [], due: 3, error: 'engine read h1s: -> HTTP 500' }] }));
  const text = await archiveStatus({ sources: [], env: { ...env, ARCHIVE: bucket }, now });
  assert.match(text, /Last run: stopped in paradex-history \(started 52 min ago, not finished\)\./);
  await bucket.put(LAST_RUN_KEY, JSON.stringify({ at: now - 60_000, startedAt: now - 2 * 60_000, done: false, current: 'paradex-book', report: [] }));
  assert.match(await archiveStatus({ sources: [], env: { ...env, ARCHIVE: bucket }, now }), /Last run: still running, now at paradex-book \(started 2 min ago\)\./);
  assert.match(text, /\n  dts failed: engine read h1s: -> HTTP 500/);
});

await t('PR #127: the source a run was stopped in goes last next time; Binance trades are written slice by slice', async () => {
  const ids = (x) => x.sources.map((s) => s.id);
  assert.deepEqual(ids(orderAfterStop(SOURCES, { done: false, current: 'binance-live' })).slice(-1), ['binance-live']);
  assert.equal(orderAfterStop(SOURCES, { done: false, current: 'binance-live' }).stuck, 'binance-live');
  assert.deepEqual(ids(orderAfterStop(SOURCES, { done: true, current: 'binance-live' })), SOURCES.map((s) => s.id));
  assert.deepEqual(ids(orderAfterStop(SOURCES, null)), SOURCES.map((s) => s.id));
  const pieces = [];
  const { bytes, extra } = await gzipPieces(async (write) => { for (const p of ['a,b\n', '1,2\n', '', '3,4\n']) { pieces.push(p); await write(p); } return { lines: 2 }; });
  assert.equal(await gunzip(bytes), 'a,b\n1,2\n3,4\n');
  assert.equal(extra.lines, 2);
  // An hour with no Binance trades: no file, the hour is still marked done.
  const bucket = new FakeBucket();
  const rec = await archiveHour({ bucket, source: binanceLiveSource, market: 'BTCUSDT', hour: Date.parse('2026-12-04T10:00:00Z'), env: { H1_BINANCE_TRADES: 'on' }, readRange: async () => [], now: Date.parse('2026-12-04T12:00:00Z'), version: 'x' });
  assert.deepEqual(rec.files, {}); assert.equal(rec.spotTrades, 0);
});

await t('sources: each has the shared shape (id, kind, keepHours or range, collect); ids are unique', () => {
  const ids = new Set();
  for (const s of SOURCES) {
    assert.equal(typeof s.id, 'string'); assert.ok(!ids.has(s.id)); ids.add(s.id);
    assert.ok(['recorder', 'history'].includes(s.kind));
    assert.ok(typeof s.keepHours === 'function' || typeof s.range === 'function'); assert.equal(typeof s.collect, 'function');
  }
});


await t('Paradex history (PR #115): one day of trades (all pages), candles last/mark/index, funding; newest day first', async () => {
  const day = Date.parse('2026-12-02T00:00:00Z');
  const urls = [];
  const fetchFn = async (u) => {
    urls.push(u);
    const q = new URL(u);
    if (q.pathname.endsWith('/trades')) {
      if (!q.searchParams.get('cursor')) return Response.json({ results: [{ id: 't2', created_at: day + 2000, price: '92001.5', size: '0.01', side: 'SELL', trade_type: 'FILL' }], next: 'p2' });
      return Response.json({ results: [{ id: 't1', created_at: day + 1000, price: '92000', size: '0.02', side: 'BUY', trade_type: 'FILL' }], next: null });
    }
    if (q.pathname.endsWith('/klines')) {
      const a = Number(q.searchParams.get('start_at'));
      const kind = q.searchParams.get('price_kind');
      return Response.json({ results: kind === 'mark' ? [{ time: a, open: 1, high: 2, low: 0.5, close: 1.5, volume: 0 }] : [[a, 10, 11, 9, 10.5, 3]] });
    }
    if (q.pathname.endsWith('/funding/data')) return Response.json({ results: [{ created_at: day + 5, funding_rate: '0.0001', funding_rate_8h: '0.0008', funding_premium: '1.2', funding_index: '55' }], next: null });
    return new Response('nope', { status: 404 });
  };
  const bucket = new FakeBucket();
  const e = { MARKET: 'BTC-USD-PERP', PARADEX_ENV: 'prod', ARCHIVE_PARADEX_FROM: '2026-12-01', ARCHIVE: bucket };
  const now = Date.parse('2026-12-04T09:00:00Z');
  const due = await hoursDue({ bucket, source: paradexHistorySource, market: 'BTC-USD-PERP', env: e, now });
  assert.deepEqual(due.map((h) => new Date(h).toISOString().slice(0, 10)), ['2026-12-03', '2026-12-02', '2026-12-01'], 'yesterday back to the start, newest first');
  const rec = await archiveHour({ bucket, source: paradexHistorySource, market: 'BTC-USD-PERP', hour: day, env: e, fetchFn, now, version: 'x' });
  assert.ok(urls.every((u) => u.startsWith('https://api.prod.paradex.trade/v1/')));
  assert.equal(rec.files['trades-history'].key, 'v1/venue=paradex/market=BTC-USD-PERP/dataset=trades-history/date=2026-12-02/paradex_BTC-USD-PERP_trades-history_2026-12-02.csv.gz');
  const tr = (await gunzip((await bucket.get(rec.files['trades-history'].key)).bytes)).trim().split('\n');
  assert.equal(tr[0], TRADES.join(','));
  assert.deepEqual(tr.slice(1), [`paradex,BTC-USD-PERP,${day + 1000},,92000,0.02,1,,t1`, `paradex,BTC-USD-PERP,${day + 2000},,92001.5,0.01,-1,,t2`], 'both pages, oldest first');
  const cd = (await gunzip((await bucket.get(rec.files['candles-1m'].key)).bytes)).trim().split('\n');
  assert.equal(cd[0], CANDLES.join(','));
  assert.equal(cd.length - 1, 12, '3 prices x 4 six-hour asks, one candle each here');
  assert.ok(cd.some((l) => l.startsWith(`paradex,BTC-USD-PERP,mark,${day},1,2,0.5,1.5`)), 'object-shaped klines read too');
  assert.ok(cd.some((l) => l.startsWith(`paradex,BTC-USD-PERP,index,${day},10,11,9,10.5`)), 'underlying saved as index');
  const fu = (await gunzip((await bucket.get(rec.files.funding.key)).bytes)).trim().split('\n');
  assert.equal(fu[0], FUNDING.join(','));
  assert.equal(fu[1], `paradex,BTC-USD-PERP,${day + 5},0.0001,0.0008,1.2,55`);
  assert.equal(rec.trades, 2); assert.equal(rec.version, null, 'history days carry no settings');
  assert.ok((await bucket.get('v1/_index/source=paradex-history/market=BTC-USD-PERP/date=2026-12-02/day.json')), 'daily progress file');
  // A Paradex error: no progress file, retried next run.
  const r = await runArchive({ sources: [paradexHistorySource], env: e, fetchFn: async () => new Response('busy', { status: 429 }), now, version: 'x' });
  assert.match(r[0].error, /HTTP 429/);
  assert.equal(klineRow([1, '2', 3, 4, 5, 6])[1], 2);
});

await t('PR #132: Paradex history: a busy answer is retried, a refused day keeps its candles, a failed day does not block older days; errors wrap', async () => {
  const e = { MARKET: 'BTC-USD-PERP', PARADEX_ENV: 'prod', ARCHIVE_PARADEX_FROM: '2026-11-30' };
  const now = Date.parse('2026-12-04T09:00:00Z');
  const ok = (q) => (q.pathname.endsWith('/klines') ? Response.json({ results: [[Number(q.searchParams.get('start_at')), 1, 1, 1, 1, 0]] }) : Response.json({ results: [], next: null }));
  // 1. One 429, then fine: the day is saved.
  let n429 = 0;
  const bucket1 = new FakeBucket();
  const r1 = await runArchive({ sources: [paradexHistorySource], env: { ...e, ARCHIVE: bucket1 }, now, version: 'x', maxHours: 1,
    fetchFn: async (u) => { const q = new URL(u); if (q.pathname.endsWith('/trades') && !n429++) return new Response('slow down', { status: 429 }); return ok(q); } });
  assert.equal(r1[0].error, null); assert.equal(r1[0].saved.length, 1); assert.equal(n429, 25, 'asked again after the 429 (then the other 23 hours)');
  // 2. Trades refused (400) for the day: candles saved, the day is done, the reason is kept.
  const bucket2 = new FakeBucket();
  const r2 = await runArchive({ sources: [paradexHistorySource], env: { ...e, ARCHIVE: bucket2 }, now, version: 'x', maxHours: 1,
    fetchFn: async (u) => { const q = new URL(u); if (q.pathname.endsWith('/trades')) return new Response('{"error":"start_at too old"}', { status: 400 }); return ok(q); } });
  assert.equal(r2[0].error, null);
  const rec = await (await bucket2.get('v1/_index/source=paradex-history/market=BTC-USD-PERP/date=2026-12-03/day.json')).json();
  assert.match(rec.refused.trades, /HTTP 400: \{"error":"start_at too old"\}/);
  assert.ok(rec.files['candles-1m'] && !rec.files['trades-history'] && !rec.files.refused);
  assert.match(await archiveStatus({ sources: [paradexHistorySource], env: { ...e, ARCHIVE: bucket2 }, now }), /refused by the venue: trades/);
  // 3. The newest day keeps failing (500): the older day behind it is still saved in the same run.
  const bucket3 = new FakeBucket();
  const bad = Date.parse('2026-12-03T00:00:00Z');
  const r3 = await runArchive({ sources: [paradexHistorySource], env: { ...e, ARCHIVE: bucket3 }, now, version: 'x', maxHours: 2,
    fetchFn: async (u) => { const q = new URL(u); if (Number(q.searchParams.get('start_at')) === bad && q.pathname.endsWith('/trades')) return new Response('oops', { status: 502 }); return ok(q); } });
  assert.match(r3[0].error, /^2026-12-03: Paradex \/trades HTTP 502/);
  assert.deepEqual(r3[0].saved.map((x) => new Date(x.hour).toISOString().slice(0, 10)), ['2026-12-02']);
  // 4. Long errors are cut into short lines for the phone.
  const w = wrap('paradex-history failed: 2026-02-27: Paradex /trades HTTP 400: {"error":"start_at is too far in the past"}', 44);
  assert.ok(w.every((l) => l.length <= 44)); assert.equal(w.join(' '), 'paradex-history failed: 2026-02-27: Paradex /trades HTTP 400: {"error":"start_at is too far in the past"}');
});

await t('PR #135: Paradex history trades are asked and written one hour at a time (24 asks a day), oldest first', async () => {
  const day = Date.parse('2026-02-27T00:00:00Z');
  const asks = [];
  const fetchFn = async (u) => {
    const q = new URL(u);
    if (q.pathname.endsWith('/trades')) {
      const a = Number(q.searchParams.get('start_at')), b = Number(q.searchParams.get('end_at'));
      asks.push(b - a + 1);
      return Response.json({ results: [{ id: `x${a}`, created_at: a + 10, price: '1', size: '1', side: 'BUY' }, { id: `y${a}`, created_at: a + 5, price: '1', size: '1', side: 'SELL' }], next: null });
    }
    return Response.json({ results: [], next: null });
  };
  const bucket = new FakeBucket();
  const rec = await archiveHour({ bucket, source: paradexHistorySource, market: 'BTC-USD-PERP', hour: day, env: { PARADEX_ENV: 'prod' }, fetchFn, now: day + 3 * 86_400_000, version: 'x' });
  assert.equal(asks.length, 24); assert.ok(asks.every((ms) => ms === 3_600_000));
  assert.equal(rec.trades, 48);
  const tr = (await gunzip((await bucket.get(rec.files['trades-history'].key)).bytes)).trim().split('\n').slice(1).map((l) => Number(l.split(',')[2]));
  assert.deepEqual(tr, [...tr].sort((a, b) => a - b), 'oldest first across hours');
});

await t('Binance research (PR #115): own bucket, off unless on; zips kept as published after the checksum; one file in memory at a time', async () => {
  const day = Date.parse('2026-12-01T00:00:00Z');
  const research = new FakeBucket(), archive = new FakeBucket();
  const body = (name) => new TextEncoder().encode(`zip of ${name}`);
  let inFlight = 0, maxInFlight = 0;
  const fetchFn = async (u) => {
    const name = u.split('/').pop();
    if (name.includes('premiumIndex') || u.includes('/premiumIndexKlines/')) return new Response('no', { status: 404 });
    if (name.endsWith('.CHECKSUM')) {
      const zip = name.replace('.CHECKSUM', '');
      return new Response(`${createHash('sha256').update(body(zip)).digest('hex')}  ${zip}\n`);
    }
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    const r = new Response(body(name)); setTimeout(() => inFlight--, 0); await new Promise((x) => setTimeout(x, 1));
    return r;
  };
  const now = Date.parse('2026-12-04T09:00:00Z');
  const off = await runArchive({ sources: [binanceResearchSource], env: { RESEARCH: research, ARCHIVE: archive }, fetchFn, now });
  assert.equal(off.length, 0, 'off by default');
  const e = { RESEARCH: research, ARCHIVE: archive, ARCHIVE_BINANCE_RESEARCH: 'on', ARCHIVE_BINANCE_FROM: '2026-12-01' };
  const due = await hoursDue({ bucket: research, source: binanceResearchSource, market: 'BTCUSDT', env: e, now });
  assert.deepEqual(due.map((h) => new Date(h).toISOString().slice(0, 10)), ['2026-12-02', '2026-12-01'], 'up to 2 days ago, newest first');
  const r = await runArchive({ sources: [binanceResearchSource], env: e, fetchFn, now, version: 'x' });
  assert.equal(r[0].error, null); assert.equal(r[0].saved.length, 2);
  assert.equal(archive.objects.size, 0, 'nothing from Binance in our own archive');
  const k = 'v1/venue=binance/market=BTCUSDT/dataset=perp-aggTrades/date=2026-12-01/BTCUSDT-aggTrades-2026-12-01.zip';
  assert.ok(research.objects.has(k));
  assert.equal(new TextDecoder().decode(research.objects.get(k).bytes), 'zip of BTCUSDT-aggTrades-2026-12-01.zip');
  const idx = await (await research.get('v1/_index/source=binance-research/market=BTCUSDT/date=2026-12-01/day.json')).json();
  assert.deepEqual(idx.missing, ['perp-premiumIndex-1m'], 'a file Binance lacks is listed, not fatal');
  assert.equal(Object.keys(idx.files).length, BINANCE_DAILY.length - 1);
  assert.equal(maxInFlight, 1, 'downloads one at a time');
  // A corrupted download stops the day (no progress file), so it is fetched again next run.
  const bad = async (u) => (u.endsWith('.CHECKSUM') ? new Response('00ff  x') : new Response('zip'));
  const r2 = await runArchive({ sources: [binanceResearchSource], env: { ...e, ARCHIVE_BINANCE_FROM: '2026-11-30' }, fetchFn: bad, now });
  assert.match(r2[0].error, /checksum mismatch/);
  assert.ok(!research.objects.has('v1/_index/source=binance-research/market=BTCUSDT/date=2026-11-30/day.json'));
});

await t('gzip round trip', async () => {
  assert.equal(await gunzip(await gzip('a,b\n1,2\n')), 'a,b\n1,2\n');
});

await t('Binance live trades (PR #116): feed keeps spot + perp of the symbol only, off unless asked; busy minutes split over keys', () => {
  const f = new Feed({ market: 'BTC-USD-PERP', binanceSymbol: 'BTCUSDT' });
  f.onBinance({ kind: 'trade', symbol: 'BTCUSDT', price: 100, size: 1, side: 'BUY', exchTs: 5, tradeTs: 4, id: 7, at: 9 });
  assert.equal(f.drainBinanceTrades(), null, 'off by default: nothing kept');
  f.recordBinanceTrades();
  f.onBinance({ kind: 'trade', symbol: 'BTCUSDT', price: 100, size: 1, side: 'BUY', exchTs: 5, tradeTs: 4, id: 7, at: 9 });
  f.onBinance({ kind: 'trade', symbol: 'ETHUSDT', price: 3, size: 1, side: 'BUY', exchTs: 5, tradeTs: 4, id: 8, at: 9 });
  f.onBinance({ kind: 'perpTrade', symbol: 'BTCUSDT', price: 101, size: 0.5, side: 'SELL', exchTs: 6, tradeTs: 5, id: 70, at: 10 });
  const d = f.drainBinanceTrades();
  assert.deepEqual(d.spot, [[4, 9, 100, 1, 1, 7]]);
  assert.deepEqual(d.perp, [[5, 10, 101, 0.5, -1, 70]]);
  assert.deepEqual(f.drainBinanceTrades().spot, [], 'drained');
  const rows = Array.from({ length: BIN_TRADES_PER_KEY * 2 + 1 }, (_, i) => [i, i, 1, 1, 1, i]);
  const m = 60_000 * 1000;
  const e = binanceTradeEntries(H1_BIN_PERP_PREFIX, m, rows);
  const keys = Object.keys(e).sort();
  assert.deepEqual(keys, [h1Key(H1_BIN_PERP_PREFIX, m), `${h1Key(H1_BIN_PERP_PREFIX, m)}:1`, `${h1Key(H1_BIN_PERP_PREFIX, m)}:2`]);
  assert.ok(keys.every((k) => k >= h1Key(H1_BIN_PERP_PREFIX, m) && k < h1Key(H1_BIN_PERP_PREFIX, m + 60_000)), 'all inside the minute range');
  assert.equal(Object.values(e).reduce((n, v) => n + v.rows.length, 0), rows.length);
  assert.deepEqual(binanceTradeEntries(H1_BIN_SPOT_PREFIX, m, []), {});
});

await t('Binance live trades: the perp relay parse carries the trade time and aggregate id', () => {
  const got = [];
  const s = binancePerpSocket({ relayFetch: async () => ({}), slot: 'auto', onEvent: (e) => got.push(e), now: () => 0, setTimer: () => 0 });
  s.onText(JSON.stringify({ e: 'aggTrade', E: 1001, T: 1000, s: 'BTCUSDT', a: 555, p: '92000.1', q: '0.003', m: true }), 1010);
  assert.equal(got[0].kind, 'perpTrade');
  assert.equal(got[0].tradeTs, 1000);
  assert.equal(got[0].id, 555);
  assert.equal(got[0].side, 'SELL');
});

await t('Binance live trades: archived hourly as venue=binance trades, spot BTCUSDT and perp BTCUSDT-PERP, on its own progress', async () => {
  const hour = Date.parse('2026-12-04T10:00:00Z');
  const store = new Map();
  for (let i = 0; i < 60; i++) {
    const m = hour + i * 60_000;
    Object.assign(store, {});
    for (const [k, v] of Object.entries(binanceTradeEntries(H1_BIN_SPOT_PREFIX, m, [[m + 1, m + 30, 92000, 0.01, 1, 1000 + i]]))) store.set(k, v);
    for (const [k, v] of Object.entries(binanceTradeEntries(H1_BIN_PERP_PREFIX, m, i === 5 ? Array.from({ length: BIN_TRADES_PER_KEY + 3 }, (_, j) => [m + j, m + j + 20, 91990, 0.002, -1, j]) : [[m + 2, m + 25, 91990, 0.002, -1, i]]))) store.set(k, v);
  }
  const reads = [];
  const readRange = async (prefix, from, to) => {
    assert.ok(BINANCE_LIVE_PREFIXES.includes(prefix));
    reads.push(to - from);
    return [...store.entries()].filter(([k]) => k.startsWith(prefix) && k >= h1Key(prefix, from) && k < h1Key(prefix, to)).sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const bucket = new FakeBucket();
  const env = { H1_BINANCE_TRADES: 'on', MARKET: 'BTC-USD-PERP', ARCHIVE: bucket };
  assert.ok(SOURCES.includes(binanceLiveSource));
  assert.equal(binanceLiveSource.enabled({}), false, 'off unless H1_BINANCE_TRADES = "on"');
  assert.equal(binanceLiveSource.market(env), 'BTCUSDT');
  assert.equal(binanceLiveSource.keepHours(env), 48);
  const rec = await archiveHour({ bucket, source: binanceLiveSource, market: 'BTCUSDT', hour, env, readRange, now: hour + 2 * 3_600_000, version: 'x' });
  assert.ok(reads.every((ms) => ms <= 10 * 60_000), 'read 10 minutes at a time');
  assert.equal(rec.files['spot-trades'].key, 'v1/venue=binance/market=BTCUSDT/dataset=trades/date=2026-12-04/binance_BTCUSDT_trades_2026-12-04_10h.csv.gz');
  assert.equal(rec.files['perp-trades'].key, 'v1/venue=binance/market=BTCUSDT-PERP/dataset=trades/date=2026-12-04/binance_BTCUSDT-PERP_trades_2026-12-04_10h.csv.gz');
  assert.equal(rec.files['spot-trades'].minutes, 60);
  assert.equal(rec.files['perp-trades'].minutes, 60, 'the extra key of the busy minute is not counted as a minute');
  assert.equal(rec.spotTrades, 60);
  assert.equal(rec.perpTrades, 59 + BIN_TRADES_PER_KEY + 3);
  const sp = (await gunzip((await bucket.get(rec.files['spot-trades'].key)).bytes)).trim().split('\n');
  assert.equal(sp[0], TRADES.join(','));
  assert.equal(sp[1], `binance,BTCUSDT,${hour + 1},${hour + 30},92000,0.01,1,,1000`);
  assert.ok(await bucket.get('v1/_index/source=binance-live/market=BTCUSDT/date=2026-12-04/10h.json'), 'own progress file');
});

await t('Binance perp best bid/ask (PR #190): kept per relay message (symbol only, off unless asked), archived as venue=binance BTCUSDT-PERP dataset=bbo', async () => {
  const f = new Feed({ market: 'BTC-USD-PERP', binanceSymbol: 'BTCUSDT' });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 1, ask: 2, bidSize: 3, askSize: 4, exchTs: 5, at: 6 });
  assert.equal(f.drainBinanceTrades(), null, 'off by default');
  f.recordBinanceTrades();
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 92000.1, ask: 92000.2, bidSize: 3.5, askSize: 0.2, exchTs: 1000, at: 1030 });
  f.onBinance({ kind: 'perpBbo', symbol: 'ETHUSDT', bid: 3, ask: 4, bidSize: 1, askSize: 1, exchTs: 1000, at: 1030 });
  const d = f.drainBinanceTrades();
  assert.deepEqual(d.perpBbo, [[1000, 1030, 92000.1, 92000.2, 3.5, 0.2]]);
  assert.equal(f.binancePerp.bid, 92000.1, 'the price itself still used as before');
  assert.deepEqual(f.drainBinanceTrades().perpBbo, [], 'drained');
  assert.ok(BINANCE_LIVE_PREFIXES.includes(H1_BIN_PERP_BBO_PREFIX), 'read by the archive (and allowed by /archive/read)');
  const hour = Date.parse('2026-12-09T10:00:00Z');
  const store = new Map();
  for (let i = 0; i < 60; i++) {
    const m = hour + i * 60_000;
    for (const [k, v] of Object.entries(binanceTradeEntries(H1_BIN_PERP_BBO_PREFIX, m, [[m + 1, m + 20, 92000.1, 92000.2, 3.5, 0.2], [m + 11, m + 30, 92000, 92000.2, 1, 0.4]], HL_BBO_COLS))) store.set(k, v);
  }
  const readRange = async (prefix, from, to) => [...store.entries()].filter(([k]) => k.startsWith(prefix) && k >= h1Key(prefix, from) && k < h1Key(prefix, to)).sort(([a], [b]) => (a < b ? -1 : 1));
  const bucket = new FakeBucket();
  const rec = await archiveHour({ bucket, source: binanceLiveSource, market: 'BTCUSDT', hour, env: { H1_BINANCE_TRADES: 'on' }, readRange, now: hour + 2 * 3_600_000, version: 'x' });
  assert.equal(rec.files['perp-bbo'].key, 'v1/venue=binance/market=BTCUSDT-PERP/dataset=bbo/date=2026-12-09/binance_BTCUSDT-PERP_bbo_2026-12-09_10h.csv.gz');
  assert.equal(rec.files['perp-bbo'].minutes, 60);
  assert.equal(rec.perpBboChanges, 120);
  const lines = (await gunzip((await bucket.get(rec.files['perp-bbo'].key)).bytes)).trim().split('\n');
  assert.equal(lines[0], BBO.join(','));
  assert.equal(lines[1], `binance,BTCUSDT-PERP,${hour + 1},${hour + 20},92000.1,92000.2,3.5,0.2`);
});

await t('Venue clocks (PR #195): NTP-style offset from the shortest round trip; delay = age + offset', async () => {
  // Venue clock 30 ms ahead of ours: sent at 0, it reads 30 + one-way 5 = 35, we get it back at 10.
  const o = bestOffset([{ t0: 0, t1: 40, server: 50 }, { t0: 100, t1: 110, server: 135 }, { t0: 0, t1: 0, server: null }]);
  assert.deepEqual(o, { offsetMs: 30, errMs: 5, rttMs: 10 });
  assert.equal(bestOffset([]), null);
  let clock = 1000;
  const now = () => clock;
  const m = await measure(async () => { clock += 4; const v = clock - 27; clock += 4; return v; }, now, 3);
  assert.deepEqual(m, { offsetMs: -27, errMs: 4, rttMs: 8 });
  assert.equal(await measure(async () => { throw new Error('down'); }, now), null, 'every try failed: no guess');
  const st = new StampCounter();
  st.see('binance', 5); st.see('binance', 5); st.see('paradex', 5); st.see('binance', 6);
  assert.equal(st.take('binance'), 33.3); assert.equal(st.take('paradex'), 100); assert.equal(st.take('binance'), null, 'reset after take');
  const rows = [];
  const cw = new ClockWatch({ readers: { binance: async () => clock - 27, paradex: async () => { throw new Error('x'); } }, ages: () => ({ binance: -25, paradex: 36, hyperliquid: 210 }),
    stamps: st, keep: (r) => rows.push(r), now });
  st.see('hyperliquid', 9); st.see('hyperliquid', 9);
  await cw.maybeRun(clock);
  assert.equal(cw.maybeRun(clock + 1000), null, 'at most once a minute');
  const by = Object.fromEntries(rows.map((r) => [r[0], Object.fromEntries(CLOCK_COLS.map((c, i) => [c, r[i]]))]));
  assert.equal(by.binance.offsetMs, -27); assert.equal(by.binance.delayMs, -52, 'age -25 + offset -27');
  assert.equal(by.paradex.offsetMs, null, 'a failed read leaves the offset empty'); assert.equal(by.paradex.ageMs, 36);
  assert.equal(by.hyperliquid.offsetMs, null); assert.equal(by.hyperliquid.sameStampPct, 50);
  // Readers: Binance only through a named relay slot (never "auto"), Paradex straight.
  assert.equal(clockReaders({ relayFetch: async () => ({}), slot: 'auto' }).binance, undefined);
  const seen = [];
  const rd = clockReaders({ relayFetch: async (u) => { seen.push(u); return new Response(JSON.stringify({ serverTime: 123 }), { status: 200 }); }, slot: 'small-0',
    fetchFn: async (u) => { seen.push(u); return new Response(JSON.stringify({ server_time: 456 }), { status: 200 }); } });
  assert.equal(await rd.binance(), 123); assert.equal(await rd.paradex(), 456);
  assert.match(seen[0], /\/rest\/fapi\/v1\/time\?slot=small-0/); assert.match(seen[1], /\/system\/time$/);
});

await t('Venue clocks: the feed counts burst stamps and keeps clock rows; saved under h1k:; archived as dataset=clock per venue', async () => {
  const f = new Feed({ market: 'BTC-USD-PERP', binanceSymbol: 'BTCUSDT' });
  f.recordVenues();
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 1, ask: 2, bidSize: 1, askSize: 1, exchTs: 100, at: 90 });
  f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: 1, ask: 2, bidSize: 1, askSize: 2, exchTs: 101, at: 90 });
  assert.equal(f.stamps.take('binance'), 50);
  f.keepClock(['binance', 5, -27, 4, 8, -25, -52, 50]);
  const v = f.drainVenues();
  assert.equal(v.clock.length, 1);
  assert.ok(VENUE_PREFIXES.includes(H1_CLOCK_PREFIX), 'kept and cleaned like the other venue rows, readable by the archive');
  const hour = Date.parse('2026-12-09T13:00:00Z');
  const store = new Map();
  for (let i = 0; i < 60; i++) {
    const mm = hour + i * 60_000;
    const e = venueEntries(mm, { hlBbo: [], hlTrades: [], ctx: [], clock: [['binance', mm + 5, -27.5, 4, 8, -25, -52.5, 2], ['paradex', mm + 5, 1, 3, 6, 36, 37, 0], ['hyperliquid', mm + 5, null, null, null, 210, null, 10]] });
    for (const [k, val] of Object.entries(e)) store.set(k, val);
  }
  const readRange = async (prefix, from, to) => [...store.entries()].filter(([k]) => k.startsWith(prefix) && k >= h1Key(prefix, from) && k < h1Key(prefix, to));
  assert.ok(SOURCES.includes(clockSource));
  const bucket = new FakeBucket();
  const env = { H1_FEED: 'on', MARKET: 'BTC-USD-PERP' };
  const rec = await archiveHour({ bucket, source: clockSource, market: 'BTC-USD-PERP', hour, env, readRange, now: hour + 2 * 3_600_000, version: 'x' });
  assert.equal(rec.files['binance-clock'].key, 'v1/venue=binance/market=BTCUSDT-PERP/dataset=clock/date=2026-12-09/binance_BTCUSDT-PERP_clock_2026-12-09_13h.csv.gz');
  assert.equal(rec.files['paradex-clock'].minutes, 60);
  const lines = (await gunzip((await bucket.get(rec.files['hyperliquid-clock'].key)).bytes)).trim().split('\n');
  assert.equal(lines[0], CLOCK.join(','));
  assert.equal(lines[1], `hyperliquid,BTC-PERP,${hour + 5},,,,210,,10`);
  const b = (await gunzip((await bucket.get(rec.files['binance-clock'].key)).bytes)).trim().split('\n');
  assert.equal(b[1], `binance,BTCUSDT-PERP,${hour + 5},-27.5,4,8,-25,-52.5,2`);
});

// PR #240: storage lists a busy minute's parts as text (:1, :10, :2); the files must still be in time order.
await t('A minute saved in more than ten parts is archived in time order, from the desk and from the engine', async () => {
  const hour = Date.parse('2026-12-04T10:00:00Z'), n = BIN_TRADES_PER_KEY * 12 + 5;
  const store = new Map();
  for (let i = 0; i < 60; i++) {
    const m = hour + i * 60_000, count = i === 5 ? n : 1;
    const trades = Array.from({ length: count }, (_, j) => [m + j, m + j + 20, 91990, 0.002, -1, i * 1_000_000 + j]);
    const quotes = Array.from({ length: count }, (_, j) => [m + j, m + j + 20, 1, 2, 3, 4]);
    for (const [k, v] of Object.entries({ ...binanceTradeEntries(H1_BIN_SPOT_PREFIX, m, trades), ...binanceTradeEntries(H1_BIN_PERP_PREFIX, m, trades), ...binanceTradeEntries(H1_BIN_PERP_BBO_PREFIX, m, quotes, HL_BBO_COLS) })) store.set(k, v);
  }
  // As Durable Object storage lists it: keys in text order.
  const list = async (prefix, from, to) => [...store.entries()].filter(([k]) => k.startsWith(prefix) && k >= h1Key(prefix, from) && k < h1Key(prefix, to)).sort(([a], [b]) => (a < b ? -1 : 1));
  const prefixes = [H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, H1_BIN_PERP_BBO_PREFIX];
  const desk = { coverage: async () => ({ prefixes: Object.fromEntries(prefixes.map((p) => [p, hour])), newest: hour + 3 * H }),
    list: async ({ prefix, start, end }) => list(prefix, Number(start.slice(prefix.length)), Number(end.slice(prefix.length))) };
  for (const [where, readRange] of [['desk', deskRangeReader({ desk, engineRead: async () => { throw new Error('not the engine'); } })], ['engine', deskRangeReader({ desk: null, engineRead: list })]]) {
    const bucket = new FakeBucket();
    const rec = await archiveHour({ bucket, source: binanceLiveSource, market: 'BTCUSDT', hour, env: { H1_BINANCE_TRADES: 'on' }, readRange, now: hour + 2 * H, version: 'x' });
    for (const name of ['spot-trades', 'perp-trades', 'perp-bbo']) {
      const text = await gunzip((await bucket.get(rec.files[name].key)).bytes);
      const ts = text.trim().split('\n').slice(1).map((l) => Number(l.split(',')[2]));
      assert.equal(ts.length, 59 + n, `${where} ${name}: every row kept`);
      assert.ok(ts.every((x, i) => !i || x >= ts[i - 1]), `${where} ${name}: in time order`);
      assert.equal(rec.files[name].minutes, 60);
    }
  }
});

await t('Part order: the order book (200 rows a part) and per-account keys; other keys stay in text order', async () => {
  const hour = Date.parse('2026-12-04T10:00:00Z');
  const rec = new DepthRecorder(), n = DEPTH_ROWS_PER_KEY * 11 + 1;
  for (let i = 0; i < n; i++) rec.onBook('api', { levels: (s) => [[s === 'BUY' ? 100 : 101, i + 1]], updatedAt: hour + i, seq: i }, hour + i);
  const items = Object.entries(rec.entries(hour, h1Key)).sort(([a], [b]) => (a < b ? -1 : 1));
  const read = deskRangeReader({ desk: null, engineRead: async (prefix, from) => (prefix === H1_DEPTH_PREFIX && from === hour ? items : []) });
  const out = await paradexBookSource.collect(hour, { readRange: read });
  assert.deepEqual(out['book-top15'].lines.map((l) => Number(l.split(',')[2])), Array.from({ length: n }, (_, i) => i));
  const a = h1Key('h1r:paradex:', hour), b = h1Key('h1r:paradex:', hour + 60_000);
  assert.deepEqual(inPartOrder([[a, 1], [`${a}:1`, 2], [`${a}:10`, 3], [`${a}:2`, 4], [b, 5]]).map(([k]) => k), [a, `${a}:1`, `${a}:2`, `${a}:10`, b]);
  assert.deepEqual(inPartOrder([]), []);
});

if (fails) { console.log(`\n${fails} archive test(s) FAILED`); process.exit(1); }
console.log('\nAll archive tests passed.');
