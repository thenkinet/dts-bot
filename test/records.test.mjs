// PR #122: exchange-style trading records (ledger.js), the technical log (logbook.js), reconciliation (reconcile.js)
// and their archive datasets.
import assert from 'node:assert/strict';
import { Ledger, paperLedgerHooks, paradexOrderEvent, paradexFillEvent, paradexPosition, paradexOpenOrders, LEDGER_NAMES, ledgerPrefix } from '../src/ledger.js';
import { LogBook, levelOf, describeLogs, readable, LOG_PREFIX, LOG_COLS } from '../src/logbook.js';
import { compareAccount, compareHour, describeHourDiffs } from '../src/reconcile.js';
import { PaperOms } from '../src/paper-oms.js';
import { minuteDatasets, DTS_PREFIXES } from '../src/archive/source-dts.js';
import { h1Key } from '../src/recorder.js';
import { paradexAccountSource } from '../src/archive/source-paradex-account.js';
import { SOURCES } from '../src/archive/sources.js';
import { ORDER_HISTORY, TRADE_HISTORY, POSITIONS, OPEN_ORDERS, LOGS, csvCell } from '../src/archive/schemas.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

await t('ledger: average-cost position, realised PnL at the average, flip opens at the fill price', () => {
  const l = new Ledger('x');
  l.fill({ t: 1, id: 'f1', side: 'BUY', price: 100, size: 2, fee: 0.1 });
  l.fill({ t: 2, id: 'f2', side: 'BUY', price: 110, size: 2, fee: 0.1 });
  assert.equal(l.size, 4); assert.equal(l.avg, 105);
  l.fill({ t: 3, id: 'f3', side: 'SELL', price: 120, size: 1, fee: 0 });
  assert.equal(l.size, 3); assert.equal(l.realised, 15); assert.equal(l.avg, 105);
  l.fill({ t: 4, id: 'f4', side: 'SELL', price: 100, size: 5, fee: 0 });
  assert.equal(l.size, -2); assert.equal(l.realised, 0); assert.equal(l.avg, 100, 'flipped short at 100');
  const d = l.drain(60_000, 90);
  assert.equal(d.fills.length, 4);
  assert.deepEqual(d.positions[0], [60_000, -2, 100, 90, 20, 0, 0.2], 'short 2 from 100, mark 90 -> +20');
  assert.equal(l.drain(120_000, 90).fills.length, 0, 'events start again each minute');
});

await t('paper book: NEW, OPEN, part fill, CLOSED with reason, same tables as an exchange', () => {
  const l = new Ledger('pro');
  const oms = new PaperOms({ ackMs: 10, cancelMs: 5, makerFeeBps: 1 });
  oms.records = paperLedgerHooks(l);
  const a = oms.place({ side: 'BUY', price: 100, size: 2 }, 1000);
  const b = oms.place({ side: 'SELL', price: 101, size: 1, role: 'rpi' }, 1000);
  oms.onTrade({ at: 1020, px: 99.9, sz: 0.5, side: 'SELL' }); // part fill of the bid (PR #165: one tick through)
  let d = l.drain(59_999, 100.5);
  assert.deepEqual(d.orders.map((r) => [r[1], r[2], r[7]]), [[a, 'NEW', 2], [a, 'OPEN', 2], [b, 'NEW', 1], [b, 'OPEN', 1], [a, 'OPEN', 1.5]]);
  assert.equal(d.fills.length, 1);
  assert.deepEqual(d.fills[0].slice(2, 8), [a, 'BUY', 100, 0.5, 0.005, 'MAKER']);
  assert.deepEqual(d.open.map((r) => [r[1], r[6]]), [[a, 1.5], [b, 1]], 'open orders with what is left');
  assert.ok(d.open[1][7].includes('RPI'), 'RPI flag');
  assert.deepEqual(d.positions[0].slice(1, 3), [0.5, 100]);
  oms.cancel(b, 2000); oms.sweep(2010);
  oms.onTrade({ at: 2020, px: 99, sz: 5, side: 'SELL' });       // fills the rest of the bid
  d = l.drain(119_999, 100);
  assert.deepEqual(d.orders.map((r) => [r[1], r[2], r[9]]), [[b, 'CLOSED', 'USER_CANCELED'], [a, 'CLOSED', 'FILLED']]);
  assert.equal(d.open.length, 0);
  assert.equal(d.positions[0][1], 2);
});

await t('real account: Paradex messages and REST answers mapped onto the ledger', () => {
  const o = paradexOrderEvent({ id: 'o1', market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', price: '90000', size: '0.001', remaining_size: '0', status: 'CLOSED', instruction: 'POST_ONLY', last_updated_at: 5, created_at: 1 }, 9);
  assert.deepEqual([o.status, o.reason, o.flags, o.t, o.placed], ['CLOSED', 'FILLED', 'POST_ONLY', 5, 1]);
  assert.equal(paradexOrderEvent({ id: 'o2', status: 'CLOSED', remaining_size: '0.001', size: '0.001', cancel_reason: 'USER_CANCELED' }, 9).reason, 'USER_CANCELED');
  const f = paradexFillEvent({ id: 'f1', order_id: 'o1', side: 'BUY', price: '90000', size: '0.001', fee: '0.009', liquidity: 'MAKER', fill_type: 'FILL', created_at: 4 }, 9);
  assert.deepEqual([f.t, f.orderId, f.rpi], [4, 'o1', false]);
  assert.deepEqual(paradexPosition({ results: [{ market: 'BTC-USD-PERP', side: 'SHORT', size: '0.002', average_entry_price: '91000', unrealized_pnl: '1', status: 'OPEN' }] }, 'BTC-USD-PERP').size, -0.002);
  assert.equal(paradexPosition({ results: [] }, 'BTC-USD-PERP'), null, 'flat');
  assert.deepEqual(paradexOpenOrders({ results: [{ id: 'o3', market: 'BTC-USD-PERP', side: 'SELL', price: '95000', size: '0.001', remaining_size: '0.001', status: 'OPEN' }, { id: 'o4', market: 'ETH-USD-PERP', status: 'OPEN' }] }, 'BTC-USD-PERP').map((x) => x.id), ['o3']);
});

await t('live reconciliation: first reading sets the start; a difference counts after 2 minutes, then our records adopt Paradex', () => {
  const l = new Ledger('paradex'), st = {};
  const snap = (size, open = []) => ({ position: size ? { size, avgEntry: 90000 } : null, open });
  let r = compareAccount(l, snap(0.001, [{ id: 'o1', side: 'BUY', price: 89000, size: 0.001, remaining: 0.001 }]), st);
  assert.equal(r.first, true); assert.equal(l.size, 0.001); assert.ok(l.open.has('o1'));
  r = compareAccount(l, snap(0.001, [{ id: 'o1', side: 'BUY', price: 89000, size: 0.001, remaining: 0.001 }]), st);
  assert.equal(r.diffs.length, 0);
  // A fill we missed: Paradex says 0.002 and the order is gone.
  r = compareAccount(l, snap(0.002), st);
  assert.equal(r.alert, null, 'first minute: maybe still on its way');
  assert.equal(r.diffs.length, 2);
  r = compareAccount(l, snap(0.002), st);
  assert.equal(r.alert.level, 'critical', 'a position difference is critical');
  assert.match(r.alert.text, /Position: ours 0\.001, Paradex 0\.002/);
  assert.match(r.alert.text, /Nothing was sent to Paradex/);
  assert.equal(l.size, 0.002, 'adopted'); assert.equal(l.open.size, 0);
  assert.equal(compareAccount(l, snap(0.002), st).diffs.length, 0, 'in step again');
  // An order we don't know: a warning only.
  compareAccount(l, snap(0.002, [{ id: 'o9', side: 'SELL', price: 95000, size: 0.001, remaining: 0.001 }]), st);
  r = compareAccount(l, snap(0.002, [{ id: 'o9', side: 'SELL', price: 95000, size: 0.001, remaining: 0.001 }]), st);
  assert.equal(r.alert.level, 'warning'); assert.match(r.alert.text, /o9: open on Paradex/);
});

await t('hourly reconciliation: missing, extra and different fills; final order status', () => {
  const ours = { fills: [[1, 'f1', 'o1', 'BUY', 100, 1, 0.01, 'MAKER', ''], [2, 'f2', 'o2', 'SELL', 101, 1, 0.01, 'MAKER', '']],
    orders: [[1, 'o1', 'CLOSED', 'BUY'], [2, 'o2', 'OPEN', 'SELL']] };
  const theirs = { fills: [{ id: 'f1', price: 100, size: 1, fee: 0.02 }, { id: 'f3', side: 'BUY', price: 99, size: 1 }],
    orders: [{ id: 'o1', status: 'CLOSED', t: 5 }, { id: 'o2', status: 'CLOSED', t: 6 }, { id: 'o5', status: 'CLOSED', t: 99 }] };
  const d = compareHour(ours, theirs, 50);
  assert.deepEqual(d.map((x) => [x[0], x[1]]), [['fill-fee', 'f1'], ['fill-missing', 'f3'], ['fill-extra', 'f2'], ['order-status', 'o2']], 'o5 changed after the hour: later');
  assert.match(describeHourDiffs(d, 0), /4 difference/);
  assert.deepEqual(compareHour({ fills: [], orders: [] }, { fills: [], orders: [] }), []);
});

await t('technical log: console lines kept with a level, JSON fields as detail; /logs text', () => {
  let now = 1000;
  const b = new LogBook({ now: () => now });
  b.add('log', [JSON.stringify({ event: 'h1.save_failed', error: 'x' })]);
  b.add('log', [JSON.stringify({ event: 'engine.busy', p99: 3 })]);
  b.add('log', [JSON.stringify({ event: 'alert.sent', level: 'critical', text: 'MAX_DAILY_LOSS' })]);
  b.add('error', ['plain', new Error('boom')]);
  b.add('log', [JSON.stringify({ event: 'socket.reconnect', name: 'paradex' })]);
  assert.deepEqual(b.lines.map((r) => [r[1], r[3]]), [['error', 'h1.save_failed'], ['info', 'engine.busy'], ['critical', 'alert.sent'], ['error', 'text'], ['warning', 'socket.reconnect']]);
  assert.equal(b.lines[0][4], '{"error":"x"}');
  assert.match(b.lines[3][4], /Error: boom/);
  b.addRows([[2000, 'info', 'worker', 'command', '{"cmd":"/status"}'], ['bad']]);
  assert.equal(b.lines.length, 6, 'a malformed row is dropped');
  const rows = b.drain().rows;
  assert.equal(b.lines.length, 0);
  const text = describeLogs(rows);
  assert.match(text, /6 lines: 1 critical, 2 errors, 1 warnings, 2 info/);
  assert.match(text, /socket\.reconnect/);
  assert.equal(levelOf('log', { event: 'command', level: 'warning' }), 'warning');
});

await t('archive: records and log as datasets with the shared columns (real account under paradex, paper under dts)', () => {
  assert.ok(LEDGER_NAMES.every((n) => DTS_PREFIXES.includes(ledgerPrefix(n))) && DTS_PREFIXES.includes(LOG_PREFIX), 'the engine read call allows them');
  const v = { orders: [[5, 'o1', 'NEW', 'BUY', 'LIMIT', 100, 1, 1, 'POST_ONLY', '']], fills: [[6, 'f1', 'o1', 'BUY', 100, 1, 0.01, 'MAKER', '']],
    positions: [[59_999, 1, 100, 101, 1, 0, 0.01]], open: [] };
  const real = minuteDatasets('ledger', [['h1r:paradex:000000000000000', v]], { market: 'BTC-USD-PERP', book: 'paradex' });
  assert.deepEqual(Object.keys(real).sort(), ['account-open-orders', 'account-order-history', 'account-positions', 'account-trade-history']);
  assert.equal(real['account-order-history'].venue, 'paradex');
  assert.equal(real['account-order-history'].cols, ORDER_HISTORY);
  assert.equal(real['account-order-history'].lines[0], 'paradex,BTC-USD-PERP,paradex,5,o1,NEW,BUY,LIMIT,100,1,1,POST_ONLY,');
  assert.equal(real['account-trade-history'].cols, TRADE_HISTORY);
  assert.equal(real['account-positions'].cols, POSITIONS);
  assert.equal(real['account-open-orders'].cols, OPEN_ORDERS);
  const paper = minuteDatasets('ledger', [['h1r:rpi:000000000000000', v]], { market: 'BTC-USD-PERP', book: 'rpi' });
  assert.ok(paper['paper-rpi-trade-history'] && paper['paper-rpi-trade-history'].venue === 'dts');
  assert.equal(paper['paper-rpi-positions'].lines[0], 'dts,BTC-USD-PERP,rpi,59999,1,100,101,1,0,0.01');
  const logs = minuteDatasets('logs', [['h1e:000000000000000', { cols: LOG_COLS, rows: [[1, 'error', 'engine', 'x.failed', '{"a":1,"b":"c"}']] }]], { market: 'BTC-USD-PERP' });
  assert.equal(logs.logs.cols, LOGS);
  assert.equal(logs.logs.lines[0], '1,error,engine,x.failed,"{""a"":1,""b"":""c""}"', 'JSON quoted for CSV');
  assert.equal(csvCell('a\nb'), '"a\nb"');
});

await t('archive: Paradex account history source, hourly, with the reconciliation dataset and an alert on differences', async () => {
  assert.ok(SOURCES.includes(paradexAccountSource));
  assert.equal(paradexAccountSource.enabled({ PARADEX_ACCOUNT: 'a', PARADEX_PRIVATE_KEY: 'k' }), true);
  assert.equal(paradexAccountSource.enabled({}), false, 'no keys: off');
  assert.equal(paradexAccountSource.enabled({ PARADEX_ACCOUNT: 'a', PARADEX_PRIVATE_KEY: 'k', ARCHIVE_ACCOUNT_HISTORY: 'off' }), false);
  const now = Date.parse('2026-12-04T12:15:00Z');
  const { first, last } = paradexAccountSource.range({}, now);
  assert.equal(new Date(last).toISOString(), '2026-12-04T11:00:00.000Z');
  assert.equal((last - first) / 3_600_000, 7 * 24 - 1);
  const hour = last;
  const out = await paradexAccountSource.collect(hour, {
    market: 'BTC-USD-PERP',
    readAccount: async (from, to) => { assert.equal(to - from, 3_600_000); return { fills: [{ id: 'f1', order_id: 'o1', side: 'BUY', price: '100', size: '1', fee: '0.01', liquidity: 'MAKER', created_at: hour + 5 }], orders: [] }; },
    readRange: async (prefix) => { assert.equal(prefix, 'h1r:paradex:'); return Array.from({ length: 60 }, (_, i) => [h1Key(prefix, hour + i * 60_000), { fills: [], orders: [] }]); },
  });
  assert.equal(out['account-trade-history-paradex'].lines[0], `paradex,BTC-USD-PERP,paradex,${hour + 5},f1,o1,BUY,100,1,0.01,MAKER,`);
  assert.deepEqual(out['account-reconcile'].lines, [`paradex,BTC-USD-PERP,paradex,${hour},fill-missing,f1,,BUY 1 @ 100`]);
  const q = paradexAccountSource.quality(out, {}, hour);
  assert.equal(q.differences, 1);
  assert.match(q.alert, /1 difference/);
  // PR #126: an hour our records do not cover (before they began) is copied but not compared: no warning.
  const early = await paradexAccountSource.collect(hour, { market: 'BTC-USD-PERP',
    readAccount: async () => ({ fills: [], orders: [{ id: 'o9', status: 'CLOSED', side: 'BUY', size: '1', remaining_size: '1', cancel_reason: 'USER_CANCELED', last_updated_at: hour + 9 }] }),
    readRange: async (prefix) => [[h1Key(prefix, hour + 59 * 60_000), { fills: [], orders: [] }]] });
  assert.equal(early['account-reconcile'], undefined, 'not compared');
  assert.equal(early['account-order-history-paradex'].lines.length, 1, 'still copied');
  assert.equal(paradexAccountSource.quality(early, {}, hour).alert, undefined);
});

await t('/logs: an alert shows its own text, other lines their fields without the level (PR #126)', () => {
  assert.equal(readable(JSON.stringify({ level: 'warning', text: 'LIQUIDITY: Paradex mid is 61.2 bp\nfrom the mark' })), 'LIQUIDITY: Paradex mid is 61.2 bp from the mark');
  assert.equal(readable(JSON.stringify({ level: 'warning', version: 'PR #126' })), 'version: PR #126');
  assert.equal(readable('plain'), 'plain');
  const text = describeLogs([[Date.parse('2026-12-04T21:33:47Z'), 'warning', 'engine', 'alert.sent', JSON.stringify({ level: 'warning', text: 'Hello there' })]]);
  assert.match(text, /22:33:47 ▲ alert\.sent: Hello there/);
});

if (fails) { console.log(`\n${fails} records test(s) FAILED`); process.exit(1); }
console.log('\nAll records tests passed.');
