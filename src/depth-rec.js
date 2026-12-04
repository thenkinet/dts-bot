// depth-rec.js: Paradex's order book, top 15 levels, saved at every change (PR #124).
//
// Thierry, 4 Dec 2026, after the 1-hour depth size test (depth-size.js, PR #119/#120): record the top 15 levels of
// both books (Pro/API and Retail). Format: the WHOLE top 15 at each change. The test showed it is the smallest once
// gzipped (~25 MB a day for both books, against ~33 MB for changes only), and each row is a complete book, so a
// replay needs no starting snapshot.
//
// One row per book message that changed the top 15: [t (Paradex's stamp), at (our arrival), seq,
// bid price 1, bid size 1, ... bid price 15, bid size 15, ask price 1, ask size 1, ... ask size 15] (blank = no level).
// Rows are kept in memory and saved with the engine's minute (h1d: API book, h1dr: Retail book), 200 rows a key,
// kept H1_DEPTH_KEEP_HOURS (48 h); the archive copies each hour (archive/source-paradex-book.js).
// Cost per book message (~10 a second): a comparison of 30 levels and one array push. Read-only, no I/O.
export const DEPTH_LEVELS = 15;
export const H1_DEPTH_PREFIX = 'h1d:';           // the API (Pro) book
export const H1_DEPTH_RETAIL_PREFIX = 'h1dr:';   // the Retail book
export const DEPTH_ROWS_PER_KEY = 200;           // ~140 kB a key
const MAX_ROWS = 20_000;                          // per minute and book (a calm minute has ~350); beyond, counted
export const DEPTH_COLS = ['t', 'at', 'seq',
  ...Array.from({ length: DEPTH_LEVELS }, (_, i) => [`bid_px_${i + 1}`, `bid_sz_${i + 1}`]).flat(),
  ...Array.from({ length: DEPTH_LEVELS }, (_, i) => [`ask_px_${i + 1}`, `ask_sz_${i + 1}`]).flat()];

// The top N levels of one side as a flat [price, size, price, size, ...] of fixed length (null = no level).
function flat(levels, n) {
  const out = new Array(2 * n).fill(null);
  for (let i = 0; i < Math.min(n, levels.length); i++) { out[2 * i] = levels[i][0]; out[2 * i + 1] = levels[i][1]; }
  return out;
}

class OneBook {
  constructor() { this.prev = null; this.rows = []; this.dropped = 0; }
  add(lob, at) {
    const book = [...flat(lob.levels('BUY'), DEPTH_LEVELS), ...flat(lob.levels('SELL'), DEPTH_LEVELS)];
    const p = this.prev;
    if (p && book.every((v, i) => v === p[i])) return false;   // the top 15 did not change
    this.prev = book;
    if (this.rows.length >= MAX_ROWS) { this.dropped++; return false; }
    this.rows.push([lob.updatedAt ?? null, at, lob.seq ?? null, ...book]);
    return true;
  }
  drain() { const out = { rows: this.rows, dropped: this.dropped }; this.rows = []; this.dropped = 0; return out; }
}

export class DepthRecorder {
  constructor() { this.books = { api: new OneBook(), retail: new OneBook() }; }
  onBook(book, lob, at) { return this.books[book]?.add(lob, at) ?? false; }
  // Storage entries for one minute: { key: { cols, rows } }, DEPTH_ROWS_PER_KEY rows a key.
  entries(minute, key) {
    const out = {};
    for (const [name, prefix] of [['api', H1_DEPTH_PREFIX], ['retail', H1_DEPTH_RETAIL_PREFIX]]) {
      const { rows, dropped } = this.books[name].drain();
      if (dropped) console.log(JSON.stringify({ event: 'h1.depth_rows_dropped', book: name, minute, dropped }));
      for (let i = 0, n = 0; i < rows.length; i += DEPTH_ROWS_PER_KEY, n++) {
        out[n ? `${key(prefix, minute)}:${n}` : key(prefix, minute)] = { cols: DEPTH_COLS, rows: rows.slice(i, i + DEPTH_ROWS_PER_KEY) };
      }
    }
    return out;
  }
}
