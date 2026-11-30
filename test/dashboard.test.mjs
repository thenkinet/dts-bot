// The trade dashboard (PR #63): Telegram sign-in, what is recorded, what the chart reads, the Worker routes.
// Network is mocked. Read-only: nothing here can trade.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
const { readBars, barStart, checkInitData, readChart, minuteSummary, dashboardEntries, backfillSummaries, chartStep, quoteRow, fillRow, H1_QUOTE_PREFIX, H1_MIN_PREFIX } = await import('../src/dashboard.js');
const { Observer, h1Config } = await import('../src/strategy.js');
const { SNAPSHOT_COLS } = await import('../src/feed.js');
const { DASHBOARD_HTML } = await import('../src/dashboard-page.js');
const { default: worker } = await import('../src/worker.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

const BOT = '123456:TEST-token';
// Signs launch data the way Telegram does (documented check).
function initData(fields, token = BOT) {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}
const nowS = Math.floor(Date.now() / 1000);
const user = (id) => JSON.stringify({ id, first_name: 'T' });

await t('sign-in: a valid launch from an allowed Telegram id passes', async () => {
  const r = await checkInitData(initData({ auth_date: String(nowS), query_id: 'AAA', user: user(222) }), { botToken: BOT, allowedIds: ['222'] });
  assert.deepEqual(r, { ok: true, userId: '222' });
});
await t('sign-in: with Telegram\'s newer "signature" field, either way it was signed', async () => {
  const f = { auth_date: String(nowS), user: user(222), signature: 'abc' };
  assert.equal((await checkInitData(initData(f), { botToken: BOT, allowedIds: ['222'] })).ok, true);
  const { signature, ...rest } = f;
  const signedWithout = new URLSearchParams(initData(rest)); signedWithout.set('signature', signature);
  assert.equal((await checkInitData(signedWithout.toString(), { botToken: BOT, allowedIds: ['222'] })).ok, true);
});
await t('sign-in: refused for another user, a wrong bot token, a changed field, an old launch, or nothing', async () => {
  const opts = { botToken: BOT, allowedIds: ['222'] };
  assert.match((await checkInitData(initData({ auth_date: String(nowS), user: user(999) }), opts)).why, /not allowed/);
  assert.match((await checkInitData(initData({ auth_date: String(nowS), user: user(222) }, 'other:token'), opts)).why, /bad Telegram signature/);
  const tampered = initData({ auth_date: String(nowS), user: user(999) }).replace('999', '222');
  assert.match((await checkInitData(tampered, opts)).why, /bad Telegram signature/);
  assert.match((await checkInitData(initData({ auth_date: String(nowS - 2 * 86400), user: user(222) }), opts)).why, /expired/);
  assert.equal((await checkInitData('', opts)).ok, false);
  assert.equal((await checkInitData(initData({ auth_date: String(nowS), user: user(222) }), { botToken: '', allowedIds: ['222'] })).ok, false);
  assert.equal((await checkInitData(initData({ auth_date: String(nowS), user: user(222) }), { botToken: BOT, allowedIds: [] })).ok, false);
});

function fakeStorage() {
  const m = new Map(); let alarm = null;
  return {
    m,
    get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '', start, end, limit } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix) && (start == null || k >= start) && (end == null || k < end)).sort().slice(0, limit ?? Infinity)),
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; },
  };
}
const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
// A 100 ms row in SNAPSHOT_COLS order.
const row = (t, bid, fair, perp) => SNAPSHOT_COLS.map((c) => ({ t, bid, ask: bid + 1, fair, perpUsd: perp }[c] ?? null));

await t('chart step: 1 s up to 1 h, then coarser; minute summaries beyond 2 h', () => {
  assert.deepEqual(chartStep(3_600_000), { fine: true, stepMs: 1000 });
  assert.deepEqual(chartStep(2 * 3_600_000), { fine: true, stepMs: 2000 });
  assert.deepEqual(chartStep(7 * 86_400_000), { fine: false, stepMs: 180_000 });
  assert.equal(chartStep(60_000, 5000).stepMs, 5000, 'a live poll keeps the step it was drawn with');
});

await t('readChart (fine): prices, paper quotes and fills, one point per second, plus the unsaved minute', async () => {
  const st = fakeStorage(), m = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  st.m.set(key('h1s:', m), { cols: SNAPSHOT_COLS, rows: [row(m, 100, 100.5, 100.7), row(m + 100, 101, 101.5, 101.7), row(m + 1000, 102, 102.5, null)] });
  st.m.set(key(H1_QUOTE_PREFIX, m), { cols: ['t', 'qBid', 'qAsk', 'position', 'pnl'], rows: [[m, 99, 104, 0, 0]], fills: [[m + 500, 1, 99, 0.0002, 0]] });
  const live = { minute: m + 60_000, cols: SNAPSHOT_COLS, rows: [row(m + 60_000, 110, 110.5, 110.7)], qrows: [[m + 60_000, 108, 112, 0.0002, 0.01]], fills: [[m + 60_050, -1, 112, 0.0002, 1]] };
  const c = await readChart({ list: st.list, snapPrefix: 'h1s:', from: m, to: m + 61_000, live });
  assert.equal(c.stepMs, 1000);
  assert.deepEqual(c.t, [m, m + 1000, m + 60_000]);
  assert.deepEqual(c.bid, [101, 102, 110], 'the last row in each second');
  assert.deepEqual(c.perp, [101.7, null, 110.7], 'no perp = a gap');
  assert.deepEqual(c.qBid, [99, null, 108]);
  assert.deepEqual(c.fills.map((f) => f[1]), [1, -1]);
});

await t('readChart (7 days): minute summaries only, never the 100 ms rows', async () => {
  const st = fakeStorage(), to = 1_800_000_000_000, m = to - (to % 60_000);
  st.m.set(key('h1s:', m - 60_000), { cols: SNAPSHOT_COLS, rows: [row(m - 60_000, 1, 1, 1)] });   // must not be read
  for (let i = 1; i <= 3; i++) st.m.set(key(H1_MIN_PREFIX, m - i * 3_600_000), { row: [m - i * 3_600_000, 100 + i, 101 + i, 100.5 + i, 100.6 + i, 101, 100, 99, 103, 0, 0], fills: i === 2 ? [[m - 2 * 3_600_000 + 5, 1, 99, 0.0002, 0]] : [] });
  const c = await readChart({ list: st.list, snapPrefix: 'h1s:', from: to - 7 * 86_400_000, to });
  assert.equal(c.fine, false);
  assert.equal(c.t.length, 3);
  assert.deepEqual(c.fair, [103.5, 102.5, 101.5]);
  assert.equal(c.fills.length, 1);
});

await t('bars (PR #65): fair-price candles per timeframe, aligned to UTC+1, open = the previous close, with the unsaved minute', async () => {
  const st = fakeStorage(), H = 3_600_000;
  const day = Date.UTC(2026, 10, 30) - H;            // 30 Nov 00:00 UTC+1 = 29 Nov 23:00 UTC
  assert.equal(barStart(day + 5 * 60_000, 86_400_000), day, 'a 1D bar starts at midnight UTC+1');
  assert.equal(barStart(day + 5 * H + 1, 4 * H), day + 4 * H, '4h bars: 00, 04, 08... UTC+1');
  const sum = (t, fair, hi, lo, extra = {}) => ({ row: [t, fair - 1, fair + 1, fair, extra.perp ?? fair - 2, hi, lo, extra.qBid ?? null, extra.qAsk ?? null, 0, 0], fills: extra.fills || [] });
  st.m.set(key(H1_MIN_PREFIX, day - 60_000), sum(day - 60_000, 99, 99, 99));
  st.m.set(key(H1_MIN_PREFIX, day), sum(day, 100, 102, 98));
  st.m.set(key(H1_MIN_PREFIX, day + 60_000), sum(day + 60_000, 101, 101.5, 100.5, { qBid: 99, qAsk: 103, fills: [[day + 61_000, 1, 99, 0.0002, 0]] }));
  st.m.set(key(H1_MIN_PREFIX, day + 15 * 60_000), sum(day + 15 * 60_000, 97, 101, 96));
  const live = { minute: day + 16 * 60_000, cols: SNAPSHOT_COLS, rows: [row(day + 16 * 60_000, 94, 95, 93), row(day + 16 * 60_000 + 100, 95, 96, 94)], qrows: [], fills: [] };
  const m1 = await readBars({ list: st.list, tf: '1m', from: day, to: day + 17 * 60_000, live });
  assert.deepEqual(m1.t, [day, day + 60_000, day + 15 * 60_000, day + 16 * 60_000]);
  assert.deepEqual([m1.o[0], m1.h[0], m1.l[0], m1.c[0]], [99, 102, 98, 100], 'open = the minute before\'s close');
  assert.deepEqual([m1.o[1], m1.c[1]], [100, 101]);
  assert.deepEqual([m1.o[3], m1.h[3], m1.l[3], m1.c[3]], [97, 97, 95, 96], 'the minute not saved yet, from its 100 ms rows');
  assert.equal(m1.qBid[1], 99); assert.equal(m1.fills.length, 1);
  const m15 = await readBars({ list: st.list, tf: '15m', from: day, to: day + 17 * 60_000, live });
  assert.deepEqual(m15.t, [day, day + 15 * 60_000]);
  assert.deepEqual([m15.o[0], m15.h[0], m15.l[0], m15.c[0]], [99, 102, 98, 101]);
  assert.deepEqual([m15.o[1], m15.h[1], m15.l[1], m15.c[1]], [101, 101, 95, 96]);
  const d1 = await readBars({ list: st.list, tf: '1D', to: day + 17 * 60_000 });
  assert.deepEqual(d1.t, [day - 86_400_000, day], 'the minute before midnight UTC+1 is the previous day');
  await assert.rejects(readBars({ list: st.list, tf: '5m', to: day }), /timeframe/);
});

await t('minute summary and backfill: older minutes get their summary, a few per call, from a cursor', async () => {
  const st = fakeStorage(), now = 1_800_000_000_000, m = now - (now % 60_000);
  for (let i = 3; i <= 7; i++) st.m.set(key('h1s:', m - i * 60_000), { cols: SNAPSHOT_COLS, rows: [row(m - i * 60_000, 100, 100 + i, 99), row(m - i * 60_000 + 100, 101, 99 + i, 98)] });
  st.m.set(key(H1_QUOTE_PREFIX, m - 7 * 60_000), { cols: ['t', 'qBid', 'qAsk', 'position', 'pnl'], rows: [[m - 7 * 60_000, 95, 105, 0.0002, 0.5]], fills: [[m - 7 * 60_000 + 1, 1, 95, 0.0002, 0]] });
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 3);
  const s7 = st.m.get(key(H1_MIN_PREFIX, m - 7 * 60_000));
  assert.deepEqual(s7.row, [m - 7 * 60_000, 101, 102, 106, 98, 107, 106, 95, 105, 0.0002, 0.5]);
  assert.equal(s7.fills.length, 1);
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 2);
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 0);
  assert.equal([...st.m.keys()].filter((k) => k.startsWith(H1_MIN_PREFIX)).length, 5);
});

await t('Observer: one paper-quote row a second and the paper fills, saved with the minute (h1q: and h1m:)', async () => {
  let clock = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  const saved = [];
  const obs = new Observer(h1Config({ H1_FEED: 'on', PARADEX_RETAIL_BOOK_FEED: 'off' }), { now: () => clock, save: (e) => saved.push(e), fetchFn: async () => ({ status: 503 }), setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  obs.quoteRow = (tt) => [tt, 99, 101, 0, 0];
  const m = clock;
  for (let i = 0; i < 25; i++) { obs.tick(clock); clock += 100; }   // 2.5 s
  obs.recordFill(fillRow({ at: m + 300, side: 'SELL', price: 101, size: 0.0002, role: 'ladder' }));
  assert.equal(obs.unsaved().qrows.length, 3, 'one row per second, not per 100 ms');
  clock = m + 60_000; obs.tick(clock);
  await new Promise((r) => setImmediate(r));
  const out = saved[0];
  assert.deepEqual(out[key(H1_QUOTE_PREFIX, m)].rows.map((r) => r[0]), [m, m + 1000, m + 2000]);
  assert.deepEqual(out[key(H1_QUOTE_PREFIX, m)].fills, [[m + 300, -1, 101, 0.0002, 0]]);
  assert.equal(out[key(H1_MIN_PREFIX, m)].row[7], 99);
  obs.stop();
});

await t('quoteRow: nearest paper bid and ask, position and PnL from the shadow maker', () => {
  const maker = { oms: { resting: () => [{ side: 'BUY', price: 99 }, { side: 'BUY', price: 98 }, { side: 'SELL', price: 102 }], position: 0.0002, pnl: (px) => px * 0 + 1.5 }, stats: { lastPx: 100, pnlStart: 0.5 } };
  assert.deepEqual(quoteRow(maker, 5), [5, 99, 102, 0.0002, 1]);
  assert.deepEqual(dashboardEntries(0, [], [], [], 100), {}, 'nothing to save, nothing saved');
  assert.equal(minuteSummary(0, null, null).row.length, 11);
});

// ---------- Worker routes ----------
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true, result: true }), { headers: { 'content-type': 'application/json' } });
};
const engineCalls = [];
const stub = (answer) => ({ idFromName: (n) => n, get: () => ({ fetch: async (u) => { engineCalls.push(String(u)); return Response.json(answer(String(u))); } }) });
const env = { TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222', ADMIN_TOKEN: 'a'.repeat(20), MARKET: 'BTC-USD-PERP',
  ENGINE: stub(() => ({ t: [1], live: { at: 1 } })), CONTROL: stub(() => ({ halted: true })) };
const req = (path, init) => new Request(`https://dts-bot.example.workers.dev${path}`, init);

await t('/app: the page, with no data, no secret and no trading button', async () => {
  const r = await worker.fetch(req('/app'), env);
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const html = await r.text();
  assert.ok(!html.includes(BOT) && !html.includes('222'));
  assert.ok(html.includes('telegram-web-app.js') && html.includes('lightweight-charts@4.2.0'));
  assert.ok(!/killall|flatten|resume|\/signal|\/check/.test(html), 'no route that trades or halts');
  assert.equal(html, DASHBOARD_HTML);
});

await t('/app/data: refused without Telegram sign-in or for another user; never reaches the engine', async () => {
  engineCalls.length = 0;
  assert.equal((await worker.fetch(req('/app/data'), env)).status, 403);
  const other = initData({ auth_date: String(nowS), user: user(999) });
  assert.equal((await worker.fetch(req('/app/data', { headers: { 'x-telegram-init-data': other } }), env)).status, 403);
  assert.equal(engineCalls.length, 0);
});

await t('/app/data: the owner gets the engine\'s chart plus the pause flag; only from/to/step are passed on', async () => {
  engineCalls.length = 0;
  const ok = initData({ auth_date: String(nowS), user: user(222) });
  const r = await worker.fetch(req('/app/data?from=1&to=2&step=1000&evil=1', { headers: { 'x-telegram-init-data': ok } }), env);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.live.paused, true);
  assert.ok(engineCalls.includes('https://engine/chart?from=1&to=2&step=1000'));
});

await t('Telegram /dashboard: sets the chat\'s Dashboard button and sends a button that opens /app', async () => {
  calls.length = 0;
  const secret = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${env.ADMIN_TOKEN}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await worker.fetch(req('/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { text: '/dashboard', chat: { id: 111 }, from: { id: 222 } } }) }), env);
  const menu = calls.find((c) => c.url.endsWith('/setChatMenuButton'));
  assert.equal(menu.body.menu_button.web_app.url, 'https://dts-bot.example.workers.dev/app');
  const msg = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.equal(msg.body.reply_markup.inline_keyboard[0][0].web_app.url, 'https://dts-bot.example.workers.dev/app');
});

if (fails) { console.log(`\n${fails} FAILED`); process.exit(1); }
console.log('\ndashboard tests passed');
