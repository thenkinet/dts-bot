// paper-oms.js: the paper order book (OMS) of paper and replay mode. NOTHING HERE TALKS TO PARADEX.
//
// Like quantpylib's design (one agent, two order managers: a real one live and a mock one in replays), a strategy
// only ever sees an "oms" with place / cancel / resting / position / pnl and an onFill hook. The only oms
// in use is this paper one: no network, no keys, no client. PR #151: the live one (live-oms.js) is built and tested
// with the same interface, but switched off; using it is Thierry's separate go-live decision.
//
// PR #134 (build step 2, quantpylib gap 3): this file now only KEEPS our orders, position, cash, fees and records.
// WHEN the market would have filled an order is decided by the paper exchange (paper-exchange.js: delays, trade
// through, book cross, RPI rules), passed in as `exchange`. PR #165: the full-cross rule lives there.

import { PaperExchange } from './paper-exchange.js';
import { PRO_FEES } from './order-budget.js';

let seq = 0;

export class PaperOms {
  // onDone(order, endTime, how): an order leaves the book (PR #66, for the dashboard's order view).
  // how: 0 = cancelled (re-quote or exit dropped), 1 = fully filled, 2 = fast cancel, 3 = pulled (gate closed).
  // idPrefix (PR #130): a strategy slot's name, so its order ids say whose they are ("fsq-p12"); none for the books.
  // exchange (PR #134): who decides fills (paper-exchange.js); by default one with the measured delays ackMs / cancelMs.
  // Fees (PR #143, Paradex's fee page docs.paradex.trade/trading/trading-fees, read 5 Dec 2026, as Thierry asked): Pro
  // maker 0.5 bp flat; Pro taker 4.5 bp (tier Pro 0, under 1M USD of 14-day volume; tiers down to 3.5 bp, discounts
  // never below 1.75 bp); Retail 0 maker and 0 taker (order-budget.js RETAIL_FEES). Our account's own rate: unverified.
  constructor({ ackMs = 14, cancelMs = 11, makerFeeBps = PRO_FEES.makerFeeBps, rpiFeeBps = makerFeeBps, takerFeeBps = PRO_FEES.takerFeeBps, onFill = null, onDone = null, now = () => Date.now(), idPrefix = '', exchange = null } = {}) {
    Object.assign(this, { makerFeeBps, rpiFeeBps, takerFeeBps, onFill, onDone, now, idPrefix });
    this.takes = [];           // build step 4: taker orders sent, not at Paradex yet ({ id, side, size, limitPx, sentAt, liveAt, taker: true })
    this.exchange = exchange || new PaperExchange({ ackMs, cancelMs });
    this.orders = new Map();   // id -> { id, side, price, size, remaining, role, sentAt, liveAt, cancelAt, meta }
    this.position = 0;         // BTC, + long
    this.cash = 0;             // USD
    this.fees = 0;
    this.fills = [];           // newest last, capped
    this.records = null;       // PR #122: exchange-style records (ledger.js), plugged in by the engine
    this.counts = { placed: 0, cancelled: 0, fills: 0, volume: 0, filledOrders: 0,
      // PR #75: cancels by reason: cycle = re-quote or exit tidied (normal), toxic = fast cancel or flow alarm, pull = gate closed
      cancelBy: { cycle: 0, toxic: 0, pull: 0 },
      takes: 0, takesFilled: 0, takesMissed: 0, takerVolume: 0 };
  }

  // Build step 4: a taker order (IOC, price limit limitPx; none = any price). The paper exchange fills it, or not,
  // when it reaches Paradex (onTakes). Returns its id.
  take({ side, size, limitPx = null, meta = null }, t = this.now()) {
    const id = `${this.idPrefix ? `${this.idPrefix}-` : ''}t${++seq}`;
    const k = { id, side, size, remaining: size, price: limitPx, limitPx, role: 'take', taker: true, meta, sentAt: t, liveAt: this.exchange.liveAt(t), cancelAt: null };
    this.takes.push(k);
    this.counts.takes++;
    this.rec('placed', k);
    return id;
  }

  // Signed size of the taker orders still on their way (+ buys).
  pendingTakes() { let q = 0; for (const k of this.takes) q += k.side === 'BUY' ? k.remaining : -k.remaining; return round8(q); }

  // The taker orders that have reached Paradex by t: each fills at the best opposite price, or not at all.
  onTakes(t, bid, ask) {
    if (!this.takes.length) return [];
    const out = [];
    this.takes = this.takes.filter((k) => {
      if (t < k.liveAt) return true;
      const px = this.exchange.matchTake(k, bid, ask);
      if (px == null) { this.counts.takesMissed++; k.remaining = k.size; this.done(k, t, 4); return false; }
      k.price = px;
      this.counts.takesFilled++; this.counts.takerVolume += k.size * px;
      out.push(this.fill(k, k.size, t, 'take'));
      return false;
    });
    for (const f of out) { try { this.onFill?.(f); } catch { /* the strategy's reaction never breaks the book */ } }
    return out;
  }

  place({ side, price, size, role = 'ladder', meta = null }, t = this.now()) {
    const id = `${this.idPrefix ? `${this.idPrefix}-` : ''}p${++seq}`;
    this.orders.set(id, { id, side, price, size, remaining: size, role, meta, sentAt: t, liveAt: this.exchange.liveAt(t), cancelAt: null });
    this.counts.placed++;
    this.rec('placed', this.orders.get(id));
    return id;
  }

  // why: null (re-quote), 'fast' (fast cancel), 'flow' (flow alarm, PR #67), 'pull' (gate closed) or 'stp' (step 5: expired
  // so another of our strategies' taker order does not trade with it): only recorded, it changes nothing.
  cancel(id, t = this.now(), why = null) {
    const o = this.orders.get(id);
    if (!o || o.cancelAt != null) return false;
    o.cancelAt = this.exchange.cancelAt(t, o);   // PR #191: + Retail's 300 ms minimum quote life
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
      if (o.cancelAt != null && t >= o.cancelAt) { this.orders.delete(id); this.done(o, o.cancelAt, o.why === 'fast' || o.why === 'flow' ? 2 : o.why === 'pull' ? 3 : o.why === 'stp' ? 5 : 0); }
    }
  }

  done(o, t, how) { this.rec('done', o, t, how); try { this.onDone?.(o, t, how); } catch { /* the record never breaks the book */ } }
  // PR #122: the exchange-style records (ledger.js paperLedgerHooks), when the engine plugs them in. Never breaks the book.
  rec(kind, ...a) { if (this.records) { try { this.records[kind](...a); } catch { /* a record never breaks the book */ } } }

  // One Paradex trade: { at, px, sz, side } with side = the taker's side (BUY = someone bought). The paper exchange
  // says which of our orders it fills (paper-exchange.js); this book books the fills.
  onTrade(tr) {
    const t = tr.at;
    this.sweep(t);
    const out = this.exchange.matchTrade(this.orders.values(), tr).map(({ o, q }) => this.fill(o, q, t, 'trade'));
    for (const f of out) { try { this.onFill?.(f); } catch { /* the strategy's reaction never breaks the book */ } }
    return out;
  }

  // PR #92: Paradex's best bid / ask at time t; the paper exchange says which orders the opposite best price reached.
  // PR #165: + the size at the best bid / ask (the most a book cross can fill).
  onBook(t, bid, ask, bidSz = null, askSz = null) {
    if (!(bid > 0) || !(ask > 0) || ask < bid) return [];
    this.sweep(t);
    const out = this.exchange.matchBook(this.orders.values(), t, bid, ask, bidSz, askSz).map(({ o, q, cancelling }) => {
      this.counts.crossFills = (this.counts.crossFills || 0) + 1;
      return this.fill(o, q, t, 'book', cancelling);
    });
    for (const f of out) { try { this.onFill?.(f); } catch { /* the strategy's reaction never breaks the book */ } }
    return out;
  }

  // how: 'trade' (a recorded trade went through our price), 'book' (the API book crossed our price, no trade needed),
  // 'take' (our own taker order). cancelling (PR #204): a book fill while our cancel was on its way.
  fill(o, q, t, how, cancelling = false) {
    o.remaining -= q;
    const fee = (q * o.price * (o.taker ? this.takerFeeBps : o.role === 'rpi' ? this.rpiFeeBps : this.makerFeeBps)) / 10_000;
    const sgn = o.side === 'BUY' ? 1 : -1;
    this.position = round8(this.position + sgn * q);
    this.cash -= sgn * q * o.price + fee;
    this.fees += fee;
    const f = { at: t, id: o.id, side: o.side, price: o.price, size: q, role: o.role, meta: o.meta, fee, how, ...(cancelling ? { cancelling: true } : {}), ...(o.taker ? { liquidity: 'TAKER' } : {}) };
    this.fills.push(f); if (this.fills.length > 200) this.fills.shift();
    this.rec('filled', o, f);
    this.counts.fills++; this.counts.volume += q * o.price;
    if (o.role === 'rpi') { this.counts.rpiFills = (this.counts.rpiFills || 0) + 1; this.counts.rpiVolume = (this.counts.rpiVolume || 0) + q * o.price; }
    if (o.remaining <= 1e-12) { if (!o.taker) this.orders.delete(o.id); this.counts.filledOrders++; this.done(o, t, 1); }
    return f;
  }

  // Paper PnL in USD, marking the position at px.
  pnl(px) { return this.cash + (px > 0 ? this.position * px : 0); }
}

const round8 = (x) => Math.round(x * 1e8) / 1e8;
