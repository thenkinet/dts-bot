// PR #114: the long-term archive (src/archive). A fake R2 bucket and a fake engine store; nothing touches the network.
import assert from 'node:assert/strict';
import { runArchive, archiveHour, hoursDue, filePath, indexPath, hourOfIndex, settingsSnapshot, archiveStatus, gzip, MAX_HOURS_PER_RUN } from '../src/archive/archive.js';
import { SOURCES } from '../src/archive/sources.js';
import { dtsSource, DTS_PREFIXES, minuteDatasets } from '../src/archive/source-dts.js';
import { TRADES } from '../src/archive/schemas.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { TRADE_COLS } from '../src/trades.js';
import { H1_SNAP_PREFIX, H1_TRADE_PREFIX, h1Key } from '../src/strategy.js';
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

const env = { MARKET: 'BTC-USD-PERP', H1_KEEP_DAYS: '7', SNAPSHOT_MS: '100', QUOTE_LEVELS: '5', QUOTE_EXIT_BPS: '6',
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
  assert.deepEqual(Object.keys(s).sort(), ['H1_KEEP_DAYS', 'MARKET', 'MAX_POSITION', 'QUOTE_EXIT_BPS', 'QUOTE_LEVELS', 'SNAPSHOT_MS']);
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
  const r1 = await runArchive({ bucket, sources: SOURCES, env: keepEnv, readRange: eng.readRange, now, version: 'PR #114' });
  assert.equal(r1[0].error, null);
  assert.equal(r1[0].saved.length, MAX_HOURS_PER_RUN);
  assert.equal(r1[0].saved[0].hour, Date.parse('2026-12-03T12:00:00Z'), 'the oldest kept hour comes first');
  assert.equal(r1[0].due, 24);
  let runs = 1;
  while ((await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: keepEnv, now })).length) {
    await runArchive({ bucket, sources: SOURCES, env: keepEnv, readRange: eng.readRange, now, version: 'PR #114' }); runs++;
  }
  assert.equal(runs, 6);
  const before = bucket.puts;
  const again = await runArchive({ bucket, sources: SOURCES, env: keepEnv, readRange: eng.readRange, now, version: 'PR #114' });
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
  const r = await runArchive({ bucket, sources: SOURCES, env: { ...env, H1_KEEP_DAYS: '1' }, readRange: flaky, now, version: 'x' });
  assert.match(r[0].error, /HTTP 500/);
  assert.equal(r[0].saved.length, 0);
  const due = await hoursDue({ bucket, source: dtsSource, market: 'BTC-USD-PERP', env: { ...env, H1_KEEP_DAYS: '1' }, now });
  assert.equal(due[0], Date.parse('2026-12-03T12:00:00Z'));
});

await t('/archive status: hours saved, still to save, incomplete hours, last hour size; says so when no bucket', async () => {
  assert.match(await archiveStatus({ bucket: null, sources: SOURCES, env }), /not connected/);
  const end = Date.parse('2026-12-04T12:00:00Z');
  const skip = new Set(Array.from({ length: 20 }, (_, i) => end - H + i * 60_000));   // 11h: 20 minutes missing
  const eng = fakeEngine({ end, hours: 2, skipMinutes: skip });
  const bucket = new FakeBucket();
  const e1 = { ...env, H1_KEEP_DAYS: '1' };
  const now = end + 5 * 60_000;
  for (let i = 0; i < 7; i++) await runArchive({ bucket, sources: SOURCES, env: e1, readRange: eng.readRange, now, version: 'x' });
  const text = await archiveStatus({ bucket, sources: SOURCES, env: e1, now });
  assert.match(text, /24 hours saved, 2026-12-03 12h to 2026-12-04 11h UTC/);
  assert.match(text, /To save: 0 hours/);
  assert.match(text, /Incomplete hours \(100 ms rows under 95%\): 23, latest 2026-12-04 11h UTC/);   // 22 empty hours + the gappy 11h
  assert.match(text, /100 ms rows 66\.7% complete/);
});

await t('sources: each has the shared shape (id, kind, keepHours, collect); ids are unique', () => {
  const ids = new Set();
  for (const s of SOURCES) {
    assert.equal(typeof s.id, 'string'); assert.ok(!ids.has(s.id)); ids.add(s.id);
    assert.ok(['recorder', 'history'].includes(s.kind));
    assert.equal(typeof s.keepHours, 'function'); assert.equal(typeof s.collect, 'function');
  }
});

await t('gzip round trip', async () => {
  assert.equal(await gunzip(await gzip('a,b\n1,2\n')), 'a,b\n1,2\n');
});

if (fails) { console.log(`\n${fails} archive test(s) FAILED`); process.exit(1); }
console.log('\nAll archive tests passed.');
