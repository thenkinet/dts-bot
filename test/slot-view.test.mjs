// slot-view.test.mjs: the strategy slots on the dashboard (slot-view.js; Thierry: "Can I follow the qmm strategy in
// paper mode on my dashboard").
import assert from 'node:assert/strict';
import { SlotView, attachSlotRecords } from '../src/slot-view.js';
import { SLOT_IDS, STRATEGY_SLOTS, STRATEGIES } from '../src/slots.js';
import { SLOT_VIEWS, parseView, parseBook, bookPrefixes, dashboardEntries, chartData, chartReads, livePanel, QUOTE_COLS } from '../src/dashboard.js';
import { DASHBOARD_HTML } from '../src/dashboard-page.js';
import { BookRecorder } from '../src/recorder.js';
import { StrategyRunner } from '../src/runner.js';
import { PaperOms } from '../src/paper-oms.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { prefixOf } from '../desk/src/recorder.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A slot (fsq, the fixed-spread quoter) on a market we drive by hand, recorded like a book.
function setup(id = 'fsq') {
  const mk = { fair: 60_000, now: 1_800_000_000_000 };
  const market = { gate: () => ({ ok: true, reasons: [] }), snapshot: () => ({ apiVamp: mk.fair, apiBid: mk.fair - 50, apiAsk: mk.fair + 50, reference: { price: mk.fair } }) };
  const s = STRATEGY_SLOTS.find((x) => x.id === id);
  const oms = new PaperOms({ makerFeeBps: 0.5, idPrefix: id, now: () => mk.now });
  const r = new StrategyRunner({ ...s, account: 'solo' }, { strategy: STRATEGIES[s.strategy], market, oms, now: () => mk.now, bookCross: false });
  const obs = { rows: [], books: new Map(), feed: { reference: () => ({ price: mk.fair }) },
    addBook(name) { let b = this.books.get(name); if (!b) this.books.set(name, (b = new BookRecorder(this, name))); return b; } };
  const view = attachSlotRecords(obs, r);
  const step = (ms) => { const end = mk.now + ms; while (mk.now < end) { mk.now += 100; r.tick(mk.now); obs.books.get(id).tick(mk.now, mk.now - (mk.now % 1000)); } };
  return { mk, oms, r, obs, view, step, sink: obs.books.get(id) };
}

await t('the dashboard\'s slot list = the engine\'s slots (slots.js); a slot is a view, not a /quotes book', () => {
  assert.deepEqual([...SLOT_VIEWS].sort(), [...SLOT_IDS].sort());
  assert.equal(parseView('qmm'), 'qmm');
  assert.equal(parseView('rpi'), 'rpi');
  assert.equal(parseView('nope'), 'pro');
  assert.equal(parseBook('qmm'), 'pro', '/quotes unchanged');
  assert.deepEqual(bookPrefixes('qmm'), { q: 'h1qs:qmm:', m: 'h1ms:qmm:' });
  assert.deepEqual(bookPrefixes('pro'), { q: 'h1q:', m: 'h1m:' }, 'the books keep their keys');
  assert.equal(prefixOf('h1qs:qmm:001800000000000'), 'h1qs:qmm:', 'the desk keeps and copies them');
  assert.equal(prefixOf('h1ms:qmm:001800000000000'), 'h1ms:qmm:');
});

await t('records: quote rows, orders, fills (with the centre), average entry, activity, like a book', () => {
  const { mk, oms, view, step, sink } = setup();
  step(2000);
  const bid = oms.resting().find((o) => o.side === 'BUY');
  assert.ok(bid, 'quoting');
  oms.onTrade({ at: mk.now + 1, px: bid.price - 1, sz: 1, side: 'SELL' });
  assert.equal(sink.fills.length, 1, 'the fill is recorded');
  const f = sink.fills[0];
  assert.equal(f[1], 1); assert.equal(f[2], bid.price); assert.equal(f[5], 60_000, 'centre = the fair price the slot saw');
  assert.equal(view.entry.qty, bid.size); assert.ok(Math.abs(view.entry.px - bid.price) < 1e-6);
  step(2000);
  assert.ok(sink.qrows.length >= 3, 'one quote row a second');
  const q = sink.qrows[sink.qrows.length - 1];
  assert.equal(q.length, QUOTE_COLS.length);
  assert.equal(q[3], bid.size, 'position');
  assert.equal(q[8], Math.round(bid.price * 100) / 100, 'entry');
  assert.equal(q[6], null, 'no hanging exit');
  assert.ok(q[1] < 60_000 && q[2] > 60_000, 'nearest bid and ask');
  const act = sink.actRow(false);
  assert.ok(act[0] > 0 && act[5] === 1, 'steps and fills this minute');
  assert.ok(sink.orders.some((o) => o[7] === 1), 'the filled order is recorded when it leaves the book');
});

await t('average entry: adds average in, reductions keep it, crossing flat restarts it', () => {
  const v = new SlotView({ oms: { resting: () => [] }, slot: { budget: { maxLots: 2, lot: 0.0002 } } });
  v.onFill({ side: 'BUY', size: 0.0002, price: 100 }); v.onFill({ side: 'BUY', size: 0.0002, price: 110 });
  assert.equal(v.entry.qty, 0.0004); assert.equal(v.entry.px, 105);
  v.onFill({ side: 'SELL', size: 0.0002, price: 120 }); assert.equal(v.entry.px, 105);
  v.onFill({ side: 'SELL', size: 0.0004, price: 90 }); assert.equal(v.entry.qty, -0.0002); assert.equal(v.entry.px, 90);
  v.onFill({ side: 'BUY', size: 0.0002, price: 95 }); assert.equal(v.entry.qty, 0); assert.equal(v.entry.px, null);
  assert.deepEqual(v.cfg, { maxPosition: 0.0004, lot: 0.0002 });
});

await t('saved and read back: the Chart view of a slot shows its quotes and fills (same reader as the books)', async () => {
  const { mk, oms, step, sink } = setup();
  const t0 = mk.now - (mk.now % 60_000);
  step(3000);
  const bid = oms.resting().find((o) => o.side === 'BUY');
  oms.onTrade({ at: mk.now + 1, px: bid.price - 1, sz: 1, side: 'SELL' });
  step(3000);
  const rows = [];
  for (let k = 0; k < 60; k++) { const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null])); Object.assign(r, { t: t0 + k * 1000, bid: 59_950, ask: 60_050, fair: 60_000 }); rows.push(SNAPSHOT_COLS.map((c) => r[c])); }
  const d = sink.drain();
  const entries = { [`h1s:${String(t0).padStart(15, '0')}`]: { cols: SNAPSHOT_COLS, rows }, ...dashboardEntries(t0, rows, d.qrows, d.fills, 100, { orders: d.orders, marks: d.marks, act: d.act, prefixes: bookPrefixes('fsq') }) };
  assert.ok(Object.keys(entries).some((k) => k.startsWith('h1qs:fsq:')) && Object.keys(entries).some((k) => k.startsWith('h1ms:fsq:')));
  const store = new Map(Object.entries(entries).sort());
  const list = async ({ prefix, start, end, limit, reverse }) => {
    let ks = [...store.keys()].filter((k) => k.startsWith(prefix) && (!start || k >= start) && (!end || k < end));
    if (reverse) ks.reverse(); if (limit) ks = ks.slice(0, limit);
    return new Map(ks.map((k) => [k, store.get(k)]));
  };
  const out = await chartData({ list, q: { book: 'fsq', from: String(t0), to: String(t0 + 60_000) }, now: t0 + 60_000 });
  assert.equal(JSON.stringify(out).includes(String(bid.price)), true, 'the slot\'s fill price is in the view');
  const pro = await chartData({ list, q: { from: String(t0), to: String(t0 + 60_000) }, now: t0 + 60_000 });
  assert.equal(JSON.stringify(pro).includes(String(bid.price)), false, 'the Pro only book does not show it');
  const perf = await chartData({ list, q: { book: 'fsq', view: 'perf', from: String(t0), to: String(t0 + 60_000) }, now: t0 + 60_000, cfg: { maxPosition: 0.0004, lot: 0.0002 } });
  assert.ok(!perf.error, 'the Stats view reads the slot');
  const bars = await chartData({ list, q: { book: 'fsq', tf: '1m', to: String(t0 + 60_000) }, now: t0 + 60_000 });
  assert.ok(!bars.error, 'the candles view reads the slot');
  assert.ok(chartReads({ book: 'fsq' }, t0 + 60_000).prefixes.includes('h1qs:fsq:'), 'the desk answers only when it holds the slot\'s keys');
});

await t('side panel: position, limit, PnL, resting orders; no martingale', () => {
  const { view, step } = setup('qmm');
  step(1000);
  const p = livePanel(null, view, Date.now()).paper;
  assert.equal(p.limit, view.cfg.maxPosition);
  assert.equal(p.marti, null);
  assert.ok(Array.isArray(p.resting));
  assert.equal(typeof p.pnl, 'number');
});

await t('page: one hidden button per slot (qmm first), shown when running; Monitor hidden for a slot', () => {
  const bar = DASHBOARD_HTML.match(/<div class="bar hidden" id="slotBar">(.*?)<\/div>/)[1];
  assert.deepEqual([...bar.matchAll(/data-book="([a-z]+)" class="hidden"/g)].map((m) => m[1]), ['qmm', ...SLOT_VIEWS.filter((x) => x !== 'qmm')]);
  assert.match(DASHBOARD_HTML, /function slotBar\(running\)/);
  assert.match(DASHBOARD_HTML, /mon\.classList\.toggle\('hidden', slot\)/);
});

if (fails) { console.log(`${fails} failed`); process.exit(1); }
