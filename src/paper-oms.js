// paper-oms.js: a pretend order book for step 2's shadow mode and replays. NOTHING HERE TALKS TO PARADEX.
//
// Like quantpylib's design (one agent, two order managers: a real one live and a mock one in replays),
// maker.js only ever sees an "oms" with place / cancel / resting / position. In this PR the only oms that
// exists is this paper one: it has no network access, no keys and no client. A real one is a later PR,
// on Thierry's decision.
//
// How a paper order fills (an assumption, unverified, to be checked against real fills later):
//   - An order rests ackMs after it is "sent" (Tokyo: place -> ack ~14 ms) and a cancel takes effect
//     cancelMs after it is "sent" (~11 ms); a trade in between still fills it.
//   - Our quotes would usually be the best price in Paradex's thin API book, so a recorded trade whose
//     taker sold at or below our bid would have hit our bid first (and a taker buy at or above our ask our
//     ask). Fill size: up to the trade's size. Fill price: our price. Fee: the Pro maker fee.
//   - PR #92 (Thierry): book cross. When Paradex's best ask reaches our resting bid (ask <= our bid), or the
//     best bid reaches our ask, someone's order would have matched ours: it fills in full at our price, as a
//     maker (our order was there first, theirs arrived and took it), Pro maker fee. Only orders already live
//     before that book; see onBook().
//   - PR #94 (Thierry): RPI orders (role 'rpi', the "Pro + RPI" book). They rest only in the Retail book and
//     only Retail takers can fill them, so: only a trade Paradex marks RPI fills them, and only when it goes
//     THROUGH our price (strict: RPI orders are last in line at their price). Never a book cross: the Retail best
//     price can cross our quote with no trade at all. Fee: QUOTE_RPI_FEE_BPS (0.5 bp assumed, unverified).
//   - It ignores that our order would have changed what others did.

let seq = 0;

export class PaperOms {
  // onDone(order, endTime, how): an order leaves the book (PR #66, for the dashboard's order view).
  // how: 0 = cancelled (re-quote or exit dropped), 1 = fully filled, 2 = fast cancel, 3 = pulled (gate closed).
  // idPrefix (PR #130): a strategy slot's name, so its order ids say whose they are ("fsq-p12"); none for the books.
  constructor({ ackMs = 14, cancelMs = 11, makerFeeBps = 0.5, rpiFeeBps = makerFeeBps, onFill = null, onDone = null, now = () => Date.now(), idPrefix = '' } = {}) {
    Object.assign(this, { ackMs, cancelMs, makerFeeBps, rpiFeeBps, onFill, onDone, now, idPrefix });
    this.orders = new Map();   // id -> { id, side, price, size, remaining, role, sentAt, liveAt, cancelAt, meta }
    this.position = 0;         // BTC, + long
    this.cash = 0;             // USD
    this.fees = 0;
    this.fills = [];           // newest last, capped
    this.records = null;       // PR #122: exchange-style records (ledger.js), plugged in by the engine
    this.counts = { placed: 0, cancelled: 0, fills: 0, volume: 0, filledOrders: 0,
      // PR #75: cancels by reason: cycle = re-quote or exit tidied (normal), toxic = fast cancel or flow alarm, pull = gate closed
      cancelBy: { cycle: 0, toxic: 0, pull: 0 } };
  }

  place({ side, price, size, role = 'ladder', meta = null }, t = this.now()) {
    const id = `${this.idPrefix ? `${this.idPrefix}-` : ''}p${++seq}`;
    this.orders.set(id, { id, side, price, size, remaining: size, role, meta, sentAt: t, liveAt: t + this.ackMs, cancelAt: null });
    this.counts.placed++;
    this.rec('placed', this.orders.get(id));
    return id;
  }

  // why: null (re-quote), 'fast' (fast cancel), 'flow' (flow alarm, PR #67) or 'pull' (gate closed): only recorded, it changes nothing.
  cancel(id, t = this.now(), why = null) {
    const o = this.orders.get(id);
    if (!o || o.cancelAt != null) return false;
    o.cancelAt = t + this.cancelMs;
    o.why = why;
    this.counts.cancelled++;
    this.counts.cancelBy[why === 'fast' || why === 'flow' ? 'toxic' : why === 'pull' ? 'pull' : 'cycle']++;
    return true;
  }

  // Orders not cancelled (what the strategy considers resting, including ones still on their way).
  resting() { return [...this.orders.values()].filter((o) => o.cancelAt == null); }

  // Orders whose cancel was sent but has not landed yet (they can still fill).
  inflight(t = this.now()) { return [...this.orders.values()].filter((o) => o.cancelAt != null && t < o.cancelAt); }

  // Drop the cancelled ones whose cancel has landed.
  sweep(t = this.now()) {
    for (const [id, o] of this.orders) {
      if (o.cancelAt != null && t >= o.cancelAt) { this.orders.delete(id); this.done(o, o.cancelAt, o.why === 'fast' || o.why === 'flow' ? 2 : o.why === 'pull' ? 3 : 0); }
    }
  }

  done(o, t, how) { this.rec('done', o, t, how); try { this.onDone?.(o, t, how); } catch { /* the record never breaks the book */ } }
  // PR #122: the exchange-style records (ledger.js paperLedgerHooks), when the engine plugs them in. Never breaks the book.
  rec(kind, ...a) { if (this.records) { try { this.records[kind](...a); } catch { /* a record never breaks the book */ } } }

  // One Paradex trade: { at, px, sz, side } with side = the taker's side (BUY = someone bought).
  onTrade(tr) {
    const t = tr.at;
    this.sweep(t);
    let left = tr.sz;
    const side = String(tr.side).toUpperCase();
    // PR #94: an RPI order meets only an RPI trade (a Retail taker), and only through its price.
    const rpiTrade = tr.rpi === true || String(tr.kind ?? '').toUpperCase() === 'RPI';
    const ok = (o) => (o.role === 'rpi' ? rpiTrade : true);
    const strict = (o) => tr.strict || o.role === 'rpi';
    // Best price first: the highest bids for a taker sell, the lowest asks for a taker buy.
    const hit = [...this.orders.values()]
      .filter((o) => t >= o.liveAt && (o.cancelAt == null || t < o.cancelAt) && ok(o)
        && ((side === 'SELL' && o.side === 'BUY' && (strict(o) ? tr.px < o.price : tr.px <= o.price))
          || (side === 'BUY' && o.side === 'SELL' && (strict(o) ? tr.px > o.price : tr.px >= o.price))))
      .sort((a, b) => (side === 'SELL' ? b.price - a.price : a.price - b.price));
    const out = [];
    for (const o of hit) {
      if (left <= 1e-12) break;
      const q = Math.min(o.remaining, left);
      left -= q;
      out.push(this.fill(o, q, t, 'trade'));
    }
    for (const f of out) { try { this.onFill?.(f); } catch { /* the strategy's reaction never breaks the book */ } }
    return out;
  }

  // PR #92: Paradex's best bid / ask at time t. A live order that the opposite best price has reached
  // (bid: ask <= our price; ask: bid >= our price) would have matched: it fills in full at our price.
  // An order that was already crossed when it went live is left alone (a post-only order would have been
  // refused; the next re-quote moves it).
  onBook(t, bid, ask) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return [];
    this.sweep(t);
    const out = [];
    for (const o of [...this.orders.values()]) {
      if (o.role === 'rpi' || t < o.liveAt || (o.cancelAt != null && t >= o.cancelAt)) continue;   // PR #94: never an RPI order
      const crossed = o.side === 'BUY' ? ask <= o.price : bid >= o.price;
      if (!crossed) { o.clear = true; continue; }
      if (!o.clear) continue;   // never seen uncrossed since it went live
      this.counts.crossFills = (this.counts.crossFills || 0) + 1;
      out.push(this.fill(o, o.remaining, t, 'book'));
    }
    for (const f of out) { try { this.onFill?.(f); } catch { /* the strategy's reaction never breaks the book */ } }
    return out;
  }

  fill(o, q, t, how) {
    o.remaining -= q;
    const fee = (q * o.price * (o.role === 'rpi' ? this.rpiFeeBps : this.makerFeeBps)) / 10_000;
    const sgn = o.side === 'BUY' ? 1 : -1;
    this.position = round8(this.position + sgn * q);
    this.cash -= sgn * q * o.price + fee;
    this.fees += fee;
    const f = { at: t, id: o.id, side: o.side, price: o.price, size: q, role: o.role, meta: o.meta, fee, how };
    this.fills.push(f); if (this.fills.length > 200) this.fills.shift();
    this.rec('filled', o, f);
    this.counts.fills++; this.counts.volume += q * o.price;
    if (o.role === 'rpi') { this.counts.rpiFills = (this.counts.rpiFills || 0) + 1; this.counts.rpiVolume = (this.counts.rpiVolume || 0) + q * o.price; }
    if (o.remaining <= 1e-12) { this.orders.delete(o.id); this.counts.filledOrders++; this.done(o, t, 1); }
    return f;
  }

  // Paper PnL in USD, marking the position at px.
  pnl(px) { return this.cash + (px > 0 ? this.position * px : 0); }
}

const round8 = (x) => Math.round(x * 1e8) / 1e8;
