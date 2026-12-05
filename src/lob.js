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
  }

  // One order_book message: update_type "s" = a full snapshot (replace everything), else changes.
  apply(data, receivedAt) {
    if (!data) return;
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
  levels(side, own = []) {
    const book = this.side(side);
    const mine = new Map();
    for (const o of own) if (String(o.side).toUpperCase() === (side === 'BUY' ? 'BUY' : 'SELL')) {
      const p = Number(o.price);
      mine.set(p, (mine.get(p) || 0) + Number(o.remaining || 0));
    }
    const out = [];
    for (const [p, s] of book) {
      const left = s - (mine.get(p) || 0);
      if (left > 1e-12) out.push([p, left]);
    }
    return out.sort((a, b) => (side === 'BUY' ? b[0] - a[0] : a[0] - b[0]));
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
