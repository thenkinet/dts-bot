// paper-exchange.js: the pretend exchange of paper and replay mode, apart from our order book (build step 2 of the
// portfolio design, architecture/dts-strategy-portfolio.pdf; quantpylib gap 3). NOTHING HERE TALKS TO PARADEX.
//
// Two jobs used to sit together in paper-oms.js: keeping our orders (the OMS) and deciding when the market would have
// filled them (the exchange). They are now apart, so a better fill rule (queue position, delays with jitter) can be
// swapped in here without touching the order book or any strategy. The rules themselves are unchanged:
//   - Delays: an order rests ackMs after it is sent (Tokyo place -> ack ~14 ms); a cancel lands cancelMs after it is
//     sent (~11 ms); a trade in between still fills it.
//   - Trade through: a recorded trade whose taker sold at or below our bid would have hit our bid first (a taker buy at
//     or above our ask our ask). Size: up to the trade's size, best price first. Price: ours.
//   - PR #92, book cross: when Paradex's best ask reaches our resting bid (or best bid our ask), our order fills in full
//     at our price. Only orders seen uncrossed since they went live (a post-only order would have been refused).
//   - PR #94, RPI orders (role 'rpi'): only a trade Paradex marks RPI fills them, and only THROUGH our price (last in
//     line); never a book cross.
//   - Build step 4, taker orders (IOC with a price limit): it reaches Paradex ackMs after it is sent and fills at the
//     best opposite price THEN, in full, if that price is within its limit; otherwise nothing fills (IOC). ASSUMED:
//     the best price has enough size for our 1-4 lots (no depth used) and no other slippage.
// Unverified assumptions, to be checked against real fills (high-fidelity simulation design).

export class PaperExchange {
  constructor({ ackMs = 14, cancelMs = 11 } = {}) { Object.assign(this, { ackMs, cancelMs }); }

  liveAt(sentAt) { return sentAt + this.ackMs; }
  cancelAt(sentAt) { return sentAt + this.cancelMs; }
  // Is the order in the book at t (live, cancel not landed yet)?
  inBook(o, t) { return t >= o.liveAt && (o.cancelAt == null || t < o.cancelAt); }

  // One Paradex trade { at, px, sz, side (the taker's), rpi?, kind?, strict? } against our orders: [{ o, q }] to fill.
  matchTrade(orders, tr) {
    const t = tr.at, side = String(tr.side).toUpperCase();
    const rpiTrade = tr.rpi === true || String(tr.kind ?? '').toUpperCase() === 'RPI';
    const ok = (o) => (o.role === 'rpi' ? rpiTrade : true);
    const strict = (o) => tr.strict || o.role === 'rpi';
    // Best price first: the highest bids for a taker sell, the lowest asks for a taker buy.
    const hit = [...orders]
      .filter((o) => this.inBook(o, t) && ok(o)
        && ((side === 'SELL' && o.side === 'BUY' && (strict(o) ? tr.px < o.price : tr.px <= o.price))
          || (side === 'BUY' && o.side === 'SELL' && (strict(o) ? tr.px > o.price : tr.px >= o.price))))
      .sort((a, b) => (side === 'SELL' ? b.price - a.price : a.price - b.price));
    const out = [];
    let left = tr.sz;
    for (const o of hit) {
      if (left <= 1e-12) break;
      const q = Math.min(o.remaining, left);
      left -= q;
      out.push({ o, q });
    }
    return out;
  }

  // Build step 4: a taker order at Paradex at t (when t >= its liveAt): its fill price, or null (IOC: nothing fills).
  matchTake(k, bid, ask) {
    if (k.side === 'BUY') return ask > 0 && (!(k.limitPx > 0) || ask <= k.limitPx) ? ask : null;
    return bid > 0 && (!(k.limitPx > 0) || bid >= k.limitPx) ? bid : null;
  }

  // Paradex's best bid / ask at t against our orders: the ones the opposite best price has reached fill in full.
  // Marks o.clear on orders seen uncrossed (an order crossed from the start is left alone).
  matchBook(orders, t, bid, ask) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return [];
    const out = [];
    for (const o of [...orders]) {
      if (o.role === 'rpi' || t < o.liveAt || (o.cancelAt != null && t >= o.cancelAt)) continue;
      const crossed = o.side === 'BUY' ? ask <= o.price : bid >= o.price;
      if (!crossed) { o.clear = true; continue; }
      if (!o.clear) continue;
      out.push({ o, q: o.remaining });
    }
    return out;
  }
}
