// paper-exchange.js: the pretend exchange of paper and replay mode, apart from our order book (build step 2 of the
// portfolio design, architecture/dts-strategy-portfolio.pdf; quantpylib gap 3). NOTHING HERE TALKS TO PARADEX.
//
// Two jobs used to sit together in paper-oms.js: keeping our orders (the OMS) and deciding when the market would have
// filled them (the exchange). They are now apart, so a better fill rule can be swapped in here without touching the
// order book or any strategy.
//
// PR #165, FULL-CROSS RULE (Thierry, 6 Dec): a paper order fills only when the market goes strictly THROUGH its price,
// never when it merely touches it. BTC's tick on Paradex is 0.1 USD (~0.15 bp), so asking for one tick through costs
// almost nothing and removes the old optimism that we were first in the queue at our price. It replaces the old rule
// (trade at our price or book touching it, assumed first in line); there is no switch back.
//   - Delays: an order rests ackMs after it is sent (Tokyo place -> ack ~14 ms); a cancel lands cancelMs after it is
//     sent (~11 ms); a trade in between still fills it.
//   - PR #191, Retail minimum quote life (Paradex support, 9 Dec 2026): a cancel cannot land before the order has
//     rested minLifeMs (300 ms on Retail, 0 on Pro) since it went live; until then a trade can still fill it.
//   - Trade through: a recorded trade whose taker sold strictly BELOW our bid (a taker buy strictly ABOVE our ask).
//     A trade at our price fills nothing. Size: up to the trade's size, best price first. Price: ours.
//   - Book cross: Paradex's best ask strictly below our resting bid (best bid strictly above our ask). Size: what sits
//     at that crossing best price (its size on the book), never more; the rest of our order keeps resting. The same
//     crossing fills an order once: the rest can fill on a later trade through, or when the book has gone back to our
//     side and crosses again. No size known = no book fill. Only orders seen on their own side of the book first (a
//     post-only order placed into a crossed book would have been refused). Price: ours.
//   - RPI orders (role 'rpi', PR #94): only a trade Paradex marks RPI fills them, strictly through; never a book cross.
//   - Taker orders (IOC with a price limit, build step 4): unchanged. It reaches Paradex ackMs after it is sent and
//     fills at the best opposite price THEN, in full, if within its limit; otherwise nothing fills. ASSUMED: the best
//     price has enough size for our 1-4 lots.
// Unverified assumptions, to be checked against real fills (high-fidelity simulation design).
export class PaperExchange {
  constructor({ ackMs = 14, cancelMs = 11, minLifeMs = 0 } = {}) { Object.assign(this, { ackMs, cancelMs, minLifeMs }); }

  liveAt(sentAt) { return sentAt + this.ackMs; }
  // A cancel sent at sentAt lands cancelMs later, but never before the order o has rested minLifeMs (PR #191).
  cancelAt(sentAt, o = null) {
    const at = sentAt + this.cancelMs;
    return this.minLifeMs > 0 && o?.liveAt != null ? Math.max(at, o.liveAt + this.minLifeMs) : at;
  }
  // Is the order in the book at t (live, cancel not landed yet)?
  inBook(o, t) { return t >= o.liveAt && (o.cancelAt == null || t < o.cancelAt); }

  // One Paradex trade { at, px, sz, side (the taker's), rpi?, kind? } against our orders: [{ o, q }] to fill. Strictly
  // through our price only (PR #165).
  matchTrade(orders, tr) {
    const t = tr.at, side = String(tr.side).toUpperCase();
    const rpiTrade = tr.rpi === true || String(tr.kind ?? '').toUpperCase() === 'RPI';
    const ok = (o) => (o.role === 'rpi' ? rpiTrade : true);
    // Best price first: the highest bids for a taker sell, the lowest asks for a taker buy.
    const hit = [...orders]
      .filter((o) => this.inBook(o, t) && ok(o)
        && ((side === 'SELL' && o.side === 'BUY' && tr.px < o.price) || (side === 'BUY' && o.side === 'SELL' && tr.px > o.price)))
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

  // Paradex's best bid / ask at t (with the size at each) against our orders: [{ o, q }] to fill (PR #165 full cross).
  // o.clear = the order has been seen on its own side of the book (best ask above our bid, best bid below our ask)
  // since it went live or since its last book-cross fill. Exactly at our price is neither: nothing changes.
  matchBook(orders, t, bid, ask, bidSz = null, askSz = null) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return [];
    const hit = [];
    for (const o of [...orders]) {
      if (o.role === 'rpi' || t < o.liveAt || (o.cancelAt != null && t >= o.cancelAt)) continue;
      const buy = o.side === 'BUY';
      if (buy ? ask > o.price : bid < o.price) { o.clear = true; continue; }
      if ((buy ? ask < o.price : bid > o.price) && o.clear) hit.push(o);   // touching, or crossed from the start: no
    }
    // The size at the crossing price is shared by our orders on that side, best price first; no size known = no fill.
    const left = { BUY: askSz > 0 ? askSz : 0, SELL: bidSz > 0 ? bidSz : 0 };
    hit.sort((a, b) => (a.side === 'BUY' ? b.price - a.price : a.price - b.price));
    const out = [];
    for (const o of hit) {
      const q = Math.min(o.remaining, left[o.side]);
      if (!(q > 1e-12)) continue;
      left[o.side] = Math.round((left[o.side] - q) * 1e8) / 1e8;   // whole satoshis: no 0.00009999 leftovers
      o.clear = false;   // this crossing is used up for this order
      // PR #204 (monte review): flag a book-move fill that came while our cancel was already on its way. On the real
      // exchange the maker moving onto our price is often refused instead (post-only), so these fills are the least
      // trustworthy. Scored apart in the markouts; the fill rule itself is unchanged.
      out.push({ o, q, cancelling: o.cancelAt != null });
    }
    return out;
  }
}
