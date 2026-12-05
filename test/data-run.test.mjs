// data-run.test.mjs (PR #125): the shared job runner's settings and checks, and where the archive reads.
import assert from 'node:assert/strict';
import { jobSettings, JOB_PREFIXES, ROWS_PREFIX, TRADES_PREFIX, deskCovers, minuteReader } from '../src/data-run.js';
import { deskRangeReader } from '../src/archive/desk-read.js';
import { H1_SNAP_PREFIX, H1_TRADE_PREFIX } from '../src/recorder.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

await t('the job prefixes are the recorder\'s', () => {
  assert.equal(ROWS_PREFIX, H1_SNAP_PREFIX);
  assert.equal(TRADES_PREFIX, H1_TRADE_PREFIX);
  assert.deepEqual(JOB_PREFIXES, [H1_SNAP_PREFIX, H1_TRADE_PREFIX]);
});
await t('jobSettings: the quoting and flow settings, never a secret or a binding', () => {
  const s = jobSettings({ QUOTE_LEVELS: '3', QUOTING: 'shadow', FLOW_BARS: 'time', MAX_POSITION: '0.002', ORDER_SIZE: '0.001', MARKET: 'BTC-USD-PERP',
    PARADEX_PRIVATE_KEY: 'x', TELEGRAM_BOT_TOKEN: 'y', TELEGRAM_CHAT_ID: '1', SIGNAL_SECRET: 'z', QUOTE_SECRET_THING: 'no', ENGINE: {}, QUOTE_OBJ: {} });
  assert.deepEqual(s, { FLOW_BARS: 'time', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', ORDER_SIZE: '0.001', QUOTE_LEVELS: '3', QUOTING: 'shadow' });
});
await t('minuteReader reads a storage Map or [key, value] pairs alike', async () => {
  const pairs = [['h1s:000000000001000', 'a']];
  assert.deepEqual(await minuteReader(async () => new Map(pairs))('rows', 0, 2000), ['a']);
  assert.deepEqual(await minuteReader(async () => pairs)('rows', 0, 2000), ['a']);
  let asked; await minuteReader(async (o) => { asked = o; return []; })('trades', 60_000, 120_000);
  assert.deepEqual(asked, { prefix: 'h1t:', start: 'h1t:000000000060000', end: 'h1t:000000000120000' });
});
await t('deskCovers: no coverage = no', () => {
  assert.equal(deskCovers(null, ['h1s:'], 0), false);
  assert.equal(deskCovers({ prefixes: {} }, ['h1s:'], 0), false);
});
await t('archive reads an hour from the desk when it holds it, else from the engine; a failing desk = engine for the run', async () => {
  const H = 3_600_000;
  const asked = [];
  let fail = false, covCalls = 0;
  const desk = {
    coverage: async () => { covCalls++; if (fail) throw new Error('down'); return { prefixes: { 'h1s:': 10 * H }, newest: 12 * H }; },
    list: async (o) => { asked.push(['desk', o.prefix, o.start]); return [['k', 'desk']]; },
  };
  const engineRead = async (p, a) => { asked.push(['engine', p, a]); return [['k', 'engine']]; };
  const read = deskRangeReader({ desk, engineRead });
  assert.deepEqual(await read('h1s:', 10 * H, 11 * H), [['k', 'desk']]);
  assert.deepEqual(asked[0], ['desk', 'h1s:', 'h1s:000000036000000']);
  assert.deepEqual(await read('h1s:', 9 * H, 10 * H), [['k', 'engine']], 'before the copy started');
  assert.deepEqual(await read('h1s:', 12 * H, 13 * H), [['k', 'engine']], 'not complete in the desk yet');
  assert.deepEqual(await read('mw:', 10 * H, 11 * H), [['k', 'engine']], 'a prefix the desk does not get');
  assert.equal(covCalls, 1, 'coverage read once per run');
  assert.deepEqual(read.counts, { desk: 1, engine: 3 });
  fail = true; const logs = [];
  const r2 = deskRangeReader({ desk, engineRead, log: (e) => logs.push(e.event) });
  assert.deepEqual(await r2('h1s:', 10 * H, 11 * H), [['k', 'engine']]);
  assert.deepEqual(logs, ['archive.desk_read_failed']);
  assert.deepEqual(await deskRangeReader({ desk: null, engineRead })('h1s:', 10 * H, 11 * H), [['k', 'engine']]);
});
await t('PR #128: HubViewer never waits, skips beyond 8 in flight, leaves when nobody watches or after 3 failures', async () => {
  const { HubViewer, MAX_PENDING } = await import('../src/hub-viewer.js');
  const waits = [];
  let dropped = 0;
  const v = new HubViewer({ send: () => new Promise((r) => waits.push(r)), drop: () => { dropped++; }, log: () => {} });
  for (let i = 0; i < MAX_PENDING + 3; i++) v.send('f');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(v.pending, MAX_PENDING); assert.equal(v.skipped, 3);
  waits.forEach((r) => r(2)); await new Promise((r) => setTimeout(r, 0));
  assert.equal(v.pending, 0); assert.equal(dropped, 0);
  const v0 = new HubViewer({ send: async () => 0, drop: () => { dropped++; }, log: () => {} });
  v0.send('f'); await new Promise((r) => setTimeout(r, 0));
  assert.equal(dropped, 1); assert.equal(v0.gone, true);
  v0.send('f'); assert.equal(v0.pending, 0, 'gone: sends nothing');
  const vf = new HubViewer({ send: async () => { throw new Error('down'); }, drop: () => { dropped++; }, log: () => {} });
  vf.send('a'); vf.send('b'); await new Promise((r) => setTimeout(r, 0));
  assert.equal(dropped, 1, 'two failures: still trying');
  vf.send('c'); await new Promise((r) => setTimeout(r, 0));
  assert.equal(dropped, 2);
});
await t('PR #128: chartReads names every prefix the views read, from a little before the window', async () => {
  const { chartReads, TF_WINDOW } = await import('../src/dashboard.js');
  const now = 1_796_000_000_000;
  const r = chartReads({ book: 'rpi', from: String(now - 3_600_000), to: String(now) }, now);
  assert.deepEqual(r.prefixes, ['h1s:', 'h1qr:', 'h1mr:', 'h1m:']);
  assert.ok(r.from <= now - 3_600_000 - 60_000);
  assert.ok(chartReads({ tf: '1h' }, now).from <= now - TF_WINDOW['1h']);
});
if (fails) { console.log(`${fails} failed`); process.exit(1); }
