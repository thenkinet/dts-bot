// The trade dashboard (PR #63): Telegram sign-in, what is recorded, what the chart reads, the Worker routes.
// Network is mocked. Read-only: nothing here can trade.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
const { readBars, barStart, checkInitData, readChart, readOrders, readPerf, markRow, orderRow, minuteSummary, dashboardEntries, backfillSummaries, chartStep, quoteRow, fillRow, acctRow, livePanel, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX } = await import('../src/dashboard.js');
const { Observer, h1Config } = await import('../src/recorder.js');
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
    list: async ({ prefix = '', start, end, limit, reverse } = {}) => { const a = [...m].filter(([k]) => k.startsWith(prefix) && (start == null || k >= start) && (end == null || k < end)).sort(); if (reverse) a.reverse(); return new Map(a.slice(0, limit ?? Infinity)); },
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; },
  };
}
const key = (p, t) => `${p}${String(t).padStart(15, '0')}`;
// A 100 ms row in SNAPSHOT_COLS order.
const row = (t, bid, fair, perp, lastTrade = null) => SNAPSHOT_COLS.map((c) => ({ t, bid, ask: bid + 1, fair, perpUsd: perp, lastTrade }[c] ?? null));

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

await t('PR #153 bars: 100ms and 1s from the 100 ms rows and the 1 s quote rows, short windows, with the unsaved minute', async () => {
  const { TF_WINDOW, FINE_TF, chartReads, liveForView } = await import('../src/dashboard.js');
  const st = fakeStorage(), m = Date.UTC(2026, 11, 5, 20, 0);
  // saved minute m: fair 100, 101 (same 100 ms bar? no: 0 and 100 ms), 99 at 1.0 s; last trade on two rows
  st.m.set(key('h1s:', m), { cols: SNAPSHOT_COLS, rows: [row(m, 99, 100, 100.5, 100.2), row(m + 100, 99, 101, 100.6), row(m + 1000, 98, 99, 100.4, 99.8)] });
  st.m.set(key(H1_QUOTE_PREFIX, m), { cols: ['t', 'qBid', 'qAsk', 'position', 'pnl', 'run', 'exit', 'centre', 'entry'], rows: [[m + 50, 98.5, 101.5, 0.0002, 0, 1, 101, 100, 100.3]], fills: [[m + 120, 1, 98.5, 0.0002, 0]] });
  const live = { minute: m + 60_000, cols: SNAPSHOT_COLS, rows: [row(m + 60_000, 97, 98, 99)], qrows: [], fills: [] };
  const b = await readBars({ list: st.list, tf: '100ms', from: m, to: m + 61_000, live });
  assert.equal(b.bar, 100);
  assert.deepEqual(b.t, [m, m + 100, m + 1000, m + 60_000]);
  assert.deepEqual([b.o[1], b.h[1], b.l[1], b.c[1]], [100, 101, 100, 101], 'open = the previous bar close');
  assert.equal(b.c[3], 98, 'the minute not saved yet');
  assert.equal(b.lc[0], 100.2); assert.equal(b.lo[2], 100.2, 'last trade candle opens at the previous last trade');
  assert.equal(b.qBid[0], 98.5); assert.equal(b.qBid[1], 98.5, 'the quotes are held between two quote rows');
  assert.equal(b.qBid[3], null, 'a quote row older than 1.5 s is not shown');
  assert.equal(b.exit[2], 101); assert.equal(b.xpos[2], 0.0002); assert.equal(b.entry[2], 100.3);
  assert.equal(b.fills.length, 1);
  const s1 = await readBars({ list: st.list, tf: '1s', from: m, to: m + 61_000, live });
  assert.deepEqual(s1.t, [m, m + 1000, m + 60_000]);
  assert.deepEqual([s1.o[0], s1.h[0], s1.l[0], s1.c[0]], [100, 101, 100, 101]);
  assert.deepEqual([s1.o[1], s1.c[1]], [101, 99]);
  // windows: at most 15 min (100ms) and 1 h (1s), even when asked for more; both long enough to be read in the desk
  assert.equal(TF_WINDOW['100ms'], 15 * 60_000); assert.equal(TF_WINDOW['1s'], 3_600_000);
  const far = await readBars({ list: st.list, tf: '100ms', from: m - 86_400_000, to: m + 61_000, live });
  assert.ok(far.from >= m + 61_000 - 15 * 60_000);
  const { DESK_MIN_SPAN_MS } = await import('../src/desk-read-dash.js');
  for (const tf of ['100ms', '1s']) {
    assert.ok(FINE_TF(tf));
    const now = m + 30 * 60_000, r = chartReads({ tf, from: String(now - TF_WINDOW[tf]), to: String(now) }, now);
    assert.ok(r.to - r.from > DESK_MIN_SPAN_MS, `${tf}: the page's full read goes to the desk`);
    assert.ok(r.to - r.from <= TF_WINDOW[tf] + 2 * 60_000, `${tf}: never more than its window`);
  }
  assert.ok(!FINE_TF('1m'));
  // the engine sends the minute's rows only for these views; for 1m and up still one summary row
  assert.ok(liveForView({ tf: '1s' }, live).rows.length === 1);
  assert.ok(liveForView({ tf: '1m' }, live).summary && !liveForView({ tf: '1m' }, live).rows);
});

await t('PR #106 bars, No hanging exit book: a position with no exit order keeps its entry and position; an exit minute still wins', async () => {
  const st = fakeStorage(), day = Date.UTC(2026, 10, 30) - 3_600_000;
  const P = 'h1mn:';
  // MIN_COLS: t bid ask fair perp fairHi fairLo qBid qAsk position pnl exit centre entry last
  const r = (t, pos, exit, entry, last) => ({ row: [t, 99, 101, 100, 100, 100, 100, 99.5, 100.5, pos, 0, exit, 100, entry, last], fills: [] });
  st.m.set(key(P, day), r(day, 0.0004, null, 99.8, 100.2));
  st.m.set(key(P, day + 60_000), r(day + 60_000, 0, null, null, 100.1));
  const b = await readBars({ list: st.list, tf: '1m', from: day, to: day + 2 * 60_000, book: 'nohang' });
  assert.equal(b.entry[0], 99.8, 'entry shown with no exit order'); assert.equal(b.xpos[0], 0.0004); assert.equal(b.exit[0], null);
  assert.equal(b.qAsk[0], 100.5, 'the closing ladder order the % is measured to');
  assert.equal(b.entry[1], null, 'flat: no entry');
  // 15m: one minute with an exit and one without: the exit minute wins
  st.m.set(key(P, day + 2 * 60_000), r(day + 2 * 60_000, -0.0002, 100.3, 100.9, 100.4));
  st.m.set(key(P, day + 3 * 60_000), r(day + 3 * 60_000, -0.0004, null, 101, 100.6));
  const q = await readBars({ list: st.list, tf: '15m', from: day, to: day + 4 * 60_000, book: 'nohang' });
  assert.equal(q.exit[0], 100.3); assert.equal(q.entry[0], 100.9); assert.equal(q.xpos[0], -0.0002);
});

await t('minute summary and backfill: older minutes get their summary, a few per call, from a cursor', async () => {
  const st = fakeStorage(), now = 1_800_000_000_000, m = now - (now % 60_000);
  for (let i = 3; i <= 7; i++) st.m.set(key('h1s:', m - i * 60_000), { cols: SNAPSHOT_COLS, rows: [row(m - i * 60_000, 100, 100 + i, 99), row(m - i * 60_000 + 100, 101, 99 + i, 98)] });
  st.m.set(key(H1_QUOTE_PREFIX, m - 7 * 60_000), { cols: ['t', 'qBid', 'qAsk', 'position', 'pnl'], rows: [[m - 7 * 60_000, 95, 105, 0.0002, 0.5]], fills: [[m - 7 * 60_000 + 1, 1, 95, 0.0002, 0]] });
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 3);
  assert.ok(st.m.get(key(H1_MIN_PREFIX, m - 3 * 60_000)) && !st.m.get(key(H1_MIN_PREFIX, m - 7 * 60_000)), 'PR #83: newest first');
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 2);
  const s7 = st.m.get(key(H1_MIN_PREFIX, m - 7 * 60_000));
  assert.deepEqual(s7.row, [m - 7 * 60_000, 101, 102, 106, 98, 107, 106, 95, 105, 0.0002, 0.5, null, null, null, null, null, null], 'rows before PR #77: no exit, centre, entry; no trade: no last price');
  assert.equal(s7.fills.length, 1);
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 0, 'down pass done');
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000, batch: 3 }), 0, 'then the oldest-first pass, nothing left');
  assert.equal([...st.m.keys()].filter((k) => k.startsWith(H1_MIN_PREFIX)).length, 5);
});

await t('PR #82: the last trade price per minute (close, high, low); summaries saved before it are rebuilt once', async () => {
  const st = fakeStorage(), now = 1_800_000_000_000, m = now - (now % 60_000) - 5 * 60_000;
  st.m.set(key('h1s:', m), { cols: SNAPSHOT_COLS, rows: [row(m, 100, 100, 100, 100.5), row(m + 100, 100, 100, 100, 102), row(m + 200, 100, 100, 100, 99), row(m + 300, 100, 100, 100, 101)] });
  st.m.set(key(H1_MIN_PREFIX, m), { row: [m, 100, 101, 100, 100, 100, 100, null, null, null, null, null, null, null], fills: [] });   // saved before PR #82
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000 }), 1);
  assert.deepEqual(st.m.get(key(H1_MIN_PREFIX, m)).row.slice(14), [101, 102, 99]);
  assert.equal(await backfillSummaries(st, { snapPrefix: 'h1s:', now, keepMs: 86_400_000 }), 0, 'once');
  // bars: candles of the last price; the open is the previous minute's close
  st.m.set(key(H1_MIN_PREFIX, m + 60_000), { row: [m + 60_000, 100, 101, 100, 100, 100, 100, null, null, null, null, null, null, null, 103, 104, 101], fills: [] });
  const b = await readBars({ list: st.list, tf: '1m', from: m, to: m + 120_000 });
  assert.deepEqual([b.lo, b.lh, b.ll, b.lc], [[101, 101], [102, 104], [99, 101], [101, 103]]);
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
  assert.deepEqual(out[key(H1_QUOTE_PREFIX, m)].fills, [[m + 300, -1, 101, 0.0002, 0, null, 0]]);
  assert.equal(out[key(H1_MIN_PREFIX, m)].row[7], 99);
  obs.stop();
});

await t('quoteRow: nearest paper bid and ask, position and PnL from the shadow maker', () => {
  const maker = { oms: { resting: () => [{ side: 'BUY', price: 99 }, { side: 'BUY', price: 98 }, { side: 'SELL', price: 102 }], position: 0.0002, pnl: (px) => px * 0 + 1.5 }, stats: { lastPx: 100, pnlStart: 0.5 } };
  assert.deepEqual(quoteRow(maker, 5), [5, 99, 102, 0.0002, 1, null, null, null, null]);
  // PR #77: the exit's price (size-weighted), our centre and the average entry
  const mk2 = { ...maker, oms: { ...maker.oms, resting: () => [{ side: 'SELL', price: 102, role: 'hang', remaining: 0.0002 }, { side: 'SELL', price: 105, role: 'hang', remaining: 0.0004 }] },
    last: { quoting: true, centre: { price: 100.123 } }, entry: { qty: 0.0006, px: 99.5 } };
  assert.deepEqual(quoteRow(mk2, 5).slice(6), [104, 100.12, 99.5]);
  assert.deepEqual(dashboardEntries(0, [], [], [], 100), {}, 'nothing to save, nothing saved');
  assert.equal(minuteSummary(0, null, null).row.length, 17);
});

await t('PR #78 monitor: bars carry the position, the exit price and the average entry at their close', async () => {
  const st = fakeStorage(), m = 1_800_000_000_000 - (1_800_000_000_000 % 900_000) - 3_600_000;
  st.m.set(key(H1_MIN_PREFIX, m), { row: [m, 99, 101, 100, 100, 100, 100, 98, 102, 0.0002, 0, 101.5, 100, 99], fills: [] });
  st.m.set(key(H1_MIN_PREFIX, m + 60_000), { row: [m + 60_000, 99, 101, 100, 100, 100, 100, 98, 102, 0.0004, 0, 101.2, 100, 99.3], fills: [] });
  st.m.set(key(H1_MIN_PREFIX, m + 120_000), { row: [m + 120_000, 99, 101, 100, 100, 100, 100, 98, 102, 0, 0, null, 100, null], fills: [] });
  st.m.set(key(H1_MIN_PREFIX, m + 180_000), { row: [m + 180_000, 99, 101, 100, 100, 100, 100, 98, 102, 0.0002, 0], fills: [] });   // before PR #77
  const b1 = await readBars({ list: st.list, tf: '1m', from: m, to: m + 240_000 });
  assert.deepEqual(b1.pos, [0.0002, 0.0004, 0, 0.0002]);
  assert.deepEqual(b1.exit, [101.5, 101.2, null, null], 'flat = no exit; older rows have none');
  assert.deepEqual(b1.entry, [99, 99.3, null, null]);
  const b15 = await readBars({ list: st.list, tf: '15m', from: m, to: m + 240_000 });
  assert.deepEqual([b15.pos[0], b15.exit[0], b15.entry[0], b15.xpos[0], b15.xpx[0]], [0.0002, 101.2, 99.3, 0.0004, 100],
    'PR #85: position at the close, but the exit from the bar\'s last minute with one (a position closed inside the bar still shows)');
});

await t('PR #78 colour-blind rule (Thierry): no green in the palette; buy/up/good blue, sell/down/bad red', async () => {
  const { DASHBOARD_HTML } = await import('../src/dashboard-page.js');
  const hexes = [...DASHBOARD_HTML.matchAll(/--([a-z0-9]+):#([0-9a-f]{6})/g)].map(([, k, h]) => [k, [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))]);
  assert.ok(hexes.length > 30);
  for (const [k, [r, g, b]] of hexes) assert.ok(!(g > r + 40 && g > b + 40), `--${k} is green`);
  for (const [k, [r, , b]] of hexes) if (k === 'buy' || k === 'ok') assert.ok(b > r + 80, `--${k} must be blue`);
  for (const [k, [r, , b]] of hexes) if (k === 'sell' || k === 'bad') assert.ok(r > b + 80, `--${k} must be red`);
  // PR #80: one set of timeframe buttons for every tab (Chart, Monitor, Stats); no separate Monitor or 6 h / 24 h / 7 days buttons
  assert.match(DASHBOARD_HTML, /data-tf="100ms"[\s\S]*data-tf="1s"[\s\S]*data-tf="1m"[\s\S]*data-tf="15m"[\s\S]*data-tf="1h"/);
  assert.doesNotMatch(DASHBOARD_HTML, /data-mtf=|data-win=/);
  for (const tab of ['chart', 'mon', 'tune', 'help']) assert.match(DASHBOARD_HTML, new RegExp(`data-tab="${tab}"`));
  for (const k of ['Max drawdown', 'Fees', 'Daily profit', 'Daily volume']) assert.ok(DASHBOARD_HTML.includes(`'${k}`), k);
});

// ---------- PR #66: tuning views ----------
await t('orders view: every order alive in the window (saved, unsaved, still resting), with fills; at most 2 h', async () => {
  const st = fakeStorage(), m = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
  const o = (placed, end, how, side = 1) => [placed, end, side, 100, 0.0002, how === 1 ? 0.0002 : 0, 0, how];
  st.m.set(key(H1_QUOTE_PREFIX, m - 3 * 3_600_000), { cols: [], rows: [], fills: [], orders: [o(m - 3 * 3_600_000, m - 3 * 3_600_000 + 5, 0)] });
  st.m.set(key(H1_QUOTE_PREFIX, m - 60_000), { cols: [], rows: [], fills: [[m - 30_000, 1, 100, 0.0002, 0, 100.02, 0.00001]], orders: [o(m - 61_000, m - 59_000, 0), o(m - 40_000, m - 30_000, 1), o(m - 20_000, m - 10_000, 2, -1)] });
  const r = await readOrders({ list: st.list, from: m - 5 * 3_600_000, to: m + 30_000, live: { minute: m, orders: [o(m + 1000, m + 2000, 3)], fills: [] },
    resting: [{ sentAt: m + 5000, side: 'SELL', price: 101, size: 0.0002, remaining: 0.0002, role: 'hang' }] });
  assert.equal(r.from, m + 30_000 - 2 * 3_600_000, 'clamped to 2 h');
  assert.deepEqual(r.orders.map((x) => x[7]), [0, 1, 2, 3, -1]);
  assert.deepEqual(r.orders[4].slice(1, 3), [null, -1]); assert.equal(r.orders[4][6], 1, 'exit');
  assert.equal(r.fills.length, 1);
  assert.deepEqual(orderRow({ sentAt: 1, side: 'BUY', price: 2, size: 0.0004, remaining: 0.0001, role: 'ladder' }, 9, 1), [1, 9, 1, 2, 0.0004, 0.0003, 0, 1]);
  // PR #99: a MarkoutBook fill (edge 1 bp; the reference moved 0, -1, ... bp for us) -> fill quality = edge + move
  assert.deepEqual(markRow({ at: 1, sg: -1, price: 100_000, size: 0.0002, edge: 1, mv: [0, -1, 2, 0.5, 1, -3], rpi: true, kind: 0 }), [1, -1, 100_000, 0.0002, 1, 3, 1, 0, 1.5, 2, -2, 1, 0]);
  assert.deepEqual(markRow({ at: 1, sg: 1, price: 100, size: 1, edge: null, mv: [1, 1, 1, 1, 1, 1], rpi: false }).slice(4), [null, null, null, null, null, null, null, 0, null], 'no centre at the fill: no quality');
});

await t('tuning: PnL split (spread + inventory - fees = total) across a restart, position vs limit, fill quality, activity per hour', async () => {
  const st = fakeStorage(), h0 = 1_800_000_000_000 - (1_800_000_000_000 % 3_600_000) - 3_600_000;   // a whole hour in UTC (= UTC+1)
  const sum = (t, pnl, run, extra = {}) => ({ row: [t, 99, 101, 100, 100, 100, 100, 99, 101, extra.pos ?? 0, pnl], fills: extra.fills || [], run, pos: [extra.lo ?? 0, extra.hi ?? 0], act: extra.act, marks: extra.marks });
  st.m.set(key(H1_MIN_PREFIX, h0 - 60_000), { row: [h0 - 60_000, 99, 101, 100, 100, 100, 100, null, null, 0, 5] });   // before PR #66: no run
  st.m.set(key(H1_MIN_PREFIX, h0), sum(h0, 1, 7, { act: [600, 600, 0, 10, 8, 0, 2400, 600] }));
  // A buy 0.0002 at 99.9 with the centre at 100 (spread +0.00002), fee 0.00001; PnL 1 -> 1.5 (+0.5).
  st.m.set(key(H1_MIN_PREFIX, h0 + 60_000), sum(h0 + 60_000, 1.5, 7, { pos: 0.0002, hi: 0.0002, fills: [[h0 + 61_000, 1, 99.9, 0.0002, 0, 100, 0.00001]], act: [600, 300, 2, 10, 8, 1, 1200, 300],
    marks: [[h0 + 61_000, 1, 99.9, 0.0002, 0.5, 2]] }));
  // PR #99: full markout rows; the one for a fill near the end of the window is saved 5 min later (after `to`).
  st.m.set(key(H1_MIN_PREFIX, h0 + 120_000), sum(h0 + 120_000, 1.5, 7, { marks: [[h0 + 62_000, -1, 100.1, 0.0002, 2, 1, 3, 1.5, 0.5, -1, -2, 0], [h0 + 63_000, 1, 99.9, 0.0002, 4, 3, 5, 3.5, 2.5, 3, 1, 1]] }));
  st.m.set(key(H1_MIN_PREFIX, h0 + 3_960_000), { row: [h0 + 3_960_000, 99, 101, 100, 100, 100, 100, null, null, 0, 0.2], marks: [[h0 + 3_690_000, 1, 99.9, 0.0002, 1, 1, 1, 1, 1, 5, 1, 0]] });
  // The engine restarted: a new run starts again from 0.2.
  st.m.set(key(H1_MIN_PREFIX, h0 + 3_600_000), sum(h0 + 3_600_000, 0.2, 9, { act: [600, 0, 0, 0, 0, 0, 0, 0] }));
  const p = await readPerf({ list: st.list, from: h0 - 120_000, to: h0 + 3_700_000, cfg: { maxPosition: 0.0004, lot: 0.0002 } });
  assert.deepEqual(p.pnl.total, [0, 0.5, 0.5, 0.7], 'from 0 at the window start; the restart adds its own PnL');
  assert.deepEqual(p.pnl.spread, [0, 0.00002, 0.00002, 0.00002]);
  assert.deepEqual(p.pnl.fees, [0, -0.00001, -0.00001, -0.00001]);
  p.pnl.t.forEach((_, i) => assert.ok(Math.abs(p.pnl.spread[i] + p.pnl.inventory[i] + p.pnl.fees[i] - p.pnl.total[i]) < 1e-9));
  assert.equal(p.limit, 0.0004); assert.equal(p.totals.maxAbs, 0.0002);
  assert.equal(p.pos.t.length, 5, 'position from every minute, older ones too (not the minutes after the window)');
  assert.equal(p.marks.length, 4, 'the late-saved mark of a fill inside the window counts'); assert.equal(p.totals.m10, 1.75);
  const h = p.activity.find((x) => x.t === h0);
  assert.deepEqual([h.fills, h.fastCancels, h.quotingPct, h.spreadBps, h.m60], [1, 2, 75, 8, 1]);
  // PR #99: the quality line (rolling average of the 1 min markout) and the curve, split by side and Pro / RPI
  // PR #102: the line starts once min(10, all) fills are in its average; reference = all fills; range fits the line
  assert.deepEqual(p.quality.t, [h0 + 3_690_000]);
  assert.deepEqual(p.quality.q, [2.33]);
  assert.equal(p.quality.avg, 2.33); assert.equal(p.quality.nAll, 3);
  assert.ok(p.quality.range[0] < 0 && p.quality.range[1] > 2.33);
  assert.equal(p.curve.last.n, 3);
  const K = p.curve;
  assert.deepEqual(K.s, [0, 1, 5, 10, 30, 60, 300]);
  assert.equal(K.all.n, 3, 'pre-PR #99 rows (6 columns) left out of the curve');
  assert.deepEqual(K.SELL.bp, [3, 2, 1.5, 1, 0.5, -1, -2]);
  assert.deepEqual(K.rpi.bp, [5, 4, 3.5, 3, 2.5, 3, 1]); assert.equal(K.pro.n, 2);
  assert.deepEqual(K.all.good, [100, 100, 100, 100, 100, 67, 67]);
  assert.equal(p.totals.quotingPct, 50);
  // PR #104: orders by cancel reason over the window; minutes before PR #104 (8 columns) have no reasons
  assert.deepEqual(p.orders, { placed: 20, filled: 1, cancelled: 16, cycle: 0, toxic: 0, pull: 0, byReason: 0 });
  st.m.set(key(H1_MIN_PREFIX, h0 + 180_000), sum(h0 + 180_000, 1.5, 7, { act: [600, 600, 1, 30, 25, 0, 0, 0, 20, 4, 1] }));
  const p2 = await readPerf({ list: st.list, from: h0 - 120_000, to: h0 + 3_700_000, cfg: { maxPosition: 0.0004, lot: 0.0002 } });
  assert.deepEqual(p2.orders, { placed: 50, filled: 1, cancelled: 41, cycle: 20, toxic: 4, pull: 1, byReason: 25 });
  // The unsaved minute counts too.
  const q = await readPerf({ list: st.list, from: h0, to: h0 + 3_800_000, live: { minute: h0 + 3_660_000, cols: SNAPSHOT_COLS, rows: [], qrows: [[h0 + 3_660_000, 99, 101, 0, 0.4, 9]], fills: [], marks: [], act: [10, 10, 0, 0, 0, 0, 40, 10] } });
  assert.equal(q.pnl.total[q.pnl.total.length - 1], 0.9);
});

await t('risk block (PR #81): account rows, margin at the start, leverage avg/max, drawdown per UTC day, limits', async () => {
  const st = fakeStorage(), D = 86_400_000, d0 = 1_800_000_000_000 - (1_800_000_000_000 % D) - D;   // two whole UTC days
  assert.deepEqual(acctRow({ account_value: '200', initial_margin_requirement: '5', maintenance_margin_requirement: '2.5', free_collateral: '195' }, 7), [7, 200, 5, 2.5, 195]);
  assert.deepEqual(acctRow({}, 7), [7, null, null, null, null], 'missing fields stay empty, never invented');
  st.m.set(key(H1_ACCT_PREFIX, d0), [d0, 100, 1, 0.5, 99]);
  st.m.set(key(H1_ACCT_PREFIX, d0 + D), [d0 + D, 200, 4, 2, 196]);
  // day 1: PnL 0 -> 3 -> 1 (drawdown 2); day 2: 1 -> 0.5 (drawdown 0.5). Position 0.001 BTC at 100,000 = $100.
  const pnls = [[d0, 0], [d0 + 60_000, 3], [d0 + D - 60_000, 1], [d0 + D, 1], [d0 + D + 60_000, 0.5]];
  for (const [t0, x] of pnls) { const tm = t0 - (t0 % 60_000); st.m.set(key(H1_MIN_PREFIX, tm), { row: [tm, 1, 1, 100_000, 1, 1, 1, 1, 1, 0.001, x], fills: [], run: 1, pos: [0, 0.001] }); }
  const p = await readPerf({ list: st.list, from: d0, to: d0 + D + 120_000, cfg: { maxPosition: 0.002, lot: 0.0002 } });
  const R = p.risk;
  assert.deepEqual(R.start, { t: d0, value: 100, imr: 1, mmr: 0.5, free: 99 }, 'margin at the start of the window');
  assert.equal(R.now.value, 200);
  assert.equal(R.leverage.max, 1, '$100 on $100 equity'); assert.equal(R.leverage.avg, 0.8, '1, 1, 1 on $100, then 0.5, 0.5 on $200');
  assert.deepEqual([R.daily.fullDays, R.daily.worst, R.daily.today], [1, 2, 0.5]);
  assert.deepEqual(R.atLimit, { usd: 200, leverage: 1 });
  assert.equal(R.marginMax, 100, 'PR #154: the largest position used, in $ (0.001 BTC × 100,000)');
  // the live panel: limits in force; no drawdown limit exists -> null ("not set")
  const L = livePanel(null, null, 1, { acct: [1, 200, 4, 2, 196], day: { date: 'x', start: 203 }, maxDailyLoss: '10', maxDrawdown: null });
  assert.deepEqual(L.risk, { account: { at: 1, value: 200, imr: 4, mmr: 2, free: 196 }, maxDailyLoss: 10, maxDrawdown: null, today: { date: 'x', start: 203, loss: 3, breached: false } });
  assert.equal(livePanel(null, null, 1).risk, undefined);
  for (const k of ['Margin used at start', 'Leverage avg · max', 'Daily loss limit', 'Drawdown limit from start', 'Worst day drawdown', 'Max leverage']) assert.ok(DASHBOARD_HTML.includes(`'${k}`), k);
});

await t('PR #82 Monitor: last trade candles, entry line, × at exit hits, nothing between the two charts, live push', async () => {
  const mon = DASHBOARD_HTML.slice(DASHBOARD_HTML.indexOf('<div id="monView"'), DASHBOARD_HTML.indexOf('<div id="tuneView"'));
  assert.match(mon, /<div id="monPrice"[^]*<\/div>\s*<div id="monPos"/, 'the two charts touch');
  assert.ok(mon.indexOf('class="legend"') > mon.indexOf('id="monPos"'), 'legend below both charts');
  assert.doesNotMatch(mon, /<h3>/);
  assert.match(DASHBOARD_HTML, /function lcandle/); assert.match(DASHBOARD_HTML, /title: 'entry'/); assert.match(DASHBOARD_HTML, /function drawHits/);
  assert.match(DASHBOARD_HTML, /monLive\(d, j\)/);
  const { LivePush } = await import('../src/live-push.js');
  const row = SNAPSHOT_COLS.map((c) => ({ t: 5, lastTrade: 99.5 }[c] ?? null));
  const maker = { oms: { resting: () => [{ side: 'SELL', price: 102, role: 'hang', remaining: 0.0002 }], position: 0.0002, pnl: () => 0 }, stats: {}, entry: { qty: 0.0002, px: 100 } };
  const f = new LivePush(() => ({ obs: { rows: [row] }, maker }), { setInterval: () => 1, clearInterval: () => {} }).frame(9);
  assert.deepEqual([f.last, f.exit, f.entry, f.position], [99.5, 102, 100, 0.0002]);
});

await t('PR #86 Monitor: paper orders as dots sized by relative size, and the view follows new bars at the live edge', () => {
  assert.match(DASHBOARD_HTML, /rel <= 1 \/ 3 \? 1\.6 : rel <= 2 \/ 3 \? 2\.6 : 3\.8/);
  assert.match(DASHBOARD_HTML, /keep\.to >= M\.n - 1/);
  assert.match(DASHBOARD_HTML, /tab === 'mon' && M\.charts \? M\.charts\.a : chart/);
});

await t('PR #89 Monitor: the paper orders resting now, live from the push (and the panel as fallback)', () => {
  assert.match(DASHBOARD_HTML, /M\.resting = p\.resting; M\.restAt = Date\.now\(\)/);
  assert.match(DASHBOARD_HTML, /resting now \(live\)/);
  assert.match(DASHBOARD_HTML, /long = blue, above 0; short = red, below 0/);
  assert.match(DASHBOARD_HTML, /value: r\.exit, color: r\.side < 0 \? C\('buy'\) : C\('sell'\)/, 'exit line by position too');
  assert.match(DASHBOARD_HTML, /var gap = side && mid \? \(\(x - mid\) \/ mid\) \* 100 : !q \? 0 : null;/, 'PR #91: flat = 0');
});

await t('PR #96 tiles: volume traded and fees out of gross, instead of position and per month', () => {
  assert.match(DASHBOARD_HTML, /k\('Daily volume'/, 'PR #154: daily volume in $ and × margin');
  assert.ok(DASHBOARD_HTML.includes("var eqA = (RK && ((RK.start && RK.start.value) || (RK.now && RK.now.value))) || (LA && LA.value), mg = eqA > 0 ? eqA : null;"), 'PR #154: margin = the account value, – when not read');
  assert.ok(DASHBOARD_HTML.includes("|| (LA && LA.value)"), 'PR #155: else the engine\'s latest account reading');
  assert.ok(DASHBOARD_HTML.includes('lev = RK.marginMax / mg'), 'PR #155: leverage from the largest position when the desk has no account rows');
  assert.match(DASHBOARD_HTML, /k\('Daily profit'/, 'PR #153: instead of APR');
  assert.doesNotMatch(DASHBOARD_HTML, /k\('APR/);
  assert.match(DASHBOARD_HTML, /' · % of gross'/);
  assert.doesNotMatch(DASHBOARD_HTML, /k\('Per month'/);
  assert.doesNotMatch(DASHBOARD_HTML, /k\('Position'/);
});

await t('PR #91: the page script parses (a comment once swallowed closing braces)', () => {
  const scripts = [...DASHBOARD_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length > 0);
  for (const js of scripts) new Function(js);   // throws a SyntaxError if the page would not run
});

await t('PR #91 Monitor: resting orders as dots only (no line to the axis); the % line sits at 0 when flat, no flat tag', () => {
  assert.doesNotMatch(DASHBOARD_HTML, /lineTo\(right, y\)/);
  assert.match(DASHBOARD_HTML, /rad = rel <= 1 \/ 3 \? 3\.5 : rel <= 2 \/ 3 \? 5 : 6\.5/);
  assert.doesNotMatch(DASHBOARD_HTML, /Flat now: no exit/);
  assert.match(DASHBOARD_HTML, /color: !r\.side \? C\('muted'\)/);
  assert.match(DASHBOARD_HTML, /title: 'martingale'/, 'the drawdown trigger as a series on the % chart');
  assert.match(DASHBOARD_HTML, /martingale timer in /, 'the 30 min timer');
  assert.match(DASHBOARD_HTML, /var mid = side < 0 && bid != null \? bid : side > 0 && ask != null \? ask/, 'long: from the best bid; short: from the best ask');
  assert.match(DASHBOARD_HTML, /the Pro best price that would hit it/);
});

await t('page (PR #66): 1 s refresh, a Chart and a Tuning tab, the order layer, no trading button', () => {
  assert.match(DASHBOARD_HTML, /}, 1000\);/);
  assert.match(DASHBOARD_HTML, /data-tab="tune"/);
  assert.match(DASHBOARD_HTML, /view: 'orders'/);
  assert.match(DASHBOARD_HTML, /view: 'perf'/);
  assert.doesNotMatch(DASHBOARD_HTML, /\$\{/);
});

await t('live push (PR #66): a frame every 250 ms with the newest row, paper quotes, resting orders, and new fills and ended orders once', async () => {
  const { LivePush, PUSH_MS } = await import('../src/live-push.js');
  assert.equal(PUSH_MS, 250);
  const obs = { rows: [row(1000, 100, 100.5, 100.7)], onRecord: null };
  const maker = { oms: { resting: () => [{ sentAt: 900, side: 'BUY', price: 99, size: 0.0002, remaining: 0.0002, role: 'ladder' }], position: 0, pnl: () => 0 }, stats: { lastPx: 100, pnlStart: 0 }, startedAt: 5, last: { quoting: true, centre: { price: 100.4 } } };
  let tick = null, stopped = false;
  const push = new LivePush(() => ({ obs, maker }), { setInterval: (fn, ms) => { assert.equal(ms, 250); tick = fn; return 1; }, clearInterval: () => { stopped = true; }, now: () => 1234 });
  const got = [];
  const ws = { send: (m) => got.push(JSON.parse(m)), addEventListener: (ev, fn) => { if (ev === 'close') ws.bye = fn; } };
  push.add(ws);
  assert.equal(got.length, 1, 'a first frame at once');
  assert.deepEqual([got[0].bid, got[0].ask, got[0].fair, got[0].perp, got[0].qBid, got[0].centre], [100, 101, 100.5, 100.7, 99, 100.4]);
  assert.deepEqual(got[0].resting, [[900, null, 1, 99, 0.0002, 0, 0, -1]]);
  obs.onRecord('fill', [1100, 1, 99, 0.0002, 0, 100.4, 0.00001]);
  obs.onRecord('order', [900, 1100, 1, 99, 0.0002, 0.0002, 0, 1]);
  tick(); tick();
  assert.equal(got[1].fills.length, 1); assert.equal(got[1].orders.length, 1);
  assert.equal(got[2].fills.length, 0, 'sent once');
  ws.bye();
  assert.ok(stopped, 'no viewer, no timer');
});

await t('live push ticket: made for a signed-in owner, refused when changed, expired or for another id', async () => {
  const { makeTicket, checkTicket } = await import('../src/live-push.js');
  const tk = await makeTicket(BOT, '222', 1000);
  assert.equal(await checkTicket(BOT, tk, { allowedIds: ['222'], now: 2000 }), true);
  assert.equal(await checkTicket(BOT, tk, { allowedIds: ['222'], now: 1000 + 5 * 60_000 + 1 }), false, 'expired');
  assert.equal(await checkTicket(BOT, tk, { allowedIds: ['333'], now: 2000 }), false, 'id no longer allowed');
  assert.equal(await checkTicket('other-token', tk, { allowedIds: ['222'], now: 2000 }), false);
  assert.equal(await checkTicket(BOT, tk.replace('222.', '333.'), { allowedIds: ['222', '333'], now: 2000 }), false, 'changed');
  assert.equal(await checkTicket(BOT, null, { allowedIds: ['222'] }), false);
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
  const none = await worker.fetch(req('/app/data'), env);   // PR #109: no Telegram data = the DTS app: asked to sign in
  assert.equal(none.status, 401);
  assert.equal((await none.json()).signin, true);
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
  // PR #66: the 1 s asks (lite=1) skip the pause flag; the views are passed on.
  const r2 = await worker.fetch(req('/app/data?tf=1m&from=1&to=2&lite=1&view=perf', { headers: { 'x-telegram-init-data': ok } }), env);
  assert.equal((await r2.json()).live.paused, undefined);
  assert.ok(engineCalls.includes('https://engine/chart?from=1&to=2&tf=1m&view=perf'));
});

await t('/app/ws (PR #66): needs a WebSocket and a valid ticket from /app/data; then it is passed to the engine', async () => {
  engineCalls.length = 0;
  const ok = initData({ auth_date: String(nowS), user: user(222) });
  const j = await (await worker.fetch(req('/app/data?tf=1m', { headers: { 'x-telegram-init-data': ok } }), env)).json();
  assert.match(j.ws, /^222\.\d+\.[0-9a-f]{64}$/);
  const up = { headers: { upgrade: 'websocket' } };
  assert.equal((await worker.fetch(req('/app/ws?ticket=' + j.ws), env)).status, 426, 'not a WebSocket');
  assert.equal((await worker.fetch(req('/app/ws?ticket=bad', up), env)).status, 403);
  assert.equal((await worker.fetch(req('/app/ws', up), env)).status, 403);
  engineCalls.length = 0;
  await worker.fetch(req('/app/ws?ticket=' + encodeURIComponent(j.ws), up), env);
  assert.deepEqual(engineCalls, ['https://engine/live']);
});

await t('Telegram /dashboard: sets the chat\'s Dashboard button and sends a button that opens /app', async () => {
  calls.length = 0;
  const secret = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${env.ADMIN_TOKEN}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await worker.fetch(req('/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { text: '/dashboard', chat: { id: 111 }, from: { id: 222 } } }) }), { ...env, TELEGRAM_ON: 'on' });   // PR #197: old Telegram path
  const menu = calls.find((c) => c.url.endsWith('/setChatMenuButton'));
  assert.equal(menu.body.menu_button.web_app.url, 'https://dts-bot.example.workers.dev/app');
  const msg = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.equal(msg.body.reply_markup.inline_keyboard[0][0].web_app.url, 'https://dts-bot.example.workers.dev/app');
});

await t('PR #101: chart series never repeat a time (two fills in one second broke the Fill quality line)', async () => {
  const { DASHBOARD_HTML: H } = await import('../src/dashboard-page.js');
  const src = H.slice(H.indexOf('  function series(t, v) {'), H.indexOf('    return out;\n  }', H.indexOf('  function series(t, v) {')) + '    return out;\n  }'.length);
  const series = new Function('toChart', `${src}; return series;`)((ms) => Math.floor(ms / 1000));
  assert.deepEqual(series([1000, 1200, 1900, 3000, 2500], [1, 2, 3, null, 4]), [{ time: 1, value: 3 }, { time: 2, value: 4 }]);
});

await t('PR #102: fill quality line skips the first noisy fills, scale ignores an early spike, "last 20" matches its last value', async () => {
  const { fillQuality } = await import('../src/dashboard.js');
  const row = (i, m60) => [i * 1000, 1, 100, 0.0002, 1, 1, 2, 1, 1, m60, 1, 0];
  const marks = [row(0, -25), row(1, 30), ...Array.from({ length: 40 }, (_, i) => row(i + 2, (i % 2 ? 1 : -1) * 0.5 + 0.2))];
  const { line, curve } = fillQuality(marks);
  assert.equal(line.t.length, marks.length - 9, 'first point once 10 fills are in');
  assert.equal(curve.last.n, 20); assert.equal(curve.last.bp[5], line.q[line.q.length - 1], 'table row "Last 20" = the line now');
  assert.equal(curve.all.bp[5], line.avg);
  // PR #204: the fill-kind split; rows saved before PR #204 (12 columns) count in All but in neither split
  const kinds = fillQuality([[1, 1, 100, 1, 1, 1, 2, 1, 1, -3, 1, 0, 1], [2, 1, 100, 1, 1, 1, 2, 1, 1, 4, 1, 0, 0], [3, 1, 100, 1, 1, 1, 2, 1, 1, -5, 1, 0, 2], [4, 1, 100, 1, 1, 1, 2, 1, 1, 9, 1, 0]]).curve;
  assert.equal(kinds.all.n, 4); assert.equal(kinds.trade.n, 1); assert.equal(kinds.book.n, 2); assert.equal(kinds.bookCxl.n, 1);
  assert.equal(kinds.book.bp[5], -4); assert.equal(kinds.trade.bp[5], 4);
  assert.ok(line.range[0] > -5 && line.range[1] < 10, `scale fits the recent values, not the -25 / +30 spike (${line.range})`);
});

await t('PR #103: same start, every book cut to when the youngest book started (PnL, fills, markouts, bars, orders)', async () => {
  const { bookStarts, sameStart, cutFrom, H1_QUOTE_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX } = await import('../src/dashboard.js');
  const st = fakeStorage(), h0 = 1_800_000_000_000 - (1_800_000_000_000 % 3_600_000);
  // Pro only from h0, Pro + RPI from h0 + 20 min, No hanging exit from h0 + 40 min.
  st.m.set(key(H1_QUOTE_PREFIX, h0), { rows: [] }); st.m.set(key(H1_QUOTE_PREFIX, h0 + 60_000), { rows: [] });
  st.m.set(key(H1_QUOTE_RPI_PREFIX, h0 + 1_200_000), { rows: [] });
  st.m.set(key(H1_QUOTE_NOHANG_PREFIX, h0 + 2_400_000), { rows: [] });
  const starts = await bookStarts({ list: st.list });
  assert.deepEqual(starts, { pro: h0, rpi: h0 + 1_200_000, nohang: h0 + 2_400_000, rpinohang: null });   // PR #107: a book with no row yet = null, not counted
  assert.equal(sameStart(starts), h0 + 2_400_000, 'the youngest book');
  assert.equal(sameStart(await bookStarts({ list: st.list, books: ['pro', 'rpi'] })), h0 + 1_200_000, 'only the running books count');
  assert.equal(sameStart({ pro: null }), null);
  assert.deepEqual(cutFrom(h0, h0 + 3_600_000, null), { from: h0, cut: null });
  assert.deepEqual(cutFrom(h0, h0 + 3_600_000, h0 + 600_000), { from: h0 + 600_000, cut: h0 + 600_000 });
  assert.deepEqual(cutFrom(h0, h0 + 3_600_000, h0 + 3_590_000), { from: h0, cut: null }, 'a window that ends before the start is left uncut');
  // The Pro book's minutes: a fill and a PnL rise before the cut, another after it.
  const since = h0 + 1_800_000;
  const sum = (t, pnl, fills = [], marks = []) => ({ row: [t, 99, 101, 100, 100, 100, 100, 99, 101, 0, pnl, null, null, null, 100, 100, 100], fills, run: 1, pos: [0, 0], marks });
  for (let i = 0; i < 60; i++) {
    const t = h0 + i * 60_000;
    const fills = i === 10 || i === 50 ? [[t + 1000, 1, 99.9, 0.0002, 0, 100, 0.00001]] : [];
    const marks = i === 10 || i === 50 ? [[t + 1000, 1, 99.9, 0.0002, 1, 1, 1, 1, 1, i, 1, 0]] : [];
    st.m.set(key(H1_MIN_PREFIX, t), sum(t, i < 30 ? i * 0.1 : 3 + (i - 30) * 0.01, fills, marks));
  }
  const all = await readPerf({ list: st.list, from: h0, to: h0 + 3_600_000 });
  const cut = await readPerf({ list: st.list, from: h0, to: h0 + 3_600_000, since });
  assert.equal(all.cut, null); assert.equal(cut.cut, since);
  assert.equal(all.marks.length, 2); assert.equal(cut.marks.length, 1, 'markouts before the start are left out');
  assert.ok(cut.pnl.t[0] >= since - 60_000, 'PnL starts at the cut');
  assert.equal(cut.pnl.total[0], 0);
  assert.ok(Math.abs(cut.totals.pnl - 0.29) < 1e-9, `PnL counted from the cut only (${cut.totals.pnl})`);
  assert.ok(Math.abs(all.totals.pnl - 3.29) < 1e-9, "uncut: from the window start");
  assert.equal(cut.totals.volume, Math.round(99.9 * 0.0002 * 100) / 100, 'one fill after the cut');
  // Bars: a 1h bar keeps its round start, but holds only the minutes and fills after the cut.
  const b = await readBars({ list: st.list, tf: '1h', from: h0, to: h0 + 3_600_000, since });
  assert.equal(b.cut, since);
  assert.equal(b.fills.length, 1); assert.ok(b.fills[0][0] >= since);
  const b1 = await readBars({ list: st.list, tf: '1m', from: h0, to: h0 + 3_600_000, since });
  assert.equal(b1.t[0], since, 'the 1m chart starts at the cut');
  const bAll = await readBars({ list: st.list, tf: '1m', from: h0, to: h0 + 3_600_000 });
  assert.equal(bAll.t[0], h0); assert.equal(bAll.cut, null);
  // Orders: none from before the cut.
  st.m.set(key(H1_MIN_NOHANG_PREFIX, h0), sum(h0, 0));
  const ord = (t) => [t, t + 5000, 1, 99, 0.0002, 0, 0, 0];
  st.m.set(key(H1_QUOTE_PREFIX, h0 + 600_000), { rows: [], orders: [ord(h0 + 600_000)], fills: [] });
  st.m.set(key(H1_QUOTE_PREFIX, since + 60_000), { rows: [], orders: [ord(since + 60_000)], fills: [] });
  const o = await readOrders({ list: st.list, from: h0, to: h0 + 3_600_000, since });
  assert.deepEqual(o.orders.map((x) => x[0]), [since + 60_000]);
});

await t('PR #103: the page has the Same start switch (on by default), sends same=1 and shows the start in use', async () => {
  assert.ok(DASHBOARD_HTML.includes('id="same" class="on"'));
  assert.ok(DASHBOARD_HTML.includes('if (state.same) params.same = 1;'));
  assert.ok(!DASHBOARD_HTML.includes('Same start: all books from '), 'PR #153: the long note is gone; the window line starts at the cut');
  assert.ok(DASHBOARD_HTML.includes("localStorage.setItem('dts.same'"));
});

await t('PR #112/#113: a Commands tab links to /m, shown only in the DTS app (not inside Telegram)', () => {
  assert.match(DASHBOARD_HTML, /<a id="toM" href="\/m#cmd" style="display:none">Commands<\/a>/);
  assert.match(DASHBOARD_HTML, /if \(inApp\) \$\('toM'\)\.style\.display = '';/);
  assert.ok(!/<button[^>]*id="toM"/.test(DASHBOARD_HTML), 'a link, not a tab button (the tab switcher handles buttons)');
});

if (fails) { console.log(`\n${fails} FAILED`); process.exit(1); }
console.log('\ndashboard tests passed');
