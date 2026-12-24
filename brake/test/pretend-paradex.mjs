// pretend-paradex.mjs: a small Paradex behind `fetch`, so the tests run the brake's real client, signatures included.
// It refuses what the real one refuses (as documented): a reduce-only order that is larger than the position or on the
// wrong side is cancelled, and an order more than 5% from the mark price is refused. `faults` make it misbehave.
import { toInt8, fromInt8 } from '../../src/paradex-client.js';

export const BTC = 'BTC-USD-PERP', ETH = 'ETH-USD-PERP';
const abs = (n) => (n < 0n ? -n : n);

export class PretendParadex {
  constructor({ mark = 90_000, now = () => 0, random = Math.random } = {}) {
    Object.assign(this, { now, random });
    this.mark = { [BTC]: mark, [ETH]: 3_000 };
    this.touch = 0.001;                    // the best bid and ask, this far from the mark price
    this.depth = null;                     // how much one closing order finds (units); null = enough
    this.positions = {};                   // market -> { size, entry }
    this.orders = new Map();
    this.said = [];                        // every order and cancel it was sent
    this.broken = [];                      // rules that must never be broken, broken
    this.faults = {};                      // down, loseAnswer, refuse (0 to 1); stuck: order ids that can't be cancelled
    this.onCall = null;                    // the rest of the world, before every call
    this.value = 151.02;                   // dollars on the account; only the tests change it
    this.moves = [];                       // deposits and withdrawals
    this.n = 0;
  }

  hold(size, { market = BTC, entry = this.mark[market] } = {}) { this.positions[market] = { size: toInt8(size), entry }; }
  size(market = BTC) { return fromInt8(this.positions[market]?.size ?? 0n); }
  quote(side, size, { market = BTC, price = this.mark[market], ...more } = {}) { return this.#add({ market, side, type: 'LIMIT', instruction: 'POST_ONLY', size: String(size), price: String(price), flags: [], ...more }); }
  stop(size, { market = BTC, side = 'SELL', ...more } = {}) { return this.#add({ market, side, type: 'STOP_MARKET', size: String(size), trigger_price: '1', flags: ['REDUCE_ONLY'], ...more }); }
  open(market) { return [...this.orders.values()].filter((o) => o.status !== 'CLOSED' && (!market || o.market === market)); }
  quotes() { return this.open().filter((o) => o.type === 'LIMIT'); }
  stops(market) { return this.open(market).filter((o) => o.type !== 'LIMIT'); }
  // Somebody takes one of our quotes.
  take(id) { const o = this.orders.get(id); if (o?.status !== 'CLOSED') { o.status = 'CLOSED'; this.#trade(o.market, o.side, toInt8(o.size), Number(o.price)); } }

  #add(o) { const id = `o${++this.n}`; this.orders.set(id, { id, status: o.type === 'LIMIT' ? 'OPEN' : 'UNTRIGGERED', remaining_size: o.size, ...o }); return id; }
  #trade(market, side, units, price) {
    const p = (this.positions[market] ??= { size: 0n, entry: price }), before = p.size;
    p.size += side === 'BUY' ? units : -units;
    if (before === 0n || (before > 0n) !== (p.size > 0n)) p.entry = price;
  }

  fetch = async (url, { method = 'GET', body } = {}) => {
    const u = new URL(url), path = u.pathname.replace('/v1', ''), market = u.searchParams.get('market');
    this.onCall?.(method, path);
    const { down = 0, loseAnswer = 0 } = this.faults;
    const no = (status, message) => new Response(JSON.stringify({ message }), { status });
    if (this.random() < down) return no(503, 'maintenance');
    const answer = this.#answer(method, path, market, body && JSON.parse(body), no);
    // The order or cancel was carried out, but we never hear of it.
    if (this.random() < loseAnswer) throw new TypeError('connection lost');
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  };

  #answer(method, path, market, body, no) {
    if (path === '/system/config') return { starknet_chain_id: 'PRIVATE_SN_POTC_SEPOLIA' };
    if (path.startsWith('/auth/')) return { jwt_token: 'pretend' };
    if (path === '/markets') return { results: [{ symbol: market, price_tick_size: '0.1', order_size_increment: '0.00001' }] };
    if (path === '/markets/summary') return { results: [{ symbol: market, mark_price: String(this.mark[market]) }] };
    if (path === '/account') return { account_value: String(this.value) };
    if (path === '/transfers') return { results: this.moves };
    if (path === '/positions') {
      return { results: Object.entries(this.positions).map(([m, p]) => ({
        market: m, status: p.size === 0n ? 'CLOSED' : 'OPEN', side: p.size < 0n ? 'SHORT' : 'LONG', size: fromInt8(abs(p.size)), average_entry_price: String(p.entry) })) };
    }
    if (path === '/orders' && method === 'GET') return { results: this.open(market) };
    if (path.startsWith('/orders/by_client_id/')) {
      const o = [...this.orders.values()].find((x) => x.client_id === decodeURIComponent(path.split('/').at(-1)));
      return o ?? no(404, 'no such order');
    }
    if (method === 'DELETE') {
      const id = path.split('/')[2];
      this.said.push(id ? { cancel: id, at: this.now() } : { cancelAll: market, at: this.now() });
      for (const o of id ? [this.orders.get(id)] : this.open(market)) {
        if (!o || o.status === 'CLOSED') return no(400, 'order is closed');
        if (id && this.faults.stuck?.includes(id)) return no(500, 'try later');
        if (id && o.type !== 'LIMIT' && o.flags.includes('REDUCE_ONLY') && this.positions[o.market]?.size) this.broken.push(`stop ${id} cancelled with a position open`);
        o.status = 'CLOSED';
      }
      return {};
    }
    if (path === '/orders' && method === 'POST') return this.#order(body, no);
    return no(404, path);
  }

  #order(o, no) {
    this.said.push({ order: o, at: this.now() });
    if (!o.flags?.includes('REDUCE_ONLY')) this.broken.push('an order without REDUCE_ONLY');
    if (!JSON.parse(o.signature)?.[1]) this.broken.push('an order without a signature');
    if ([...this.orders.values()].some((x) => x.client_id === o.client_id)) return no(400, 'client id used before');
    if (this.random() < (this.faults.refuse ?? 0)) return no(400, 'refused');
    const mark = this.mark[o.market], held = this.positions[o.market]?.size ?? 0n, size = toInt8(o.size);
    if (o.type === 'LIMIT' && Math.abs(Number(o.price) / mark - 1) > 0.05) return no(400, 'price too far from the mark price');
    const id = this.#add(o), kept = this.orders.get(id);
    const shrinks = (o.side === 'SELL' ? held > 0n : held < 0n) && size <= abs(held);
    if (o.type !== 'LIMIT') { if (!shrinks) kept.status = 'CLOSED'; return { ...kept }; }
    if (o.instruction !== 'IOC') this.broken.push('a resting order');
    if (this.quotes().some((q) => q.id !== id && q.market === o.market)) this.broken.push('closed while a quote was waiting');
    kept.status = 'CLOSED';
    const at = o.side === 'SELL' ? mark * (1 - this.touch) : mark * (1 + this.touch);
    if (shrinks && (o.side === 'SELL' ? Number(o.price) <= at : Number(o.price) >= at)) {
      this.#trade(o.market, o.side, this.depth !== null && this.depth < size ? this.depth : size, at);
    }
    return { ...kept };
  }
}
