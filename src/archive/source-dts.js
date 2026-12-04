// archive/source-dts.js: the archive adapter for our own engine recording (PR #114).
//
// The engine keeps every minute it records for H1_KEEP_DAYS (7 days), then deletes it. This adapter reads one
// hour of those saved minutes (through ctx.readRange, a read-only call to the engine) and turns them into
// datasets for the archive:
//   venue paradex: trades (every Paradex trade, shared TRADES columns), account (our real account, 1/min),
//                  rest-sample (Paradex best prices over REST + mark, last, index, 1/min)
//   venue dts:     rows (the 100 ms price row: Paradex Pro + Retail, mark, VAMP, Binance spot and perp),
//                  paper-<book>-quotes / -fills / -orders / -marks / -activity / -minutes for each paper book
//
// Same interface as every other source (see sources.js): { id, kind, keepHours, collect(hour, ctx) }.
// Read-only: nothing here changes the engine's storage.
import { SNAPSHOT_COLS } from '../feed.js';
import { TRADE_COLS } from '../trades.js';
import { H1_SNAP_PREFIX, H1_TRADE_PREFIX } from '../recorder.js';
import { BOOKS, bookPrefixes, QUOTE_COLS, FILL_COLS, ORDER_COLS, MARK_COLS, ACT_COLS, MIN_COLS, H1_ACCT_PREFIX, ACCT_COLS } from '../dashboard.js';
import { SAMPLE_PREFIX } from '../market-watch.js';
import { TRADES, ORDER_HISTORY, TRADE_HISTORY, POSITIONS, OPEN_ORDERS, LOGS, csvCell } from './schemas.js';
import { LEDGER_NAMES, ledgerPrefix } from '../ledger.js';
import { LOG_PREFIX } from '../logbook.js';

const HOUR = 3_600_000;
const SLICE = 10 * 60_000;   // the 100 ms rows are read 10 minutes at a time (~6,000 rows per call)
export const SAMPLE_COLS = ['t', 'bid', 'ask', 'ms', 'mark', 'last', 'index'];

// The engine prefixes this adapter may read. The engine's /archive/read accepts these only.
export const DTS_PREFIXES = [H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_ACCT_PREFIX, SAMPLE_PREFIX,
  ...BOOKS.flatMap((b) => [bookPrefixes(b).q, bookPrefixes(b).m]),
  ...LEDGER_NAMES.map(ledgerPrefix), LOG_PREFIX];   // PR #122: trading records per account, technical log

const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));
// One row onto `cols` columns: a shorter (older) row gets blanks at the end.
const line = (r, cols) => cols.map((_, i) => cell(r?.[i])).join(',');
// A saved minute whose own column list differs from today's: mapped by name (missing = blank).
function mapped(minute, cols) {
  const own = minute?.cols;
  if (!own || own.join() === cols.join()) return (minute?.rows || []).map((r) => line(r, cols));
  const idx = cols.map((c) => own.indexOf(c));
  return (minute.rows || []).map((r) => idx.map((i) => (i < 0 ? '' : cell(r[i]))).join(','));
}

export function minuteDatasets(kind, items, { market, book } = {}) {
  // items: [[key, value], ...] of one prefix, oldest first.
  const out = {};
  const add = (name, venue, cols, lines) => {
    const d = out[name] || (out[name] = { venue, dataset: name, cols, lines: [], minutes: 0 });
    d.minutes++; for (const l of lines) d.lines.push(l);
  };
  for (const [k, v] of items) {
    const m = Number(String(k).slice(-15));   // the minute (keys end with the 15-digit minute)
    if (kind === 'rows') add('rows', 'dts', SNAPSHOT_COLS, mapped(v, SNAPSHOT_COLS));
    else if (kind === 'trades') add('trades', 'paradex', TRADES, (v?.rows || []).map((r) => {
      const o = Object.fromEntries(TRADE_COLS.map((c, i) => [c, r[i]]));
      return [`paradex`, market, cell(o.t), cell(o.at), cell(o.price), cell(o.size), cell(o.side), cell(o.rpi), ''].join(',');
    }));
    else if (kind === 'account') add('account', 'paradex', ACCT_COLS, [line(v, ACCT_COLS)]);
    else if (kind === 'sample') add('rest-sample', 'paradex', SAMPLE_COLS, [[cell(v?.t), cell(v?.pd?.bid), cell(v?.pd?.ask), cell(v?.pd?.ms), cell(v?.mark), cell(v?.last), cell(v?.index)].join(',')]);
    else if (kind === 'quotes') {
      const p = `paper-${book}`;
      add(`${p}-quotes`, 'dts', QUOTE_COLS, mapped(v, QUOTE_COLS));
      add(`${p}-fills`, 'dts', FILL_COLS, (v?.fills || []).map((r) => line(r, FILL_COLS)));
      add(`${p}-orders`, 'dts', ORDER_COLS, (v?.orders || []).map((r) => line(r, ORDER_COLS)));
      add(`${p}-marks`, 'dts', MARK_COLS, (v?.marks || []).map((r) => line(r, MARK_COLS)));
      if (Array.isArray(v?.act)) add(`${p}-activity`, 'dts', ['t', ...ACT_COLS], [line([m, ...v.act], ['t', ...ACT_COLS])]);
    } else if (kind === 'minutes') add(`paper-${book}-minutes`, 'dts', MIN_COLS, v?.row ? [line(v.row, MIN_COLS)] : []);
    else if (kind === 'ledger') {
      // PR #122: the exchange-style records of one account (ledger.js): real account under venue paradex, paper
      // books under venue dts. The engine's rows start with t; venue, market and account go in front.
      const real = book === 'paradex', venue = real ? 'paradex' : 'dts', p = real ? 'account' : `paper-${book}`;
      const rows = (r) => [venue, market, book, ...r].map(csvCell).join(',');
      add(`${p}-order-history`, venue, ORDER_HISTORY, (v?.orders || []).map(rows));
      add(`${p}-trade-history`, venue, TRADE_HISTORY, (v?.fills || []).map(rows));
      add(`${p}-positions`, venue, POSITIONS, (v?.positions || []).map(rows));
      add(`${p}-open-orders`, venue, OPEN_ORDERS, (v?.open || []).map(rows));
    } else if (kind === 'logs') add('logs', 'dts', LOGS, (v?.rows || []).map((r) => r.map(csvCell).join(',')));
  }
  return out;
}
function merge(into, add) {
  for (const [k, d] of Object.entries(add)) {
    if (!into[k]) into[k] = d;
    else { into[k].minutes += d.minutes; for (const l of d.lines) into[k].lines.push(l); }
  }
}

export const dtsSource = {
  id: 'dts',
  kind: 'recorder',          // only hours the engine still keeps can be archived
  keepHours: (env) => 24 * Math.max(1, Number(env.H1_KEEP_DAYS) || 7),
  expectedRows: (env) => HOUR / Math.max(1, Number(env.SNAPSHOT_MS) || 100),
  // One hour [hour, hour + 1 h) -> { name: { venue, dataset, cols, lines, minutes } }. Empty datasets are dropped.
  async collect(hour, { readRange, market }) {
    const out = {};
    for (let a = hour; a < hour + HOUR; a += SLICE) merge(out, minuteDatasets('rows', await readRange(H1_SNAP_PREFIX, a, a + SLICE), { market }));
    merge(out, minuteDatasets('trades', await readRange(H1_TRADE_PREFIX, hour, hour + HOUR), { market }));
    merge(out, minuteDatasets('account', await readRange(H1_ACCT_PREFIX, hour, hour + HOUR), { market }));
    merge(out, minuteDatasets('sample', await readRange(SAMPLE_PREFIX, hour, hour + HOUR), { market }));
    for (const book of BOOKS) {
      merge(out, minuteDatasets('quotes', await readRange(bookPrefixes(book).q, hour, hour + HOUR), { market, book }));
      merge(out, minuteDatasets('minutes', await readRange(bookPrefixes(book).m, hour, hour + HOUR), { market, book }));
    }
    for (const name of LEDGER_NAMES) merge(out, minuteDatasets('ledger', await readRange(ledgerPrefix(name), hour, hour + HOUR), { market, book: name }));
    for (let a = hour; a < hour + HOUR; a += SLICE) merge(out, minuteDatasets('logs', await readRange(LOG_PREFIX, a, a + SLICE), { market }));
    for (const k of Object.keys(out)) if (!out[k].lines.length) delete out[k];
    return out;
  },
  // How complete the hour is: share of the expected 100 ms rows.
  quality(out, env) {
    const rows = out.rows?.lines.length || 0;
    return { rows, rowsPct: Math.round((1000 * rows) / this.expectedRows(env)) / 10 };
  },
};
