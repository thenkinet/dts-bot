// oms.js: our own orders and fills, as Paradex reports them on its private channels.
// H1 is READ-ONLY: this module only listens. It has no method that places, changes or cancels an
// order, and it never will in H1. It exists so the fair price can leave our own orders out of the
// book, and so fills can be reported.

const OPEN = new Set(['NEW', 'OPEN', 'UNTRIGGERED']);

export class ReadOnlyOms {
  constructor({ keepFills = 500 } = {}) {
    this.orders = new Map();   // id -> { id, clientId, market, side, price, size, remaining, status, type, at }
    this.fills = [];           // newest last
    this.keepFills = keepFills;
  }

  onOrder(o, receivedAt) {
    if (!o?.id) return;
    const rec = {
      id: o.id, clientId: o.client_id, market: o.market, side: o.side, type: o.type,
      price: Number(o.price), size: Number(o.size), remaining: Number(o.remaining_size ?? o.size),
      status: o.status, at: Number(o.last_updated_at) || receivedAt, receivedAt,
    };
    if (OPEN.has(o.status) && rec.remaining > 0) this.orders.set(o.id, rec); else this.orders.delete(o.id);
  }

  onFill(f, receivedAt) {
    if (!f?.id) return;
    this.fills.push({
      id: f.id, orderId: f.order_id, market: f.market, side: f.side, price: Number(f.price), size: Number(f.size),
      liquidity: f.liquidity, fee: Number(f.fee), at: Number(f.created_at) || receivedAt, receivedAt,
    });
    if (this.fills.length > this.keepFills) this.fills.splice(0, this.fills.length - this.keepFills);
  }

  // Resting limit orders in one market, for the fair price (stop orders are not in the book).
  resting(market) {
    return [...this.orders.values()].filter((o) => (!market || o.market === market) && o.price > 0 && !/STOP/.test(String(o.type)));
  }
}
