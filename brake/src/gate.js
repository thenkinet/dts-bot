// gate.js: everything the brake can say to Paradex. Reading aside, there are three things only:
//   cancel an order, shrink a position, place a stop order for a position.
// The last two always carry REDUCE_ONLY, so Paradex itself refuses to let them open or grow anything. The brake's
// rules (rules.js) see only this file, never the client behind it: a fault there can close a position, not open one.
import { toInt8, fromInt8, floorToTick, ceilToTick } from '../../src/paradex-client.js';
import { isProtective } from '../../src/disaster.js';

export const STOP_AWAY = 0.05;             // the stop's distance from our entry price: the same 5% as the engine's
const MOVES_MS = 3 * 86_400_000;
const ENDED = ['CLOSED', 'CANCELED', 'CANCELLED'];
const rows = (r) => {
  const list = Array.isArray(r) ? r : r?.results;
  // An answer we can't read must never look like an empty account.
  if (!Array.isArray(list)) throw new Error('Paradex sent a list we cannot read');
  return list;
};
const abs = (n) => (n < 0n ? -n : n);

// Our own number for an order, in the engine's format (dts-engine, orders/mod.rs): the first bit says "the brake", the
// last bit says "sell". The engine can then report "the brake was used" instead of "a stranger is trading".
export function brakeId(ms, n, side) {
  return `dts-${((1n << 63n) | (BigInt(Math.floor(ms)) << 22n) | (BigInt(n % 2_000_000) << 1n) | (side === 'SELL' ? 1n : 0n)).toString(16)}`;
}

export class Gate {
  #px; #now; #n = 0; #specs = new Map();
  constructor(px, now = Date.now) { this.#px = px; this.#now = now; }

  // Orders first, positions second: a quote that traded in between then shows in the position.
  async read() {
    const orders = rows(await this.#px.openOrders()).filter((o) => !ENDED.includes(o.status)).map((o) => ({
      id: String(o.id), market: o.market, side: o.side, type: o.type,
      keeps: isProtective(o),                                             // a reduce-only stop or take-profit
      stop: isProtective(o) && o.type.startsWith('STOP'),
      size: toInt8(o.remaining_size || o.size),
    }));
    const positions = rows(await this.#px.positions()).filter((p) => p.status !== 'CLOSED').map((p) => {
      const raw = toInt8(p.size), size = p.side ? (p.side === 'SHORT' ? -abs(raw) : abs(raw)) : raw;
      return { market: p.market, size, entry: Number(p.average_entry_price || 0) };
    }).filter((p) => p.size !== 0n);
    return { orders, positions };
  }

  // Paradex's own figure for the account, in dollars.
  async value() {
    const v = Number((await this.#px.accountInfo())?.account_value);
    if (!Number.isFinite(v)) throw new Error('Paradex sent no account value');
    return v;
  }

  // Deposits (+) and withdrawals (-) of the last days, in dollars. Moving money isn't a loss, so the guard has to know.
  async moves() {
    return rows(await this.#px.transfers(this.#now() - MOVES_MS)).filter((m) => ['AVAILABLE', 'COMPLETED'].includes(m.status) && m.token === 'USDC' && ['IN', 'OUT'].includes(m.direction))
      .map((m) => ({ id: String(m.id), at: Number(m.created_at), usd: Math.abs(Number(m.amount)) * (m.direction === 'OUT' ? -1 : 1) })).filter((m) => Number.isFinite(m.usd));
  }

  cancel(order) { return this.#px.cancelOrder(order.id); }

  // Last resort: Paradex's "cancel all" in one market. It takes the stop orders too.
  cancelAll(market) { return this.#px.cancelAll(market); }

  // Closes the whole position at once, at most `worse` (0.01 = 1%) from the mark price. What can't trade there is cancelled.
  async shrink(position, worse) {
    const { tick } = await this.#spec(position.market), mark = await this.#mark(position.market), side = away(position);
    const price = side === 'SELL' ? floorToTick(mark * (1 - worse), tick) : ceilToTick(mark * (1 + worse), tick);
    return this.#send({ market: position.market, side, type: 'LIMIT', instruction: 'IOC', size: fromInt8(abs(position.size)), price });
  }

  // A stop order for `size` of the position, 5% from our entry. When the price is already past that point, 5% from the
  // price: placing a stop must protect the position, not sell it on the spot.
  async protect(position, size) {
    const { tick } = await this.#spec(position.market), mark = await this.#mark(position.market), side = away(position);
    const at = (from) => (side === 'SELL' ? floorToTick(from * (1 - STOP_AWAY), tick) : ceilToTick(from * (1 + STOP_AWAY), tick));
    let trigger = at(position.entry > 0 ? position.entry : mark);
    if (side === 'SELL' ? Number(trigger) >= mark : Number(trigger) <= mark) trigger = at(mark);
    return this.#send({ market: position.market, side, type: 'STOP_MARKET', instruction: 'GTC', size: fromInt8(size), triggerPrice: trigger });
  }

  #send(o) { return this.#px.placeOrder({ ...o, flags: ['REDUCE_ONLY'], clientId: brakeId(this.#now(), ++this.#n, o.side) }); }

  async #spec(market) {
    if (!this.#specs.has(market)) this.#specs.set(market, { tick: (await this.#px.market(market)).price_tick_size });
    return this.#specs.get(market);
  }

  async #mark(market) {
    const mark = Number((await this.#px.marketSummary(market)).mark_price);
    if (!(mark > 0)) throw new Error(`no mark price for ${market}`);
    return mark;
  }
}

const away = (position) => (position.size > 0n ? 'SELL' : 'BUY');
