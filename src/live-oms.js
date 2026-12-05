// live-oms.js: the LIVE order manager (quantpylib review item 6, PR #151). BUILT AND TESTED, SWITCHED OFF.
//
// quantpylib's design: one strategy, two order managers with the same interface: a mock one in paper and replay
// (ours: paper-oms.js + paper-exchange.js) and a real one live. This is our real one. Strategies (runner.js) and the
// quoter (maker.js) call the same methods on it as on the paper book: place, cancel, take, resting, inflight,
// pendingTakes, position, pnl, counts, fills, onFill, onDone.
//
// SWITCHED OFF, three ways (Thierry decides going live separately, and Claude never places an order):
//   1. Nothing in the engine creates one: no file in src/ imports this one (a test checks).
//   2. Even when created, it sends nothing unless it is built with armed: true; otherwise every place / take /
//      cancel is refused and counted (counts.refused).
//   3. Before every order, guard() (the HALT flag and the daily loss, as the executor) and MAX_POSITION are checked;
//      a market order (a take without a price limit) is always refused.
//
// How it works, when armed:
//   - Every order gets our own client id (returned at once, as the paper book returns its id) and is rounded by the
//     market spec (market-spec.js: bid down, ask up, size down to the step) before it leaves; too small = refused.
//   - Resting orders are POST_ONLY (role 'rpi' = RPI orders); takes are IOC limit orders. Sending is in the background
//     (gateway.placeOrder / cancelOrder: paradex-client.js, whose placeOrder never re-sends blindly).
//   - The truth comes from Paradex's private channels (the feed's "orders" and "fills"), passed in with onOrderMsg()
//     and onFillMsg() (onFill stays the strategy's hook, as on the paper book): an order rests once Paradex says so,
//     is gone once Paradex says CLOSED, and position, cash and fees move only on Paradex's own fills (its fee, price).
//     A cancel asked before the order's ack is sent right after it.
//   - onTrade / onBook / onTakes / sweep do nothing here: the real exchange decides fills.
// Solo slots only: the shared paper account (portfolio.js) matches our orders against each other in paper; live,
// Paradex's own self-trade rules would apply. Not wired to it.

const round8 = (x) => Math.round(x * 1e8) / 1e8;
const OPEN = new Set(['NEW', 'OPEN', 'UNTRIGGERED']);
let seq = 0;

export class LiveOms {
  // gateway: { placeOrder(o) -> Promise<{ id }>, cancelOrder(exchangeId) -> Promise } (paradex-client.js Paradex).
  // spec: market-spec.js MarketSpec. guard(): null, or why no order may go now. maxPosition: BTC, absolute.
  constructor({ gateway = null, market = 'BTC-USD-PERP', spec, armed = false, guard = () => null, maxPosition = 0, now = () => Date.now(), idPrefix = 'dts', onFill = null, onDone = null, log = null } = {}) {
    if (!spec) throw new Error('LiveOms needs the market spec (market-spec.js)');
    Object.assign(this, { gateway, market, spec, guard, maxPosition, now, idPrefix, onFill, onDone, log });
    this.armed = armed === true && Boolean(gateway);
    this.exchange = null;          // the real one: no paper delays
    this.orders = new Map();       // client id -> { id, exId, side, price, size, remaining, role, meta, sentAt, liveAt, cancelAt, state }
    this.takes = [];               // IOC orders not final yet
    this.byEx = new Map();         // Paradex order id -> client id
    this.seenFills = new Set();
    this.position = 0; this.cash = 0; this.fees = 0;
    this.fills = [];
    this.records = null;
    this.counts = { placed: 0, cancelled: 0, fills: 0, volume: 0, filledOrders: 0, cancelBy: { cycle: 0, toxic: 0, pull: 0 },
      takes: 0, takesFilled: 0, takesMissed: 0, takerVolume: 0, refused: 0, rejected: 0, sendFailed: 0 };
    this.refusals = {};            // why -> count
  }

  newId(kind) { return `${this.idPrefix}-${kind}${Date.now().toString(36)}${(++seq).toString(36)}`.slice(0, 40); }
  refuse(why) {
    this.counts.refused++; this.refusals[why] = (this.refusals[why] || 0) + 1;
    if (this.refusals[why] <= 3) this.log?.({ event: 'live_oms.refused', why });
    return null;
  }
  rec(kind, ...a) { if (this.records) { try { this.records[kind](...a); } catch { /* a record never breaks the book */ } } }
  done(o, t, how) { this.rec('done', o, t, how); try { this.onDone?.(o, t, how); } catch { /* never breaks the book */ } }

  // The checks every order passes. Returns why not, or null.
  check(side, size) {
    if (!this.armed) return 'not armed (live orders are switched off)';
    const g = this.guard();
    if (g) return g;
    if (!(this.maxPosition > 0)) return 'no MAX_POSITION';
    let worst = this.position;
    for (const o of this.orders.values()) if (o.side === side && o.state !== 'closed') worst += (side === 'BUY' ? 1 : -1) * o.remaining;
    for (const k of this.takes) if (k.side === side) worst += (side === 'BUY' ? 1 : -1) * k.remaining;
    worst += (side === 'BUY' ? 1 : -1) * size;
    if (Math.abs(worst) > this.maxPosition + 1e-12) return 'would pass MAX_POSITION';
    return null;
  }

  // A resting order (POST_ONLY; role 'rpi' = RPI). Returns its client id, or null when refused.
  place({ side, price, size, role = 'ladder', meta = null }, t = this.now()) {
    const px = this.spec.price(price, side), q = this.spec.size(size);
    const bad = this.spec.check({ price: px, size: q });
    if (bad) return this.refuse(bad);
    const no = this.check(side, q);
    if (no) return this.refuse(no);
    const id = this.newId('p');
    const o = { id, exId: null, side, price: px, size: q, remaining: q, role, meta, sentAt: t, liveAt: null, cancelAt: null, state: 'sending' };
    this.orders.set(id, o);
    this.counts.placed++;
    this.rec('placed', o);
    this.send(o, { market: this.market, side, type: 'LIMIT', size: String(q), price: String(px), instruction: role === 'rpi' ? 'RPI' : 'POST_ONLY', clientId: id });
    return id;
  }

  // A taker order: IOC with a price limit (none = refused). Returns its client id, or null.
  take({ side, size, limitPx = null, meta = null }, t = this.now()) {
    if (!(limitPx > 0)) return this.refuse('a taker order needs a price limit');
    const px = this.spec.price(limitPx, side), q = this.spec.size(size);
    const bad = this.spec.check({ price: px, size: q });
    if (bad) return this.refuse(bad);
    const no = this.check(side, q);
    if (no) return this.refuse(no);
    const id = this.newId('t');
    const k = { id, exId: null, side, size: q, remaining: q, price: px, limitPx: px, role: 'take', taker: true, meta, sentAt: t, liveAt: null, cancelAt: null, state: 'sending', filled: 0 };
    this.takes.push(k);
    this.counts.takes++;
    this.rec('placed', k);
    this.send(k, { market: this.market, side, type: 'LIMIT', size: String(q), price: String(px), instruction: 'IOC', clientId: id });
    return id;
  }

  send(o, req) {
    Promise.resolve().then(() => this.gateway.placeOrder(req)).then((r) => {
      if (r?.id && !o.exId) { o.exId = String(r.id); this.byEx.set(o.exId, o.id); }
      if (o.state === 'sending') o.state = 'sent';
      if (o.cancelWanted && o.exId) this.sendCancel(o);
    }).catch((e) => {
      this.counts.sendFailed++;
      this.log?.({ event: 'live_oms.send_failed', id: o.id, status: e?.status ?? null, error: String(e?.message || e).slice(0, 200) });
      // Refused by Paradex (4xx): it never rested. Otherwise unknown: kept until the private channel says what it is.
      if (e?.status >= 400 && e.status < 500) this.close(o, this.now(), 'rejected');
    });
  }

  // why: as the paper book (null re-quote, 'fast', 'flow', 'pull', 'stp'). The order stays "in flight" until Paradex
  // says it is closed (it can still fill meanwhile).
  cancel(id, t = this.now(), why = null) {
    const o = this.orders.get(id);
    if (!o || o.cancelAt != null) return false;
    if (!this.armed) { this.refuse('not armed (live orders are switched off)'); return false; }
    o.cancelAt = Infinity; o.cancelSentAt = t; o.why = why;
    this.counts.cancelled++;
    this.counts.cancelBy[why === 'fast' || why === 'flow' ? 'toxic' : why === 'pull' ? 'pull' : 'cycle']++;
    if (o.exId) this.sendCancel(o); else o.cancelWanted = true;
    return true;
  }
  sendCancel(o) {
    o.cancelWanted = false;
    Promise.resolve().then(() => this.gateway.cancelOrder(o.exId)).catch((e) => {
      this.log?.({ event: 'live_oms.cancel_failed', id: o.id, status: e?.status ?? null, error: String(e?.message || e).slice(0, 200) });
    });
  }

  resting() { return [...this.orders.values()].filter((o) => o.cancelAt == null); }
  inflight() { return [...this.orders.values()].filter((o) => o.cancelAt != null); }
  pendingTakes() { let q = 0; for (const k of this.takes) q += k.side === 'BUY' ? k.remaining : -k.remaining; return round8(q); }

  // The real exchange decides fills: these do nothing live.
  onTrade() { return []; }
  onBook() { return []; }
  onTakes() { return []; }
  sweep() {}

  find(clientId, exId) {
    const id = clientId ?? (exId != null ? this.byEx.get(String(exId)) : null);
    if (id == null) return null;
    return this.orders.get(id) || this.takes.find((k) => k.id === id) || null;
  }

  // Paradex's "orders" channel message (the raw order object), as feed.js receives it.
  onOrderMsg(m, at = this.now()) {
    const o = this.find(m?.client_id, m?.id);
    if (!o) return null;
    if (m.id && !o.exId) { o.exId = String(m.id); this.byEx.set(o.exId, o.id); }
    if (OPEN.has(m.status)) {
      if (o.state !== 'open') { o.state = 'open'; o.liveAt ??= Number(m.last_updated_at) || at; }
      if (o.cancelWanted) this.sendCancel(o);
      return o;
    }
    if (m.status === 'CLOSED') this.close(o, at, m.cancel_reason || 'closed');
    return o;
  }

  close(o, t, reason) {
    if (o.state === 'closed') return;
    o.state = 'closed';
    if (o.taker) {
      this.takes = this.takes.filter((k) => k !== o);
      if (o.filled <= 1e-12) { this.counts.takesMissed++; this.done(o, t, 4); }
      return;
    }
    this.orders.delete(o.id);
    if (o.remaining <= 1e-12) return;   // done when its last fill came
    if (reason === 'rejected') { this.counts.rejected++; this.done(o, t, 6); return; }
    this.done(o, t, o.why === 'fast' || o.why === 'flow' ? 2 : o.why === 'pull' ? 3 : o.why === 'stp' ? 5 : 0);
  }

  // Paradex's "fills" channel message: { id, order_id, client_id?, side, price, size, fee, liquidity, created_at }.
  onFillMsg(f, at = this.now()) {
    if (!f?.id || this.seenFills.has(String(f.id))) return null;
    const o = this.find(f.client_id, f.order_id);
    if (!o) return null;
    this.seenFills.add(String(f.id));
    const q = Number(f.size), px = Number(f.price), fee = Number(f.fee) || 0;
    if (!(q > 0 && px > 0)) return null;
    const sgn = o.side === 'BUY' ? 1 : -1;
    o.remaining = round8(o.remaining - q);
    this.position = round8(this.position + sgn * q);
    this.cash -= sgn * q * px + fee;
    this.fees += fee;
    const t = Number(f.created_at) || at;
    const x = { at: t, id: o.id, side: o.side, price: px, size: q, role: o.role, meta: o.meta, fee, how: 'live', liquidity: f.liquidity || (o.taker ? 'TAKER' : 'MAKER') };
    this.fills.push(x); if (this.fills.length > 200) this.fills.shift();
    this.rec('filled', o, x);
    this.counts.fills++; this.counts.volume += q * px;
    if (o.taker) { o.filled += q; this.counts.takesFilled += o.remaining <= 1e-12 ? 1 : 0; this.counts.takerVolume += q * px; }
    if (o.remaining <= 1e-12) {
      this.counts.filledOrders++;
      if (!o.taker) { this.orders.delete(o.id); o.state = 'closed'; }
      this.done(o, t, 1);
    }
    try { this.onFill?.(x); } catch { /* the strategy's reaction never breaks the book */ }
    return x;
  }

  // USD PnL, marking the position at px (as the paper book).
  pnl(px) { return this.cash + (px > 0 ? this.position * px : 0); }
}
