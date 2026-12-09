// PR #194: the daily feed audit (src/archive/feed-audit.js). A fake R2 bucket and fake venue answers; no network.
import assert from 'node:assert/strict';
import { feedAuditStep, auditKey, binanceHour, idGaps, klineVolumeByHour, summaryText, holesOf, PARTS } from '../src/archive/feed-audit.js';
import { filePath, gzip, DAY } from '../src/archive/archive.js';
import { TRADES } from '../src/archive/schemas.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
globalThis.fetch = () => { throw new Error('network used in a feed audit test'); };
const H = 3_600_000;

class FakeBucket {
  constructor() { this.objects = new Map(); }
  async put(key, body) { this.objects.set(key, typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body)); }
  async get(key) {
    const b = this.objects.get(key);
    if (!b) return null;
    return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), json: async () => JSON.parse(new TextDecoder().decode(b)), text: async () => new TextDecoder().decode(b) };
  }
}
async function gunzip(bytes) {
  const ds = new DecompressionStream('gzip'); const out = new Response(ds.readable).text();
  const w = ds.writable.getWriter(); await w.write(bytes); await w.close(); return out;
}
const csv = (rows) => gzip(`${TRADES.join(',')}\n${rows.map((r) => r.join(',')).join('\n')}\n`);

const DAY0 = Date.parse('2026-12-08T00:00:00Z');
const NOW = DAY0 + DAY + 6 * H + 15 * 60_000;   // 9 Dec 06:15 UTC

// Paradex: 5 trades in the venue's history (hours 1 and 15), we heard 4 (one at 15h missed).
async function seedParadex(b) {
  const pt = (h, s, price, size, side) => DAY0 + h * H + s * 1000;
  const hist = [[1, 5, 47000.5, 0.001, 1], [1, 9, 47001, 0.002, -1], [15, 1, 47100, 0.003, 1], [15, 2, 47100, 0.004, 1], [15, 3, 47101, 0.0005, -1]]
    .map(([h, s, p, z, d], i) => ['paradex', 'BTC-USD-PERP', pt(h, s), '', p, z, d, '', `id${i}`]);
  await b.put(filePath({ venue: 'paradex', market: 'BTC-USD-PERP', dataset: 'trades-history', hour: DAY0, step: DAY }), await csv(hist));
  const live1 = hist.slice(0, 2).map((r) => [...r.slice(0, 3), Number(r[2]) + 40, ...r.slice(4, 7), 0, '']);
  const live15 = [hist[2], hist[4]].map((r) => [...r.slice(0, 3), Number(r[2]) + 60, ...r.slice(4, 7), 0, '']);
  await b.put(filePath({ venue: 'paradex', market: 'BTC-USD-PERP', dataset: 'trades', hour: DAY0 + H }), await csv(live1));
  await b.put(filePath({ venue: 'paradex', market: 'BTC-USD-PERP', dataset: 'trades', hour: DAY0 + 15 * H }), await csv(live15));
}
// Binance: every hour 3 trades of size 1 (ids consecutive), except 15h where ids 2 numbers are missing and volume is half.
async function seedBinance(b, market) {
  let id = 1000;
  for (let h = 0; h < 24; h++) {
    const rows = [];
    for (let k = 0; k < 3; k++) { if (h === 15 && k === 1) id += 2; rows.push(['binance', market, DAY0 + h * H + k, DAY0 + h * H + k + 20, 46000, h === 15 ? 0.5 : 1, 1, '', id++]); }
    await b.put(filePath({ venue: 'binance', market, dataset: 'trades', hour: DAY0 + h * H }), await csv(rows));
  }
}
const klines = () => Array.from({ length: 1440 }, (_, m) => [DAY0 + m * 60_000, '1', '1', '1', '1', String(3 / 60)]);   // 3 per hour
const hlCandles = () => Array.from({ length: 1440 }, (_, m) => ({ t: DAY0 + m * 60_000, n: m % 60 === 0 ? 2 : 0, v: m % 60 === 0 ? '0.02' : '0' }));
async function seedHl(b) {
  for (let h = 0; h < 24; h++) {
    if (h === 7) continue;   // an hour we never saved
    await b.put(filePath({ venue: 'hyperliquid', market: 'BTC-PERP', dataset: 'trades', hour: DAY0 + h * H }),
      await csv([['hyperliquid', 'BTC-PERP', DAY0 + h * H, DAY0 + h * H + 800, 46000, 0.01, 1, '', 1], ['hyperliquid', 'BTC-PERP', DAY0 + h * H + 1, DAY0 + h * H + 900, 46000, 0.01, -1, '', 2]]));
  }
}
function fakeFetch(calls) {
  return async (url, init) => {
    calls.push(String(url));
    if (String(url).startsWith('https://api-gcp.binance.com/api/v3/klines')) {
      const start = Number(new URL(url).searchParams.get('startTime'));
      const rows = klines().filter((k) => k[0] >= start).slice(0, 1000);
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (String(url) === 'https://api.hyperliquid.xyz/info') {
      assert.equal(JSON.parse(init.body).type, 'candleSnapshot');
      return new Response(JSON.stringify(hlCandles()), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  };
}
const relay = (calls) => async (url) => {
  calls.push(String(url));
  assert.ok(String(url).startsWith('https://dts-probe/rest/fapi/v1/klines?'));
  assert.equal(new URL(url).searchParams.get('slot'), 'small-0');
  return new Response(JSON.stringify(klines()), { status: 200 });
};

await t('binance hour: size and ids by comma scan; gaps and duplicates', async () => {
  const text = `${TRADES.join(',')}\nbinance,X,1,2,100,0.5,1,,7\nbinance,X,1,2,100,0.25,-1,,10\nbinance,X,1,2,100,0.25,-1,,10\n`;
  const h = binanceHour(text);
  assert.equal(h.n, 3); assert.equal(h.vol, 1);
  assert.deepEqual([...h.ids], [7, 10, 10]);
  assert.deepEqual(idGaps(h.ids), { missing: 2, dup: 1 });
  assert.equal(klineVolumeByHour([[DAY0 + 5 * H, 0, 0, 0, 0, '2'], [DAY0 - 1, 0, 0, 0, 0, '9']], DAY0)[5], 2);
});

await t('before 06:00 UTC: waits; FEED_AUDIT off: nothing', async () => {
  const b = new FakeBucket();
  assert.equal((await feedAuditStep({ bucket: b, now: DAY0 + DAY + 5 * H })).did, 'wait');
  assert.equal((await feedAuditStep({ bucket: b, env: { FEED_AUDIT: 'off' }, now: NOW })).did, 'off');
});

await t('waits for the Paradex history of the day', async () => {
  const b = new FakeBucket();
  const r = await feedAuditStep({ bucket: b, now: NOW, fetchFn: fakeFetch([]) });
  assert.equal(r.did, 'wait'); assert.equal(r.part, 'paradex');
  assert.equal(b.objects.size, 0);
});

await t('full day: one part per run, then the summary and one alert', async () => {
  const b = new FakeBucket();
  await seedParadex(b); await seedBinance(b, 'BTCUSDT-PERP'); await seedBinance(b, 'BTCUSDT'); await seedHl(b);
  const calls = [], alerts = [];
  const step = () => feedAuditStep({ bucket: b, env: { PERP_RELAY_SLOT: 'small-0' }, now: NOW, fetchFn: fakeFetch(calls), relayFetch: relay(calls), alert: async (l, x) => alerts.push([l, x]) });
  const did = [];
  for (let i = 0; i < 6; i++) did.push((await step()).did);
  assert.deepEqual(did, ['part', 'part', 'part', 'part', 'summary', 'done']);
  const part = async (p) => JSON.parse(new TextDecoder().decode(b.objects.get(auditKey(DAY0, p))));
  const px = await part('paradex');
  assert.equal(px.venueCount, 5); assert.equal(px.ourCount, 4); assert.equal(px.missing, 1); assert.equal(px.extra, 0);
  assert.equal(px.hours[15].missing, 1); assert.equal(px.filled, 1);
  assert.equal(px.arrivalMs.p50, 60);
  const filled = await gunzip(b.objects.get(filePath({ venue: 'paradex', market: 'BTC-USD-PERP', dataset: 'trades-filled', hour: DAY0, step: DAY })));
  assert.match(filled, /^venue,market,t,at,price,size,side,rpi,id\nparadex,BTC-USD-PERP,\d+,,47100,0.004,1,,id3\n$/);
  const perp = await part('binance-perp');
  assert.equal(perp.missing, 2); assert.equal(perp.hours[15].missing, 2); assert.equal(perp.hours[15].volumePct, 50); assert.equal(perp.hours[14].volumePct, 100);
  assert.equal((await part('binance-spot')).missing, 2);
  const hl = await part('hyperliquid');
  assert.equal(hl.hours[7].ours, 0); assert.equal(hl.hours[7].volumePct, 0); assert.equal(hl.hours[8].countPct, 100);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][0], 'warning');
  assert.match(alerts[0][1], /Feed audit 2026-12-08/);
  assert.match(alerts[0][1], /Paradex trades: 4 of 5 trades \(80%\), 1 missing/);
  assert.match(alerts[0][1], /Binance perp: .*2 missing trade numbers/);
  assert.match(alerts[0][1], /Hyperliquid: .*\n  holes: 07h not saved/);
  assert.match(alerts[0][1], /4 hour\(s\) with a hole/);
  assert.ok(calls.some((u) => u.includes('/fapi/v1/klines')));
  assert.equal(calls.filter((u) => u.includes('api-gcp')).length, 2);   // 1,440 spot candles = 2 pages of 1,000
  assert.ok(b.objects.has('lookups/feedaudit/latest.txt'));
});

await t('a venue not answering: retried before 12:00 UTC, then saved as "could not check"', async () => {
  const b = new FakeBucket();
  await seedParadex(b);
  const bad = async () => new Response('busy', { status: 503 });
  const env = { H1_HYPERLIQUID: 'off' };
  assert.equal((await feedAuditStep({ bucket: b, env, now: NOW, fetchFn: bad })).did, 'part');            // paradex needs no fetch
  assert.equal((await feedAuditStep({ bucket: b, env, now: NOW, fetchFn: bad })).did, 'retry');           // perp: no relay
  const later = DAY0 + DAY + 12 * H + 15 * 60_000;
  assert.equal((await feedAuditStep({ bucket: b, env, now: later, fetchFn: bad })).did, 'part');
  assert.equal((await feedAuditStep({ bucket: b, env, now: later, fetchFn: bad })).did, 'part');
  assert.equal((await feedAuditStep({ bucket: b, env, now: later, fetchFn: bad })).did, 'part');           // hyperliquid off: skipped
  const alerts = [];
  assert.equal((await feedAuditStep({ bucket: b, env, now: later, fetchFn: bad, alert: async (l, x) => alerts.push(x) })).did, 'summary');
  assert.match(alerts[0], /Binance perp: could not check \(no relay/);
  assert.match(alerts[0], /Binance spot: could not check \(Binance spot klines HTTP 503\)/);
  assert.match(alerts[0], /Hyperliquid: skipped/);
});

await t('summary: no holes = INFO', async () => {
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, volumePct: 100, file: true }));
  const parts = { paradex: { venueCount: 10, ourCount: 10, missing: 0, extra: 0, hours }, 'binance-perp': { volumePct: 100, missing: 0, hours },
    'binance-spot': { volumePct: 100, missing: 0, hours }, hyperliquid: { countPct: 100, volumePct: 100, hours } };
  const s = summaryText(DAY0, parts);
  assert.equal(s.level, 'info'); assert.equal(s.holes, 0); assert.match(s.text, /No holes\./);
  assert.equal(holesOf({ hours: [{ h: 1, volumePct: 102, file: true }] }).length, 1);   // more than the venue counts too
  assert.equal(PARTS.length, 4);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
console.log('feed audit: all passed');
