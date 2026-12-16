// lob.js: the Paradex order book, kept in memory, and the fair price computed from it.
// Read-only: it only reads market data. Nothing here places, changes or cancels an order.
//
// Fair price = VAMP (depth-weighted mid): walk each side of the book until `depthUsd` of notional is
// reached, take the volume-weighted average price of each side, and average the two. A thin quote
// at the touch barely moves it; a wall of size does. Our own resting orders are taken out of the
// book first, so the fair price never follows our own quotes.

export class Lob {
  constructor(market) {
    this.market = market;
    this.bids = new Map();   // price (number) -> size (number)
    this.asks = new Map();
    this.seq = null;
    this.updatedAt = null;   // Paradex's own stamp (ms)
    this.receivedAt = null;  // our clock when it arrived (ms)
    this._sorted = { BUY: null, SELL: null };   // PR #217: each side sorted once per change, not on every read
  }

  // One order_book message: update_type "s" = a full snapshot (replace everything), else changes.
  apply(data, receivedAt) {
    if (!data) return;
    this._sorted.BUY = null; this._sorted.SELL = null;   // PR #217: the book changes: sort again at the next read
    if (data.update_type === 's') { this.bids.clear(); this.asks.clear(); }
    for (const l of data.deletes || []) this.side(l.side).delete(Number(l.price));
    for (const l of [...(data.inserts || []), ...(data.updates || [])]) {
      const p = Number(l.price), s = Number(l.size);
      if (!(p > 0)) continue;
      if (s > 0) this.side(l.side).set(p, s); else this.side(l.side).delete(p);
    }
    this.seq = data.seq_no ?? this.seq;
    this.updatedAt = Number(data.last_updated_at) || this.updatedAt;
    this.receivedAt = receivedAt;
  }

  side(s) { return String(s).toUpperCase() === 'BUY' ? this.bids : this.asks; }

  // Levels best first, with our own resting size taken out. own: [{ side: 'BUY'|'SELL', price, remaining }].
  // PR #217 (engine memory): each side is sorted once per book change and the same array is handed to every reader
  // (fair price, best price, depth record, quoting), frozen: it was rebuilt and sorted 5-10 times per message (~7 MB/s of
  // garbage). Readers must not change the array they get. With our own orders, a filtered copy of it (already sorted).
  levels(side, own = []) {
    const k = String(side).toUpperCase() === 'BUY' ? 'BUY' : 'SELL';
    let base = this._sorted[k];
    if (!base) {
      base = [];
      for (const [p, s] of this.side(k)) if (s > 1e-12) base.push([p, s]);
      base.sort((a, b) => (k === 'BUY' ? b[0] - a[0] : a[0] - b[0]));
      this._sorted[k] = Object.freeze(base);   // Gemini review: a reader that tried to change it would throw, not corrupt prices
    }
    let mine = null;
    for (const o of own || []) if (String(o.side).toUpperCase() === k) {
      const p = Number(o.price);
      (mine ||= new Map()).set(p, (mine.get(p) || 0) + Number(o.remaining || 0));
    }
    if (!mine) return base;
    const out = [];
    for (const [p, s] of base) {
      const left = s - (mine.get(p) || 0);
      if (left > 1e-12) out.push([p, left]);
    }
    return out;
  }

  best(own = []) {
    const b = this.levels('BUY', own)[0], a = this.levels('SELL', own)[0];
    return { bid: b?.[0] ?? null, bidSize: b?.[1] ?? null, ask: a?.[0] ?? null, askSize: a?.[1] ?? null };
  }

  // VAMP at `depthUsd` of notional per side. Returns null while either side is empty.
  // PR #150: the walk is vampOf() below, shared with /replay's recorded book (same math, moved unchanged).
  vamp({ depthUsd = 25_000, own = [] } = {}) {
    return vampOf(this.levels('BUY', own), this.levels('SELL', own), depthUsd);
  }
}

// The VAMP of two sides given best first ([[price, size], ...]). filled: both sides reached depthUsd.
export function vampOf(bids, asks, depthUsd = 25_000) {
  const walk = (levels) => {
    let usd = 0, qty = 0;
    for (const [p, s] of levels) {
      const take = Math.min(s, (depthUsd - usd) / p);
      usd += take * p; qty += take;
      if (usd >= depthUsd - 1e-9) break;
    }
    return qty > 0 ? { vwap: usd / qty, usd } : null;
  };
  const b = walk(bids), a = walk(asks);
  if (!b || !a) return null;
  return { fair: (b.vwap + a.vwap) / 2, bidVwap: b.vwap, askVwap: a.vwap, filled: Math.min(b.usd, a.usd) >= depthUsd - 1e-6 };
}
