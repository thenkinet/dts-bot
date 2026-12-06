// replay-depth.js: /replay on EVERY change of Paradex's order book (quantpylib review item 5, PR #150). Read-only.
//
// Until now /replay saw Paradex through the 100 ms rows: the best bid and ask and the fair price (VAMP) as the engine
// wrote them ten times a second. Since PR #124 the engine also records the top 15 levels of both books (Pro/API h1d:,
// Retail h1dr:) at every change. quantpylib's replayer plays the order book message by message; this does the same
// with what we record:
//   - each recorded book change becomes a Paradex event at the moment it arrived (our clock, like the trades);
//   - the 2nd-best bid and ask become known (the reference + skew quoter, slot qmm, stays behind them, as live);
//   - the fair price is the VAMP of the recorded levels by the live formula (lob.js vampOf), when the 15 levels hold
//     the whole VAMP depth on both sides; otherwise the fair price the engine wrote in its row (exact, 100 ms).
// The 100 ms rows still drive the rest (Binance prices, the flow, "Paradex heard from"), and they are the fallback:
// where no book was recorded (before 4 Dec 2026, older than 48 h, or recording off) the replay is as before.
// A recorded book is trusted while it changed in the last BOOK_TRUST_MS, or while the row's best prices agree with it
// (a quiet book), so a book whose recording stopped is never used for long.
import { vampOf } from './lob.js';
import { DEPTH_LEVELS } from './depth-rec.js';

export const BOOK_TRUST_MS = 30_000;
export const DEPTH_USD = 25_000;   // recorder.js h1Config: VAMP_DEPTH_USD default (the engine's fair price depth)

// One saved minute of book rows ({ cols, rows }) as events { at, kind: 'book', book, bids, asks } (best first).
// A minute that is not a book record (its columns are not depth-rec.js DEPTH_COLS) gives no event.
export function depthToEvents(minute, book) {
  const out = [];
  if (minute?.cols?.[0] !== 't' || minute.cols[1] !== 'at' || minute.cols[2] !== 'seq' || minute.cols[3] !== 'bid_px_1') return out;
  const v = (x) => (x == null || x === '' ? null : Number(x));
  for (const r of minute?.rows || []) {
    const at = v(r[1]);
    if (at == null) continue;
    const side = (off) => {
      const lv = [];
      for (let i = 0; i < DEPTH_LEVELS; i++) {
        const p = v(r[off + 2 * i]), s = v(r[off + 2 * i + 1]);
        if (p > 0 && s > 0) lv.push([p, s]);
      }
      return lv;
    };
    out.push({ at, kind: 'book', book, bids: side(3), asks: side(3 + 2 * DEPTH_LEVELS) });
  }
  return out;
}

// Turns the 100 ms rows' Paradex events and the recorded book changes into the Paradex events every replay reads:
// { at, kind: 'paradex', level, bid, ask, bidSz, askSz, bid2, ask2, vamp, retailVamp, rb, ra, src: 'depth' | 'row' }.
export class BookMerge {
  constructor({ depthUsd = DEPTH_USD } = {}) {
    this.depthUsd = depthUsd;
    this.api = null; this.retail = null; this.row = null;
    this.stats = { bookEvents: 0, fromDepth: 0, fromRows: 0 };
  }
  // A recorded book change.
  onBook(e) {
    const vp = vampOf(e.bids, e.asks, this.depthUsd);
    const b = { at: e.at, bids: e.bids, asks: e.asks, bid: e.bids[0]?.[0] ?? null, ask: e.asks[0]?.[0] ?? null, bidSz: e.bids[0]?.[1] ?? null, askSz: e.asks[0]?.[1] ?? null, vamp: vp?.filled ? vp.fair : null };
    if (e.book === 'retail') this.retail = b; else this.api = b;
    this.stats.bookEvents++;
    return this.row ? this.build(e.at) : null;   // nothing before the first row (its fair price and retail fallback)
  }
  // A 100 ms row's Paradex event (rowsToEvents).
  onRow(e) { this.row = e; return this.build(e.at); }
  usable(b, t, bid, ask) { return b && b.bid > 0 && b.ask > b.bid && (t - b.at <= BOOK_TRUST_MS || (b.bid === bid && b.ask === ask)); }
  build(t) {
    const r = this.row, api = this.usable(this.api, t, r.bid, r.ask) ? this.api : null;
    const ret = this.usable(this.retail, t, r.rb, r.ra) ? this.retail : null;
    const rb = ret ? ret.bid : r.rb, ra = ret ? ret.ask : r.ra;
    const vamp = api?.vamp ?? r.vamp, retailVamp = ret?.vamp ?? r.retailVamp;
    this.stats[api ? 'fromDepth' : 'fromRows']++;
    return { at: t, kind: 'paradex', level: rb && ra ? (rb + ra) / 2 : vamp, bid: api ? api.bid : r.bid, ask: api ? api.ask : r.ask, bidSz: api ? api.bidSz : r.bidSz ?? null, askSz: api ? api.askSz : r.askSz ?? null,
      bid2: api?.bids[1]?.[0] ?? null, ask2: api?.asks[1]?.[0] ?? null, vamp, retailVamp, rb, ra, src: api ? 'depth' : 'row' };
  }
}

// The events of one slice with the book changes merged in: the rows' Paradex events are replaced by merged ones, and
// each book change adds one. ev: rowsToEvents + tradesToEvents output; books: depthToEvents output. Sorted by time.
export function mergeBooks(ev, books, merge) {
  if (!books.length && !merge.api && !merge.retail) return ev;   // no book recorded here: the rows as before
  const all = ev.concat(books).sort((a, b) => a.at - b.at || (a.kind === 'book' ? -1 : 0) - (b.kind === 'book' ? -1 : 0));
  const out = [];
  for (const e of all) {
    if (e.kind === 'book') { const p = merge.onBook(e); if (p) out.push(p); }
    else if (e.kind === 'paradex') out.push(merge.onRow(e));
    else out.push(e);
  }
  return out;
}
