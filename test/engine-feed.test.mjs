// The Engine's /feed route and the Worker's /feed and Telegram /feed. Network is mocked.
import assert from 'node:assert/strict';
const { default: worker, Engine, describeVersions } = await import('../src/worker.js');
const { VERSION } = await import('../src/version.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// Every outbound fetch answers 503 (no WebSocket), so the sockets just wait to retry.
// Like Cloudflare, fetch and the timers refuse to run as a method of another object
// ("Illegal invocation"): the bug PR #24 shipped, which Node alone does not catch.
const strict = (name, fn) => function (...a) {
  if (this !== undefined && this !== globalThis) throw new TypeError(`Illegal invocation: ${name} called with incorrect \`this\` reference`);
  return fn(...a);
};
const calls = [];
const illegal = [];
globalThis.fetch = strict('fetch', async (url, init = {}) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return new Response('{}', { status: 503 }); });
for (const k of ['setTimeout', 'setInterval', 'clearInterval']) {
  const real = globalThis[k];
  globalThis[k] = function (...a) { try { return strict(k, real).apply(this, a); } catch (e) { illegal.push(e.message); throw e; } };
}

function fakeStorage() {
  const m = new Map(); let alarm = null;
  return {
    m,
    get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '', start, end } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix) && (start == null || k >= start) && (end == null || k < end)).sort()),
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; },
  };
}
const env = (extra = {}) => ({ PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later', ...extra });

await t('Engine /h1/export: saved 100 ms rows (or trades) of the last hours as CSV', async () => {
  const storage = fakeStorage(), now = Date.now(), m0 = now - (now % 60_000);
  const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
  storage.m.set(key('h1s:', m0 - 3 * 3_600_000), { cols: ['t', 'bid'], rows: [[1, 1]] });          // too old for 1 h
  storage.m.set(key('h1s:', m0 - 60_000), { cols: ['t', 'bid'], rows: [[2, 100], [3, 101]] });
  storage.m.set(key('h1s:', m0), { cols: ['t', 'bid'], rows: [[4, 102]] });
  storage.m.set(key('h1t:', m0), { cols: ['t', 'at', 'price', 'size', 'side'], rows: [[4, 5, 100.5, 0.01, 1]] });
  const e = new Engine({ storage, id: { toString: () => 'x' } }, env());
  const r = await e.fetch(new Request('https://engine/h1/export?hours=1'));
  assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(r.headers.get('x-minutes'), '2');
  const lines = (await r.text()).trim().split('\n');
  assert.equal(lines.length, 4, 'header + 3 rows from the last hour');
  assert.deepEqual(lines.slice(1).map((l) => l.split(',').slice(0, 2).join(',')), ['2,100', '3,101', '4,102']);
  const tr = await (await e.fetch(new Request('https://engine/h1/export?hours=1&trades=1'))).text();
  assert.equal(tr, 't,at,price,size,side,rpi\n4,5,100.5,0.01,1,\n');
  const r3 = await e.fetch(new Request('https://engine/h1/export?hours=5'));
  assert.equal(r3.headers.get('x-minutes'), '2', 'capped at 2 hours per call');
});

await t('Engine /archive/read (PR #114): one archived prefix, at most 1 h, saved minutes as [key, value]', async () => {
  const storage = fakeStorage(), m0 = 1_800_000_000_000 - (1_800_000_000_000 % 3_600_000);
  const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
  storage.m.set(key('h1t:', m0), { rows: [[1]] });
  storage.m.set(key('h1t:', m0 + 3_600_000), { rows: [[2]] });   // the next hour: not included
  storage.m.set('halted', true);
  const e = new Engine({ storage, id: { toString: () => 'x' } }, env());
  const r = await (await e.fetch(new Request(`https://engine/archive/read?prefix=h1t:&from=${m0}&to=${m0 + 3_600_000}`))).json();
  assert.deepEqual(r, [[key('h1t:', m0), { rows: [[1]] }]]);
  assert.equal((await e.fetch(new Request(`https://engine/archive/read?prefix=halt&from=${m0}&to=${m0 + 60_000}`))).status, 400, 'control keys are never read');
  assert.equal((await e.fetch(new Request(`https://engine/archive/read?prefix=h1t:&from=${m0}&to=${m0 + 2 * 3_600_000}`))).status, 400, 'one hour at most');
});

await t('Engine /log and /logs (PR #122): the Worker hands over its lines; /logs counts them, newest warnings first', async () => {
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env());
  const now = Date.now();
  await e.fetch(new Request('https://engine/log', { method: 'POST', body: JSON.stringify({ rows: [[now, 'warning', 'worker', 'command', '{"cmd":"/killall"}']] }) }));
  const text = await (await e.fetch(new Request('https://engine/logs'))).text();
  assert.match(text, /Technical log, last 1 h/);
  assert.match(text, /command: cmd: \/killall/);
  assert.match(text, /engine\.start/, 'each start of the engine is a log line');
  assert.equal((await e.fetch(new Request('https://engine/archive/account?from=0&to=7200000'))).status, 400, 'one hour at most');
});

await t('Worker cron (PR #114): no bucket = nothing; with a bucket, whole hours go to R2 via the engine read call', async () => {
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  await worker.scheduled({ scheduledTime: Date.now() }, env(), ctx);
  assert.equal(waits.length, 0, 'no ARCHIVE binding: the cron does nothing');
  const puts = [];
  const bucket = { list: async () => ({ objects: [], truncated: false }), put: async (k) => { puts.push(k); }, get: async () => null };
  const reads = [];
  const engines = { idFromName: (n) => n, get: () => ({ fetch: async (u) => { reads.push(String(u)); return Response.json([]); } }) };
  await worker.scheduled({ scheduledTime: Date.parse('2026-12-04T12:05:00Z') }, env({ ARCHIVE: bucket, ENGINE: engines, H1_KEEP_DAYS: '1', ARCHIVE_PARADEX_HISTORY: 'off', ARCHIVE_ACCOUNT_HISTORY: 'off', LOOKUPS_CRON: 'off' }), ctx);   // PR #179: look-ups tested in lookups.test.mjs
  await Promise.all(waits);
  // PR #137: the first call is the watchdog asking the engine's state; then only archive reads.
  assert.equal(reads[0], 'https://engine/state');
  assert.ok(reads.length > 1 && reads.slice(1).every((u) => u.startsWith('https://engine/archive/read?prefix=')));
  assert.ok(!puts.some((k) => k.includes('engine-watch')), 'engine fine: no watch file written');
  assert.equal(puts.filter((k) => k.includes('/_index/source=dts/')).length, 4, 'four hours a run (empty hours are marked done too)');
});

await t('Engine /feed: off unless H1_FEED = "on"', async () => {
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env());
  const r = await e.fetch(new Request('https://engine/feed'));
  assert.match(await r.text(), /H1 feed is off/);
  assert.equal(e._h1, null);
});

await t('Engine /feed with H1 on: starts the feed (public data only without keys) and reports it', async () => {
  calls.length = 0;
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  const text = await (await e.fetch(new Request('https://engine/feed'))).text();
  assert.match(text, /H1 live feed \(read-only\)/);
  assert.match(text, /Own orders\/fills: off \(no login\)/);
  const j = await (await e.fetch(new Request('https://engine/feed?json=1'))).json();
  assert.equal(j.snapshotMs, 100);
  assert.equal(j.sockets.length, 4, 'Paradex, the Paradex Retail book, 2 Binance spot (no USDC/USDT since PR #64)');
  assert.deepEqual(j.sockets.map((s) => s.name).slice(0, 2), ['paradex', 'paradex retail book']);
  // The REST check: two public order book reads, shown (here refused) in /feed.
  assert.match(text, /REST check/); assert.match(text, /API book: HTTP 503/); assert.match(text, /Retail book: HTTP 503/);
  // Otherwise only WebSocket upgrades to Paradex's and Binance's public hosts: no order route was called.
  const rest = calls.map((c) => c.url).filter((u) => /^https:\/\/api\.prod\.paradex\.trade\/v1\/(orderbook|trades)/.test(u));
  const pings = calls.map((c) => c.url).filter((u) => u === 'https://api.prod.paradex.trade/v1/system/time');
  assert.equal(pings.length, 7, '7 round trips for the latency budget');
  assert.match(text, /Latency budget, ms/);
  assert.deepEqual(rest, ['https://api.prod.paradex.trade/v1/orderbook/BTC-USD-PERP?depth=15', 'https://api.prod.paradex.trade/v1/orderbook/BTC-USD-PERP/interactive?depth=15', 'https://api.prod.paradex.trade/v1/trades?market=BTC-USD-PERP&page_size=100']);
  const urls = calls.map((c) => c.url).filter((u) => !rest.includes(u) && !pings.includes(u));
  assert.ok(urls.includes('https://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1'));
  assert.ok(urls.every((u) => /ws\.api\.prod\.paradex\.trade\/v1(\?sbeSchemaId=1&sbeSchemaVersion=1)?$|data-stream\.binance\.vision\/ws\/|^https:\/\/www\.cloudflare\.com\/cdn-cgi\/trace$/.test(u)), urls.join(' '));
  // Every socket really reached fetch, then was refused (503) and is waiting to retry: no Illegal invocation.
  await new Promise((r) => setImmediate(r));
  for (const s of j.sockets) assert.ok(!/Illegal invocation/.test(s.lastError || ''), `${s.name}: ${s.lastError}`);
  const now = (await (await e.fetch(new Request('https://engine/feed?json=1'))).json()).sockets;
  for (const s of now) assert.match(s.lastError, /^HTTP 503/, `${s.name}: ${s.lastError}`);
  assert.match(text, /Fair \(VAMP, \$25k a side\)/, 'the depth is shown even before any data');
  e._h1.stop();
  assert.deepEqual(illegal, []);
});

await t('Engine /feed: times 5 reads of the pause flag and shows where both objects live; never sets or clears it', async () => {
  calls.length = 0;
  const paths = [];
  const CONTROL = { idFromName: () => 'a', get: () => ({ fetch: async (u) => { const p = new URL(u).pathname; paths.push(p);
    return Response.json(p === '/where' ? { where: 'colo=FRA loc=DE' } : { halted: { at: 1 } }); } }) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = strict('fetch', async (url, init) => (String(url) === 'https://www.cloudflare.com/cdn-cgi/trace'
    ? new Response('fl=1\ncolo=ICN\nloc=KR\n') : realFetch(url, init)));
  try {
    const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', CONTROL }));
    const text = await (await e.fetch(new Request('https://engine/feed'))).text();
    assert.deepEqual(paths, ['/', '/', '/', '/', '/', '/where'], 'only reads: never /halt or /resume');
    assert.match(text, /pause-flag check \(Control\)\s+\d+  best \d+, 5 tries; before each new order, not a cancel/);
    assert.match(text, /Where: engine ICN \(KR\), pause flag FRA \(DE\), Paradex AWS Tokyo/);
    e._h1.stop();
  } finally { globalThis.fetch = realFetch; }
});

await t('Worker /feed needs the admin token', async () => {
  const r = await worker.fetch(new Request('https://x.workers.dev/feed'), { ...env(), ADMIN_TOKEN: 'a'.repeat(20) });
  assert.equal((await worker.fetch(new Request('https://x.workers.dev/h1/export'), { ...env(), ADMIN_TOKEN: 'a'.repeat(20) })).status, 403, 'the export needs the token too');
  assert.equal(r.status, 403);
});

await t('/version: engine reports its own code and how long it has run', async () => {
  const meta = { id: 'abcdef12-3456', timestamp: '2026-11-29T09:14:40.000Z' };
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ CF_VERSION_METADATA: meta }));
  const j = await (await e.fetch(new Request('https://engine/version'))).json();
  assert.equal(j.version, VERSION);
  assert.equal(j.cfId, meta.id);
  assert.ok(Date.now() - j.bornAt < 5000);
  assert.equal(j.feedUpMs, null);
});

await t('/version text: same code, older engine code, and an engine that does not answer', () => {
  const now = Date.parse('2026-11-29T09:20:00Z');
  const w = { version: 'PR #26', cfId: 'new11111-x', cfAt: '2026-11-29T09:14:40.000Z' };
  const same = describeVersions(w, { ...w, bornAt: now - 3 * 60_000, feedUpMs: 2 * 60_000 }, now);
  assert.match(same, /Front end \(Telegram, routes\): PR #26 · Cloudflare new11111, uploaded 09:14 UTC/);
  assert.match(same, /Engine \(orders, \/feed\): PR #26 · Cloudflare new11111, running 3 min, live feed up 2 min/);
  assert.match(same, /Both run the same code/);
  const old = describeVersions(w, { version: 'PR #25', cfId: 'old22222-y', bornAt: now - 9 * 60_000 }, now);
  assert.match(old, /Engine \(orders, \/feed\): PR #25 · Cloudflare old22222, running 9 min/);
  assert.match(old, /older code: it switches by itself within 5 minutes/);
  assert.match(describeVersions(w, { error: 'timeout' }, now), /Engine: no answer \(timeout\)/);
  // Without Cloudflare's ids (tests, local): the PR numbers decide.
  assert.match(describeVersions({ version: 'PR #26' }, { version: 'PR #26', bornAt: now }, now), /Both run the same code/);
});

await t('Telegram /version answers with both versions', async () => {
  calls.length = 0;
  const admin = 'a'.repeat(20);
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${admin}`));
  const secret = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const eng = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env());
  const fullEnv = { ...env(), ADMIN_TOKEN: admin, TELEGRAM_BOT_TOKEN: 'bot1', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222',
    ENGINE: { idFromName: () => ({ toString: () => 'x' }), get: () => ({ fetch: (u) => eng.fetch(new Request(u)) }) } };
  globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return new Response('{"ok":true}'); };
  await worker.fetch(new Request('https://x.workers.dev/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { text: '/version', chat: { id: 111 }, from: { id: 222 } } }) }), fullEnv);
  const sent = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.match(sent.body.text, /Live versions/);
  assert.match(sent.body.text, new RegExp(`Engine \\(orders, /feed\\): ${VERSION}, running under 1 min`));
  assert.match(sent.body.text, /Both run the same code/);
});

await t('Engine /quotes (PR #60): off unless QUOTING = "shadow"; in shadow it reports paper quotes and calls no order route', async () => {
  const off = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  assert.match(await (await off.fetch(new Request('https://engine/quotes'))).text(), /Quoting is off/);
  assert.equal(off.makerFor('pro'), null);
  off._h1.stop();
  calls.length = 0;
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' }));
  const text = await (await e.fetch(new Request('https://engine/quotes'))).text();
  assert.match(text, /SHADOW \(paper orders only, nothing sent to Paradex\)/);
  assert.ok(e.makerFor('pro') && e._h1.onTick, 'the Maker is hooked to the 100 ms tick');
  e._h1.tick();   // no market data yet: the gate is closed, nothing quoted
  assert.equal(e.makerFor('pro').last.quoting, false);
  const j = await (await e.fetch(new Request('https://engine/quotes?json=1'))).json();
  assert.equal(j.mode, 'shadow'); assert.equal(j.counts.placed, 0);
  assert.equal(calls.filter((c) => /\/v1\/(orders|auth)/.test(c.url)).length, 0, 'no order or login route');
  e._h1.stop();
});

await t('Engine /strategies (PR #130): off unless SLOT_FSQ = "on"; on, the fixed-spread slot ticks on paper and calls no order route', async () => {
  const off = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  assert.match(await (await off.fetch(new Request('https://engine/strategies'))).text(), /No strategy slot runs/);
  off._h1.stop();
  calls.length = 0;
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', SLOT_FSQ: 'on' }));
  const text = await (await e.fetch(new Request('https://engine/strategies'))).text();
  assert.match(text, /PAPER ONLY/);
  assert.equal(e._h1.runners.size, 3, 'the slot, the shared indicators (PR #148) and the CRO (its tickets) are hooked to the 100 ms tick');
  assert.ok(e._runners.fsq.veto.cro?.scope === 'slot:fsq', 'the slot obeys the CRO (its own scope)');
  assert.ok(e._ind && e._runners.fsq.ind === e._ind, 'the slot gets the shared indicators');
  assert.ok(e._h1.ledgers.has('fsq'), 'its own records');
  e._h1.tick();   // no market data yet: the gate is closed, nothing placed
  const [j] = await (await e.fetch(new Request('https://engine/strategies?json=1'))).json();
  assert.equal(j.slot, 'fsq'); assert.equal(j.last.trading, false); assert.equal(j.counts.placed, 0);
  assert.equal(calls.filter((c) => /\/v1\/(orders|auth)/.test(c.url)).length, 0, 'no order or login route');
  e._h1.stop();
});

await t('Engine shared indicators (PR #148): minute closes saved before a restart are read back; too old ones are not', async () => {
  const { IND_KEY } = await import('../src/indicators.js');
  const nowMin = Math.floor(Date.now() / 60_000);
  const storage = fakeStorage();
  storage.m.set(IND_KEY, { v: 1, minutes: [nowMin - 3, nowMin - 2, nowMin - 1], closes: [60_000, 60_010, 60_020] });
  const e = new Engine({ storage, id: { toString: () => 'x' } }, env({ H1_FEED: 'on', SLOT_TRD: 'on' }));
  e.ensureFeed();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(e._ind.count(), 3, 'three closes read back');
  const text = await (await e.fetch(new Request('https://engine/strategies'))).text();
  assert.match(text, /Shared indicators: 3 minute closes/);
  e._h1.stop();
  const old = fakeStorage();
  old.m.set(IND_KEY, { v: 1, minutes: [nowMin - 30], closes: [60_000] });
  const e2 = new Engine({ storage: old, id: { toString: () => 'x' } }, env({ H1_FEED: 'on', SLOT_TRD: 'on' }));
  e2.ensureFeed();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(e2._ind.count(), 0, 'engine down 30 min: starts again from nothing');
  e2._h1.stop();
});

await t('Engine /export and /replay (PR #62): files and a table in the owner\'s chat, read-only, replay only while paused', async () => {
  const { gunzipSync } = await import('node:zlib');
  const storage = fakeStorage(), now = Date.now(), m0 = now - (now % 60_000);
  const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
  const { SNAPSHOT_COLS } = await import('../src/feed.js');
  for (let k = 0; k < 30; k++) {
    const mt = m0 - k * 60_000, rows = [];
    for (let i = 0; i < 600; i++) {
      const px = 90_000 + Math.sin((k * 600 + i) / 300) * 30;
      const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(r, { t: mt + i * 100, bid: px * 0.9992, ask: px * 1.0008, fair: px, binanceUsd: px * 0.9997, retailBid: px - 0.6, retailAsk: px + 0.6,
        perpBuy: Math.max(0, Math.cos((k * 600 + i) / 300)) * 0.2, perpSell: Math.max(0, -Math.cos((k * 600 + i) / 300)) * 0.2 });   // PR #67
      rows.push(SNAPSHOT_COLS.map((c) => r[c]));
    }
    storage.m.set(key('h1s:', mt), { cols: SNAPSHOT_COLS, everyMs: 100, rows });
    storage.m.set(key('h1t:', mt), { cols: ['t', 'at', 'price', 'size', 'side'], rows: [[mt + 500, mt + 500, 89_900, 0.001, -1], [mt + 30_500, mt + 30_500, 90_100, 0.001, 1]] });
  }
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/sendDocument')) { const fd = init.body; sent.push({ kind: 'file', name: fd.get('document').name, bytes: new Uint8Array(await fd.get('document').arrayBuffer()), caption: fd.get('caption') }); }
    else if (u.endsWith('/sendMessage')) sent.push({ kind: 'text', text: JSON.parse(init.body).text });
    return new Response('{"ok":true}');
  };
  let halted = false;
  const CONTROL = { idFromName: () => 'a', get: () => ({ fetch: async () => Response.json({ halted: halted ? { at: 1 } : null }) }) };
  const appDone = [];   // PR #113: the DTS app's results list (AppDesk.cmdDone)
  const APP = { idFromName: () => 'app', get: () => ({ cmdDone: async (id, text, ok) => { appDone.push({ id, text, ok }); return true; }, appAlert: async () => true }) };
  try {
    const e = new Engine({ storage, id: { toString: () => 'x' } }, env({ TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1', CONTROL, APP, QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' }));
    const ex = await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: JSON.stringify({ hours: '1h' }) }))).json();
    assert.deepEqual(ex, { started: true, hours: 1, where: 'engine' });
    assert.equal((await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: '{}' }))).json()).refused, 'a /replay, /flow or /export is already running');
    await e._dataJob;
    const files = sent.filter((x) => x.kind === 'file');
    assert.equal(files.length, 2);
    assert.match(files[0].name, /^dts-rows_\d{4}-\d\d-\d\d_\d{4}-\d{4}UTC\.csv\.gz$/);
    const csv = gunzipSync(files[0].bytes).toString().trim().split('\n');
    assert.equal(csv[0], SNAPSHOT_COLS.join(',')); assert.equal(csv.length, 1 + 30 * 600, 'every saved row of the window');
    assert.equal(gunzipSync(files[1].bytes).toString().trim().split('\n').length, 1 + 60);
    assert.match(files[0].caption, /18,000 lines, 30 min/);
    // /replay: refused while the bot runs, done while paused
    assert.match((await (await e.fetch(new Request('https://engine/replay', { method: 'POST', body: '{}' }))).json()).refused, /not paused/);
    halted = true; sent.length = 0;
    const rp = await (await e.fetch(new Request('https://engine/replay', { method: 'POST', body: JSON.stringify({ hours: '1' }) }))).json();
    assert.deepEqual(rp, { started: true, hours: 1, where: 'engine' });
    await e._dataJob;
    assert.equal(sent.length, 3, 'PR #99: too long for one Telegram message, sent in pieces (PR #104: three with the cancel check)');
    for (const m of sent) assert.ok(m.text.length < 4096, `under Telegram's limit (${m.text.length})`);
    const all = sent.map((m) => m.text).join('\n');
    assert.match(all, /Fill quality, bp[\s\S]*spr\$[\s\S]*\(3\/3\)/);
    assert.match(all, /Cancel check \(today's settings[\s\S]*new cycle[\s\S]*toxic flow[\s\S]*gate/);
    assert.match(sent[0].text, /Replay of 0\.\d h recorded \(18,000 rows, 60 Paradex trades\), paper orders only/);
    assert.match(sent[0].text, /today[\s\S]*ATR p80 range[\s\S]*range p90[\s\S]*range p95[\s\S]*range 1 h window[\s\S]*centre RPI mid[\s\S]*trades only[\s\S]*max pos x2[\s\S]*max pos x5[\s\S]*rest 45 s[\s\S]*rest 60 s[\s\S]*adaptive rest[\s\S]*no flat rule[\s\S]*flat, floor 1\.5[\s\S]*no hanging exit[\s\S]*no last resort[\s\S]*last resort fast[\s\S]*loss close ok[\s\S]*exit \+6 bp fixed[\s\S]*max skew[\s\S]*mild skew[\s\S]*no martingale[\s\S]*marti no timer[\s\S]*fast re-quote[\s\S]*Retail allows 1,000\/day[\s\S]*Martingale \(adds risk\)[\s\S]*Worst position/);
    // /flow (PR #67): the order-flow study, the same way (paused only, one job at a time)
    sent.length = 0;
    const fl = await (await e.fetch(new Request('https://engine/flow', { method: 'POST', body: JSON.stringify({ hours: '1' }) }))).json();
    assert.deepEqual(fl, { started: true, hours: 1, where: 'engine' });
    await e._dataJob;
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Order-flow study over the last 1\.0 h[\s\S]*A\. Retail trend follower[\s\S]*1-min bars[\s\S]*volume bars[\s\S]*B\. Pro maker[\s\S]*\+ flow alarm p99/);
    // PR #113: asked from the DTS app: the table goes to the app's results list, nothing to Telegram
    sent.length = 0;
    const ap = await (await e.fetch(new Request('https://engine/flow', { method: 'POST', body: JSON.stringify({ hours: '1', to: 'app', id: 'job12345678' }) }))).json();
    assert.deepEqual(ap, { started: true, hours: 1, where: 'engine' });
    await e._dataJob;
    assert.equal(sent.length, 0, 'not in Telegram');
    assert.equal(appDone.length, 1); assert.equal(appDone[0].id, 'job12345678'); assert.equal(appDone[0].ok, true);
    assert.match(appDone[0].text, /Order-flow study over the last 1\.0 h/);
    assert.match((await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: JSON.stringify({ to: 'app', id: 'job12345678' }) }))).json()).refused, /Download buttons/);
    // PR #113: the app's Download buttons: the gzip CSV straight back
    const fr = await e.fetch(new Request('https://engine/exportfile?kind=trades&hours=1'));
    assert.equal(fr.headers.get('content-type'), 'application/gzip');
    assert.equal(gunzipSync(Buffer.from(await fr.arrayBuffer())).toString().trim().split('\n').length, 1 + 60);
    halted = false;
    assert.match((await (await e.fetch(new Request('https://engine/flow', { method: 'POST', body: '{}' }))).json()).refused, /\/flow runs only while paused/);
  } finally { globalThis.fetch = realFetch; }
});

await t('Engine /chart (PR #63): the dashboard data and side panel, read-only, with the paper quote recorder hooked', async () => {
  calls.length = 0;
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002' }));
  const now = Date.now();
  const j = await (await e.fetch(new Request(`https://engine/chart?from=${now - 3_600_000}&to=${now}`))).json();
  assert.equal(j.stepMs, 1000); assert.ok(Array.isArray(j.t) && Array.isArray(j.fills));
  assert.ok(e._h1.quoteRow, 'the paper quotes are recorded once a second');
  assert.equal(j.live.paper.quoting, false);
  assert.ok(j.live.feeds.paradex && j.live.feeds.paradex.label);
  const bad = await e.fetch(new Request('https://engine/chart?from=5&to=1'));
  assert.equal(bad.status, 400);
  assert.equal(calls.filter((c) => /\/v1\/(orders|auth)/.test(c.url)).length, 0, 'no order or login route');
  e._h1.stop();
});

await t('Engine (PR #123): each saved minute also goes to the desk Recorder, in the background; off unless DESK_COPY = "on"', async () => {
  const got = [];
  const DESK_RECORDER = { idFromName: (n) => `id:${n}`, get: (id, opts) => ({ put: async (entries, keep) => { got.push({ id, opts, entries, keep }); return { written: Object.keys(entries).length }; } }) };
  const storage = fakeStorage();
  const e = new Engine({ storage, id: { toString: () => 'x' } }, env({ H1_FEED: 'on', DESK_COPY: 'on', DESK_RECORDER, ENGINE_REGION: 'apac-ne', H1_KEEP_DAYS: '7' }));
  const h = e.ensureFeed();
  // PR #170: a minute from now (a fixed date fell outside H1_KEEP_DAYS = 7 on 7 Dec 2026 and was cleaned away).
  const key = `h1s:${String(Math.floor(Date.now() / 60_000) * 60_000).padStart(15, '0')}`;
  await h.save({ [key]: { rows: [[1]] } });
  await e.deskLink().flushing;
  assert.deepEqual(storage.m.get(key), { rows: [[1]] }, 'the engine still saves its own copy first');
  assert.equal(got.length, 1);
  assert.deepEqual(Object.keys(got[0].entries), [key]);
  assert.equal(got[0].id, 'id:recorder');
  assert.deepEqual(got[0].opts, { locationHint: 'apac-ne' });
  assert.equal(got[0].keep.keepMs, 7 * 86_400_000);
  assert.equal(e.deskLink().status().sent, 1);
  // PR #155: the minute's account row (dailyLoss) goes with the next saved minute, then not again
  e._acctToDesk = { 'h1a:000001796000000000': [1_796_000_000_000, 250, 1, 0.5, 249] };
  const key2 = `h1s:${String(1_796_000_060_000).padStart(15, '0')}`;
  await h.save({ [key2]: { rows: [[2]] } });
  await e.deskLink().flushing;
  assert.deepEqual(Object.keys(got[1].entries).sort(), ['h1a:000001796000000000', key2].sort());
  await h.save({ [`h1s:${String(1_796_000_120_000).padStart(15, '0')}`]: { rows: [[3]] } });
  await e.deskLink().flushing;
  assert.equal(Object.keys(got[2].entries).length, 1, 'sent once');
  h.stop();
  const off = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', DESK_RECORDER }));
  assert.equal(off.deskLink(), null, 'DESK_COPY not "on" = no copy');
  const noBinding = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on', DESK_COPY: 'on' }));
  assert.equal(noBinding.deskLink(), null, 'no binding = no copy');
});
await t('Engine (PR #125): /export, /replay and the Download file run in the desk when it holds the whole window, else in the engine', async () => {
  const { Recorder } = await import('../desk/src/recorder.js');
  const { gunzipSync } = await import('node:zlib');
  const { SNAPSHOT_COLS } = await import('../src/feed.js');
  const now = Date.now(), m0 = now - (now % 60_000);
  const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
  const minute = (mt) => {
    const rows = [];
    for (let i = 0; i < 600; i++) {
      const px = 90_000 + Math.sin(i / 300) * 30;
      const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(r, { t: mt + i * 100, bid: px * 0.9992, ask: px * 1.0008, fair: px, binanceUsd: px * 0.9997, retailBid: px - 0.6, retailAsk: px + 0.6 });
      rows.push(SNAPSHOT_COLS.map((c) => r[c]));
    }
    return { [key('h1s:', mt)]: { cols: SNAPSHOT_COLS, everyMs: 100, rows }, [key('h1t:', mt)]: { cols: ['t', 'at', 'price', 'size', 'side'], rows: [[mt + 500, mt + 500, 89_900, 0.001, -1]] } };
  };
  const deskStore = fakeStorage();
  deskStore.getAlarm = async () => 1; deskStore.setAlarm = async () => {};
  const rec = new Recorder({ storage: deskStore }, {});
  const calls = [];
  const DESK_RECORDER = { idFromName: (n) => n, get: () => ({
    put: (e, k) => rec.put(e, k), coverage: () => rec.coverage(), list: (o) => rec.list(o),
    job: (a) => { calls.push(a.kind); return rec.job(a); } }) };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/sendDocument')) { const fd = init.body; sent.push({ kind: 'file', bytes: new Uint8Array(await fd.get('document').arrayBuffer()), caption: fd.get('caption') }); }
    else if (u.endsWith('/sendMessage')) sent.push({ kind: 'text', text: JSON.parse(init.body).text });
    return new Response('{"ok":true}');
  };
  const CONTROL = { idFromName: () => 'a', get: () => ({ fetch: async () => Response.json({ halted: { at: 1 } }) }) };
  try {
    // The ENGINE has no saved minute at all: whatever comes back must have been read in the desk.
    const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1', CONTROL, QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002', DESK_COPY: 'on', DESK_RECORDER }));
    // Nothing sent to the desk yet: the engine does the job itself (and finds nothing).
    const before = await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: JSON.stringify({ hours: '0.5' }) }))).json();
    assert.equal(before.where, 'engine');
    await e._dataJob;
    // The desk receives 30 minutes, oldest first (as the engine sends them).
    for (let k = 29; k >= 0; k--) e.deskLink().send(minute(m0 - k * 60_000));
    await e.deskLink().flushing;
    assert.equal(e.deskLink().idle(), true);
    sent.length = 0;
    const ex = await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: JSON.stringify({ hours: '0.5' }) }))).json();
    assert.deepEqual(ex, { started: true, hours: 0.5, where: 'desk' });
    await e._dataJob;
    const files = sent.filter((x) => x.kind === 'file');
    assert.equal(files.length, 2);
    // 30 minutes, or 29 when the clock passed a whole minute since the test started (the window moves with it)
    const minutesNow = () => (Date.now() - (Date.now() % 60_000) === m0 ? 30 : 29);
    assert.ok([1 + 29 * 600, 1 + 30 * 600].includes(gunzipSync(files[0].bytes).toString().trim().split('\n').length), 'every row, read in the desk');
    // A window older than the desk's copy: the engine again.
    const old = await (await e.fetch(new Request('https://engine/export', { method: 'POST', body: JSON.stringify({ hours: '2' }) }))).json();
    assert.equal(old.where, 'engine');
    await e._dataJob;
    sent.length = 0;
    const rp = await (await e.fetch(new Request('https://engine/replay', { method: 'POST', body: JSON.stringify({ hours: '0.5' }) }))).json();
    assert.equal(rp.where, 'desk');
    await e._dataJob;
    assert.match(sent.map((x) => x.text).join('\n'), /Computed in \d+ s/);
    const dl = await e.fetch(new Request('https://engine/exportfile?kind=trades&hours=0.5'));
    assert.equal(dl.status, 200);
    assert.equal(gunzipSync(new Uint8Array(await dl.arrayBuffer())).toString().trim().split('\n').length, 1 + minutesNow());
    assert.deepEqual(calls, ['export', 'replay', 'file']);
    // /feed text says since when the desk holds everything.
    const { describeDesk } = await import('../src/desk-link.js');
    assert.match(describeDesk(e.deskLink().status(), await rec.coverage()), /complete since .* UTC\+1/);
  } finally { globalThis.fetch = realFetch; }
});
await t('PR #128: dashboard views read in the desk give the same answer as the engine; short asks and uncovered windows stay in the engine', async () => {
  const { Recorder } = await import('../desk/src/recorder.js');
  const { dashboardRead } = await import('../src/desk-read-dash.js');
  const { dashboardEntries, QUOTE_COLS, ACT_COLS } = await import('../src/dashboard.js');
  const { SNAPSHOT_COLS } = await import('../src/feed.js');
  const now = Date.now(), m0 = now - (now % 60_000);
  const engineStore = fakeStorage(), deskStore = fakeStorage();
  deskStore.getAlarm = async () => 1; deskStore.setAlarm = async () => {};
  const rec = new Recorder({ storage: deskStore }, {});
  const live = new Recorder({ storage: fakeStorage() }, {});
  const deskStub = { idFromName: (n) => n, get: (id) => (id === 'live' ? live : rec) };
  // 3 hours of minutes, oldest first, in both (as the engine saves them and sends them on)
  for (let k = 180; k >= 1; k--) {
    const mt = m0 - k * 60_000, rows = [];
    for (let i = 0; i < 600; i += 10) {
      const px = 90_000 + Math.sin((k * 60 + i) / 50) * 40;
      const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(r, { t: mt + i * 100, bid: px - 5, ask: px + 5, fair: px, perpUsd: px + 1, binanceUsd: px - 1 });
      rows.push(SNAPSHOT_COLS.map((c) => r[c]));
    }
    const qrows = [[mt + 1000, 89_990, 90_010, k % 7 === 0 ? 0.0002 : 0, 0.01 * k, 1, null, 90_000, null]].map((r) => r.slice(0, QUOTE_COLS.length));
    const fills = k % 5 === 0 ? [[mt + 2000, 1, 89_990, 0.0002, 0, 90_000, 0.001]] : [];
    const act = k % 3 === 0 ? new Array(ACT_COLS.length).fill(1) : null;
    const entries = { [`h1s:${String(mt).padStart(15, '0')}`]: { cols: SNAPSHOT_COLS, everyMs: 100, rows }, ...dashboardEntries(mt, rows, qrows, fills, 100, { act }) };
    for (const [k2, v] of Object.entries(entries)) engineStore.m.set(k2, v);
    await rec.put(entries);
  }
  const e = new Engine({ storage: engineStore, id: { toString: () => 'x' } }, env({ H1_FEED: 'on', QUOTING: 'shadow', MAX_POSITION: '0.0004', ORDER_SIZE: '0.0002', DESK_DASHBOARD: 'on', DESK_RECORDER: deskStub }));
  const ENGINE = { idFromName: () => 'e', get: () => ({ fetch: (u, i) => e.fetch(new Request(u, i)) }) };
  const wenv = { MARKET: 'BTC-USD-PERP', ENGINE, DESK_DASHBOARD: 'on', DESK_RECORDER: deskStub };
  const strip = (j) => { const { live: _l, now: _n, ...rest } = j; return rest; };   // now: the two asks are 1 ms apart
  e.ensureFeed();
  // The live minute is m0 (nothing in it yet in this test); the engine's last saved minute (m0 - 1 min) is in the desk.
  e._h1.minute = m0;
  const asks = [
    { from: m0 - 3_600_000, to: m0 - 1 },                                  // fine chart, 1 h
    { from: m0 - 3 * 3_600_000 + 60_000, to: m0 - 1 },                     // minute summaries, 3 h
    { tf: '1m', from: m0 - 2 * 3_600_000, to: m0 - 1 },                    // candles
    { tf: '15m', from: m0 - 2 * 3_600_000, to: m0 - 1, book: 'pro' },
    { view: 'perf', from: m0 - 2 * 3_600_000, to: m0 - 1 },                // tuning screen
    { view: 'orders', from: m0 - 2 * 3_600_000 + 60_000, to: m0 - 1 },     // order view
  ];
  for (const a of asks) {
    const q = new URLSearchParams(Object.entries(a).map(([k, v]) => [k, String(v)]));
    const viaEngine = await (await e.fetch(new Request(`https://engine/chart?${q}`))).json();
    const r = await dashboardRead(wenv, q, { now: m0 + 1000 });
    assert.equal(r.headers.get('x-read-by'), 'desk', JSON.stringify(a));
    const viaDesk = await r.json();
    assert.deepEqual(strip(viaDesk), strip(viaEngine), `same answer: ${JSON.stringify(a)}`);
    if (a.view === 'orders') assert.ok('lot' in viaDesk);
    else assert.ok(viaDesk.live && viaDesk.live.feeds, 'the side panel still comes from the engine');
  }
  // the every-second refresh (a minute or two) stays in the engine
  const short = await dashboardRead(wenv, new URLSearchParams({ tf: '1m', from: String(m0 - 60_000), to: String(m0) }), { now: m0 + 1000 });
  assert.equal(short.headers.get('x-read-by'), 'engine');
  // a window older than the desk's copy, or a last minute not arrived yet: the engine
  const older = await dashboardRead(wenv, new URLSearchParams({ from: String(m0 - 5 * 3_600_000), to: String(m0 - 4 * 3_600_000) }), { now: m0 + 1000 });
  assert.equal(older.headers.get('x-read-by'), 'engine');
  e._h1.minute = m0 + 60_000;   // the engine saved m0, the desk has not received it
  const late = await dashboardRead(wenv, new URLSearchParams({ from: String(m0 - 3_600_000), to: String(m0) }), { now: m0 + 61_000 });
  assert.equal(late.headers.get('x-read-by'), 'engine');
  // longer than 2 h and the desk cannot answer it: refused, never loaded onto the engine
  const big = await dashboardRead(wenv, new URLSearchParams({ from: String(m0 - 3 * 3_600_000), to: String(m0) }), { now: m0 + 61_000 });
  assert.equal(big.status, 503);
  assert.equal(big.headers.get('x-read-by'), 'none');
  assert.match((await big.json()).error, /2 h or less/);
  e._h1.minute = m0;
  // a bad range: the engine's 400, as before
  assert.equal((await dashboardRead(wenv, new URLSearchParams({ from: '5000000', to: '1' }), { now: m0 })).status, 400);
  // off: the engine for everything
  assert.equal((await dashboardRead({ ...wenv, DESK_DASHBOARD: 'off' }, new URLSearchParams({ from: String(m0 - 3_600_000), to: String(m0 - 1) }))).headers.get('x-read-by'), 'engine');

  // Live push through the hub: the engine sends each frame once; the hub answers how many pages watch.
  const sent = [];
  const page = { send: (m) => sent.push(JSON.parse(m)), close: () => {}, addEventListener: () => {} };
  live._hub = new (await import('../desk/src/live-hub.js')).LiveHub({ every: () => 1, stopEvery: () => {} });
  live._hub.add('pro', page);
  const st = await (await e.fetch(new Request('https://engine/live/start?book=pro'))).json();
  assert.deepEqual(st, { started: true, book: 'pro' });
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(sent.length >= 1 && sent[0].k === 'p', 'the first frame reached the page through the hub');
  const push = e._pushes.pro;
  assert.equal(push.clients.size, 1, 'one viewer in the engine: the hub');
  await (await e.fetch(new Request('https://engine/live/start?book=pro'))).json();
  assert.equal(push.clients.size, 1, 'asking again does not add a second one');
  live._hub.drop('pro', page);   // the page closed
  push.push();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(push.clients.size, 0, 'the hub said nobody watches: the engine stops');
  assert.equal(push.timer, null);
  assert.equal((await e.fetch(new Request('https://engine/live/start'))).status, 200);
  const off = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  assert.equal((await off.fetch(new Request('https://engine/live/start'))).status, 409);
  for (const p of Object.values(e._pushes)) for (const c of [...p.clients]) p.drop(c);
  e._h1.stop(); off._h1?.stop();
});
await t('PR #209: the finished depth size test is no longer plugged into the live feed', async () => {
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  const h = e.ensureFeed();
  assert.equal(h.feed.depthSize ?? null, null, 'no DepthSizer on the feed');
  assert.equal(e._depth ?? null, null);
  h.stop();
});
console.log(fails ? `\n${fails} engine feed check(s) FAILED` : '\nAll engine feed checks passed');
process.exit(fails ? 1 : 0);
