// ledger.js: trading records the way an exchange account shows them (PR #122, Thierry: "saving all the trading
// data exactly as what is available on an exchange: position, open orders, trade history and order history").
//
// One Ledger per account: the real Paradex account ('paradex') and each paper book ('pro', 'rpi', 'nohang',
// 'rpinohang'), all with the SAME four tables so they can be compared line by line:
//   order history  every change of every order: NEW, OPEN (resting, or part filled), CLOSED (+ reason)
//   trade history  every fill: price, size, fee, maker/taker, RPI
//   positions      one row a minute: size, average entry, mark, unrealised and realised PnL, fees
//   open orders    one row per resting order, every minute
// Statuses and reasons follow Paradex's own words (NEW / OPEN / CLOSED; FILLED, USER_CANCELED ...), so a paper
// book's records read like the real account's.
//
// Read-only bookkeeping: nothing here can place, change or cancel an order. It is called from the paper order
// book (paper-oms.js) and from Paradex's private channels (orders, fills); saved once a minute (recorder.js).
import { PAPER_BOOKS } from './books.js';
import { SLOT_IDS, PORTFOLIO } from './slots.js';

export const LEDGER_PREFIX = 'h1r:';
// The accounts with records: our real Paradex account and each paper book.
// PR #130: plus one per strategy slot (slots.js), so their records are saved, kept and archived the same way.
// Build step 3: plus the shared portfolio paper account ('pf'), which records every order of its slots, as Paradex will.
export const LEDGER_NAMES = ['paradex', ...PAPER_BOOKS.map((b) => b.id), ...SLOT_IDS, PORTFOLIO.id];
export const ledgerPrefix = (name) => `${LEDGER_PREFIX}${name}:`;
export const ORDER_EVENT_COLS = ['t', 'order_id', 'status', 'side', 'type', 'price', 'size', 'remaining', 'flags', 'reason'];
export const FILL_EVENT_COLS = ['t', 'fill_id', 'order_id', 'side', 'price', 'size', 'fee', 'liquidity', 'rpi'];
export const POSITION_COLS = ['t', 'size', 'avg_entry', 'mark', 'upnl', 'realised', 'fees'];
export const OPEN_ORDER_COLS = ['t', 'order_id', 'side', 'type', 'price', 'size', 'remaining', 'flags', 'placed'];
const MAX_EVENTS = 5_000;    // per minute and table; beyond, counted (dropped) instead of kept

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const r8 = (x) => (x == null ? null : Math.round(x * 1e8) / 1e8);
const r4 = (x) => (x == null ? null : Math.round(x * 1e4) / 1e4);

export class Ledger {
  constructor(name) {
    this.name = name;
    this.open = new Map();     // order id -> [order_id, side, type, price, size, remaining, flags, placed]
    this.size = 0; this.avg = null; this.realised = 0; this.fees = 0;
    this.snapshot = null;      // the exchange's own position and open orders (real account), when read
    this.orders = []; this.fills = []; this.dropped = 0;
  }

  // One order change. e: { t, id, status: NEW|OPEN|CLOSED, side, type, price, size, remaining, flags, reason, placed }
  order(e) {
    const row = [e.t, e.id, e.status, e.side, e.type ?? 'LIMIT', num(e.price), num(e.size), num(e.remaining), e.flags ?? '', e.reason ?? ''];
    if (this.orders.length < MAX_EVENTS) this.orders.push(row); else this.dropped++;
    if (e.status === 'CLOSED' || !(num(e.remaining) > 0)) this.open.delete(e.id);
    else this.open.set(e.id, [e.id, e.side, e.type ?? 'LIMIT', num(e.price), num(e.size), num(e.remaining), e.flags ?? '', e.placed ?? this.open.get(e.id)?.[7] ?? e.t]);
  }

  // One fill. e: { t, id, orderId, side: BUY|SELL, price, size, fee, liquidity: MAKER|TAKER, rpi }
  fill(e) {
    const q = num(e.size), px = num(e.price), fee = num(e.fee) || 0;
    if (!(q > 0) || !(px > 0)) return;
    if (this.fills.length < MAX_EVENTS) this.fills.push([e.t, e.id ?? '', e.orderId ?? '', e.side, px, q, r8(fee), e.liquidity ?? '', e.rpi ? 1 : '']);
    else this.dropped++;
    // Average-cost position: adding moves the average, reducing books the PnL at the average.
    const sgn = String(e.side).toUpperCase() === 'BUY' ? 1 : -1;
    const pos = this.size;
    this.fees += fee;
    if (pos === 0 || Math.sign(pos) === sgn) {
      this.avg = ((this.avg || 0) * Math.abs(pos) + px * q) / (Math.abs(pos) + q);
      this.size = r8(pos + sgn * q);
      return;
    }
    const closed = Math.min(q, Math.abs(pos));
    this.realised += closed * (px - this.avg) * Math.sign(pos);
    this.size = r8(pos + sgn * q);
    if (this.size === 0) this.avg = null;
    else if (Math.sign(this.size) !== Math.sign(pos)) this.avg = px;   // flipped: the rest opened at this price
  }

  // The exchange's own view (real account): its position and open orders replace ours in the minute rows.
  // position: { size (signed), avgEntry, upnl, realised } or null (flat); open: [{ id, side, type, price, size, remaining, flags, placed }]
  setSnapshot({ position, open, t }) { this.snapshot = { position, open, t }; }

  // The minute's rows (positions, open orders) at time t with the mark price, then the minute's events.
  drain(t, mark) {
    const snap = this.snapshot;
    let pos;
    if (snap?.position !== undefined) {
      const p = snap.position || {};
      pos = [t, r8(num(p.size) ?? 0), num(p.avgEntry), num(mark), r4(num(p.upnl)), r4(num(p.realised)), r4(this.fees)];
    } else {
      const upnl = this.size && this.avg && mark > 0 ? (mark - this.avg) * this.size : 0;
      pos = [t, this.size, this.avg == null ? null : r4(this.avg), num(mark), r4(upnl), r4(this.realised), r4(this.fees)];
    }
    const open = snap?.open
      ? snap.open.map((o) => [t, o.id, o.side, o.type ?? 'LIMIT', num(o.price), num(o.size), num(o.remaining), o.flags ?? '', o.placed ?? ''])
      : [...this.open.values()].map((o) => [t, ...o]);
    const out = { orders: this.orders, fills: this.fills, positions: [pos], open, dropped: this.dropped || undefined };
    this.orders = []; this.fills = []; this.dropped = 0;
    return out;
  }

  // The minute not saved yet (for a live view), without starting a new minute.
  peek() { return { orders: this.orders.length, fills: this.fills.length, open: this.open.size, size: this.size }; }
}

// ---- The real account: Paradex's private messages and REST answers, mapped onto the ledger ----
// Field names follow Paradex's docs (orders / fills channels, GET /positions, GET /orders); unverified on live answers.

export function paradexOrderEvent(o, receivedAt) {
  if (!o?.id) return null;
  const flags = [].concat(o.instruction || [], o.flags || []).filter(Boolean).join('|');
  return {
    t: num(o.last_updated_at) || receivedAt, id: String(o.id), status: String(o.status || ''), side: o.side, type: o.type,
    price: o.price, size: o.size, remaining: o.remaining_size ?? (o.status === 'CLOSED' ? 0 : o.size), flags,
    reason: o.cancel_reason || (o.status === 'CLOSED' && Number(o.remaining_size) === 0 ? 'FILLED' : ''), placed: num(o.created_at),
  };
}

export function paradexFillEvent(f, receivedAt) {
  if (!f?.id) return null;
  return {
    t: num(f.created_at) || receivedAt, id: String(f.id), orderId: String(f.order_id ?? ''), side: f.side, price: f.price, size: f.size,
    fee: f.fee, liquidity: f.liquidity, rpi: String(f.fill_type || '').toUpperCase() === 'RPI' || String(f.flags || '').includes('RPI'),
  };
}

// GET /positions -> our ledger position for one market (null = flat).
export function paradexPosition(reply, market) {
  const p = (reply?.results || []).find((x) => x.market === market && x.status !== 'CLOSED' && Number(x.size));
  if (!p) return null;
  const size = Math.abs(Number(p.size)) * (String(p.side).toUpperCase() === 'SHORT' || Number(p.size) < 0 ? -1 : 1);
  return { size, avgEntry: p.average_entry_price, upnl: p.unrealized_pnl, realised: p.realized_positional_pnl ?? p.realized_pnl };
}

// GET /orders -> open order rows.
export function paradexOpenOrders(reply, market) {
  return (reply?.results || []).filter((o) => !market || o.market === market).map((o) => {
    const e = paradexOrderEvent(o, null);
    return { id: e.id, side: e.side, type: e.type, price: e.price, size: e.size, remaining: e.remaining, flags: e.flags, placed: e.placed };
  });
}

// ---- The paper books: wire a PaperOms to its ledger ----
// how (PaperOms onDone): 0 = re-quote cancel, 1 = filled, 2 = fast cancel, 3 = pulled (gate closed).
// Build step 4: 4 = a taker order (IOC) that found no price within its limit (Paradex's exact wording unverified).
const CANCEL_REASON = { 0: 'USER_CANCELED', 1: 'FILLED', 2: 'USER_CANCELED:fast', 3: 'USER_CANCELED:pull', 4: 'IOC_NOT_FILLED', 5: 'SELF_TRADE_PREVENTION' };
export function paperFlags(o) { return [o.taker ? 'IOC' : 'POST_ONLY', o.role === 'rpi' ? 'RPI' : null, o.role || null].filter(Boolean).join('|'); }

// Build step 3: one paper order book writing into several accounts' records (its slot's and the portfolio's).
export function fanOutHooks(...hooks) {
  return {
    placed: (...a) => { for (const h of hooks) h.placed(...a); },
    filled: (...a) => { for (const h of hooks) h.filled(...a); },
    done: (...a) => { for (const h of hooks) h.done(...a); },
  };
}

export function paperLedgerHooks(ledger) {
  return {
    placed(o) {
      ledger.order({ t: o.sentAt, id: o.id, status: 'NEW', side: o.side, price: o.price, size: o.size, remaining: o.size, flags: paperFlags(o), placed: o.sentAt });
      ledger.order({ t: o.liveAt, id: o.id, status: 'OPEN', side: o.side, price: o.price, size: o.size, remaining: o.size, flags: paperFlags(o), placed: o.sentAt });
    },
    filled(o, f) {
      ledger.fill({ t: f.at, id: `${o.id}-${f.at}`, orderId: o.id, side: o.side, price: f.price, size: f.size, fee: f.fee, liquidity: o.taker ? 'TAKER' : 'MAKER', rpi: o.role === 'rpi' });
      if (o.remaining > 1e-12) ledger.order({ t: f.at, id: o.id, status: 'OPEN', side: o.side, price: o.price, size: o.size, remaining: r8(o.remaining), flags: paperFlags(o), placed: o.sentAt });
    },
    done(o, t, how) {
      ledger.order({ t, id: o.id, status: 'CLOSED', side: o.side, price: o.price, size: o.size, remaining: r8(Math.max(0, o.remaining)), flags: paperFlags(o), reason: CANCEL_REASON[how] ?? 'USER_CANCELED', placed: o.sentAt });
    },
  };
}
