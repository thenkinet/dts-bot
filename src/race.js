// race.js (PR #72): on Binance, which reaches the engine first, a trade or the best-price change that
// goes with it? Read-only: it only looks at messages we already receive.
//
// A market SELL at price p takes out the bids at p and above, so after it the best bid is at or below p
// (a market BUY: best ask at or above p). When the trade arrives:
//   - best bid > p (BUY: ask < p): the book still shows prices the trade already took. The TRADE came
//     first; we time how long the book takes to show it (bid <= p).
//   - best bid < p (BUY: ask > p): the book already moved past p. The BOOK came first; we look back
//     at when it moved past p.
//   - best bid = p (BUY: ask = p): can't tell (the level may only be partly filled). Counted, not timed.
// Times are our arrival times, so they include each feed's own path (the perp's best price waits up to
// 10 ms in the relay, which keeps only the newest one; trades pass at once).
const WAIT_MS = 2000;          // a trade the book hasn't caught up with after 2 s is counted as "not caught up"
const KEEP_MS = 3_600_000;     // stats over the last hour (at most the newest 100k timed trades)
const MAX_SAMPLES = 100_000, MAX_PENDING = 500, MAX_BOOKS = 4000;
// PR #209 (audit): dropping the oldest entries shifts the whole list (up to 100k items). Doing it on every trade
// was O(n) work inside the Binance message handler; now the feed path trims at most once every TRIM_EVERY_MS,
// and stats() still trims exactly, so the numbers shown are unchanged.
const TRIM_EVERY_MS = 10_000;

const q = (s, f) => s[Math.min(s.length - 1, Math.floor(s.length * f))];

export class TradeBookRace {
  constructor() {
    this.books = [];       // recent best prices { at, bid, ask }, oldest first (last ~2 s)
    this.pending = [];     // trades that arrived before the book showed them { at, side, p }
    this.samples = [];     // { t, lead } lead > 0: trade first by lead ms; lead < 0: book first
    this.tie = [];         // arrival times of trades at exactly the best price
    this.lost = [];        // arrival times of trades the book didn't catch up with within 2 s
    this.trimmedAt = -Infinity;
  }

  onBook(at, bid, ask) {
    if (!(bid > 0 && ask > 0)) return;
    this.books.push({ at, bid, ask });
    let i = 0; while (i < this.books.length - 1 && (this.books[i].at < at - WAIT_MS || this.books.length - i > MAX_BOOKS)) i++;
    if (i) this.books.splice(0, i);
    // the book catches up with trades that came first
    this.pending = this.pending.filter((tr) => {
      if (at - tr.at > WAIT_MS) { this.lost.push(tr.at); return false; }
      if (tr.side === 'SELL' ? bid <= tr.p : ask >= tr.p) { this.add(tr.at, at - tr.at); return false; }
      return true;
    });
  }

  onTrade(at, side, p) {
    const b = this.books[this.books.length - 1];
    if (!b || !(p > 0)) return;
    const sell = side === 'SELL', best = sell ? b.bid : b.ask;
    if (best === p) { this.tie.push(at); this.maybeTrim(at); return; }
    const tradeFirst = sell ? best > p : best < p;
    if (tradeFirst) {
      if (this.pending.length < MAX_PENDING) this.pending.push({ at, side, p });
      return;
    }
    // book first: when did it move past p? The newest book that still showed p (or better); the next one moved past.
    let k = this.books.length - 1;
    while (k > 0 && (sell ? this.books[k - 1].bid < p : this.books[k - 1].ask > p)) k--;
    if (k === 0) return;      // moved past p more than ~2 s ago: not the same event
    this.add(at, -(at - this.books[k].at));
  }

  add(t, lead) {
    this.samples.push({ t, lead });
    if (this.samples.length > MAX_SAMPLES * 1.1) this.samples.splice(0, this.samples.length - MAX_SAMPLES);   // busy hour: newest 100k
    this.maybeTrim(t);
  }

  maybeTrim(now) {
    if (now - this.trimmedAt >= TRIM_EVERY_MS) this.trim(now);
  }

  trim(now) {
    this.trimmedAt = now;
    for (const a of [this.tie, this.lost]) { let i = 0; while (i < a.length && a[i] < now - KEEP_MS) i++; if (i) a.splice(0, i); }
    let i = 0; while (i < this.samples.length && this.samples[i].t < now - KEEP_MS) i++;
    if (i) this.samples.splice(0, i);
  }

  // Over the last hour: how many timed, the share where the trade came first, and by how much (median, 1 in 100).
  stats(now) {
    this.trim(now);
    const tf = this.samples.filter((s) => s.lead >= 0).map((s) => s.lead).sort((x, y) => x - y);
    const bf = this.samples.filter((s) => s.lead < 0).map((s) => -s.lead).sort((x, y) => x - y);
    const n = tf.length + bf.length;
    const side = (s) => (s.length ? { n: s.length, p50: q(s, 0.5), p99: q(s, 0.99) } : null);
    return { n, tradeFirstPct: n ? (100 * tf.length) / n : null, tradeFirst: side(tf), bookFirst: side(bf), ties: this.tie.length, notCaughtUp: this.lost.length };
  }
}

// One /feed line for one venue.
export function describeRace(label, st) {
  if (!st || !st.n) return `${label}: no timed trades yet`;
  const part = (x, what) => (x ? `${what} ${x.n} (median ${Math.round(x.p50)} ms, 1 in 100 ${Math.round(x.p99)} ms)` : `${what} 0`);
  return `${label}: trade first ${Math.round(st.tradeFirstPct)}%. ${part(st.tradeFirst, 'Trade first')}; ${part(st.bookFirst, 'book first')}; at the best price, untimed ${st.ties}${st.notCaughtUp ? `; book not caught up in 2 s ${st.notCaughtUp}` : ''}`;
}
