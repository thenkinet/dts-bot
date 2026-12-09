// market-spec.js (PR #147, quantpylib review item 2): ONE rounding rule for every paper order, from Paradex's own
// market settings. Like quantpylib's OMS (orders rounded to the market's specs in one place), and the rule the live
// order manager will use too.
//
// Before this PR the paper code rounded prices in several places (quoter.js, maker.js, each strategy, runner.js,
// portfolio.js), each assuming a 0.1 USD tick. The live code (executor.js, commands.js) read Paradex's market spec.
// Now:
//   price(p, side)   onto the tick: a bid rounds DOWN, an ask rounds UP (never a worse price than asked for)
//   size(q)          onto the size step, rounded down
//   check(o)         why an order would be refused (off the tick, not on the size step, under the minimum value), or null
// The tick, size step and minimum value come from GET /v1/markets (public, no key): the engine reads it at start and
// then once an hour (engine.js refreshSpec), and the hourly rules watch (paradex-watch.js, PR #141) warns when Paradex
// changes it. Until the first read, and in replays and tests, the starting values below are used.
// Read-only: arithmetic only, no network here, no order.
//
// PR #191 (Paradex support, 9 Dec 2026: "read the RPI fee from the market settings rather than hard-coding it; staking
// discounts don't apply to RPI fills"): the same hourly read also takes the RPI maker fee
// (fee_config.rpi_fee.maker_fee.fee, a fraction: 0.00005 = 0.5 bp) into rpiFeeBps. null until read, or when Paradex's
// answer has no sensible value (outside -10..+10 bp): then the paper books keep QUOTE_RPI_FEE_BPS (0.5 bp) as fallback.
export const RPI_FEE_LIMIT_BPS = 10;
export function rpiFeeBpsOf(m) {
  const raw = m?.fee_config?.rpi_fee?.maker_fee;
  const v = raw && typeof raw === 'object' ? raw.fee : raw;
  if (v == null || String(v).trim() === '') return null;
  const f = Number(v);
  if (!Number.isFinite(f)) return null;
  const bps = Math.round(f * 1e4 * 1e4) / 1e4;
  return Math.abs(bps) <= RPI_FEE_LIMIT_BPS ? bps : null;
}

export const DEFAULT_SPEC = { market: 'BTC-USD-PERP', tick: 0.1, step: 0.00001, minNotional: null };
export const SPEC_REFRESH_MS = 3_600_000;

const DEC = new Map();   // tick -> digits kept (cached: this runs on the quoting path)
const digits = (tick) => {
  let d = DEC.get(tick);
  if (d == null) { const s = String(tick), i = s.indexOf('.'); d = Math.max(6, i < 0 ? 0 : s.length - i - 1); DEC.set(tick, d); }
  return d;
};

// A price on a tick grid: BUY rounds down, SELL rounds up (any other side: nearest). The 1e-9 margin keeps a price
// already on the grid where it is despite float noise; toFixed removes the noise from the result.
export function onTick(p, tick, side) {
  const n = side === 'BUY' ? Math.floor(p / tick + 1e-9) : side === 'SELL' ? Math.ceil(p / tick - 1e-9) : Math.round(p / tick);
  return Number((n * tick).toFixed(digits(tick)));
}

export class MarketSpec {
  constructor({ market = DEFAULT_SPEC.market, tick = DEFAULT_SPEC.tick, step = DEFAULT_SPEC.step, minNotional = DEFAULT_SPEC.minNotional } = {}) {
    Object.assign(this, { market, tick, step, minNotional });
    this.source = 'default';      // 'default' until Paradex's own settings were read ('paradex')
    this.readAt = null;
    this.listeners = new Set();   // called with the spec after Paradex changed the tick or the size step
    this.rpiFeeBps = null;        // PR #191: Paradex's RPI maker fee in bp, once read
    this.feeListeners = new Set();   // called with the spec when the RPI maker fee was read for the first time or changed
  }

  price(p, side) { return onTick(p, this.tick, side); }
  size(q) { return onTick(q, this.step, 'BUY'); }

  // Why Paradex would refuse this limit order, or null. { price, size }
  check({ price, size }) {
    if (!(price > 0) || Math.abs(this.price(price) - price) > this.tick * 1e-6) return `price ${price} is not on the ${this.tick} tick`;
    if (!(size > 0) || Math.abs(this.size(size) - size) > this.step * 1e-6) return `size ${size} is not on the ${this.step} step`;
    if (this.minNotional > 0 && price * size < this.minNotional - 1e-9) return `value ${(price * size).toFixed(2)} USD is under Paradex's minimum of ${this.minNotional} USD`;
    return null;
  }

  // Paradex's market object (GET /v1/markets results[i]). Returns true when the tick or the size step changed.
  update(m, at = Date.now()) {
    const tick = Number(m?.price_tick_size), step = Number(m?.order_size_increment), min = Number(m?.min_notional);
    if (!(tick > 0) || !(step > 0)) throw new Error('no tick size or size step in Paradex\'s answer');
    const changed = tick !== this.tick || step !== this.step;
    Object.assign(this, { tick, step, minNotional: min > 0 ? min : null, source: 'paradex', readAt: at });
    if (m.symbol) this.market = m.symbol;
    if (changed) for (const fn of this.listeners) { try { fn(this); } catch { /* a listener never breaks the update */ } }
    const rpi = rpiFeeBpsOf(m);
    if (rpi != null && rpi !== this.rpiFeeBps) {
      this.rpiFeeBps = rpi;
      for (const fn of this.feeListeners) { try { fn(this); } catch { /* a listener never breaks the update */ } }
    }
    return changed;
  }

  describe() {
    return `${this.market}: tick ${this.tick} USD, size step ${this.step} BTC, minimum order ${this.minNotional ?? '?'} USD${this.rpiFeeBps != null ? `, RPI maker fee ${this.rpiFeeBps} bp` : ''} (${this.source === 'paradex' ? `Paradex's settings, read ${new Date(this.readAt).toISOString().slice(11, 16)} UTC` : 'starting values, not read from Paradex yet'})`;
  }
}

// PR #191: put Paradex's RPI maker fee (bp; null = not read yet: nothing changes) on a paper order book and its
// settings. A plain field write: nothing on the quoting path. FLOOR (Thierry, 9 Dec): the market setting may not be
// our account's rate (it also lists Pro maker 0 / taker 2 bp, while the fee page and our account say 0.5 / 4.5 bp), so
// paper never charges less than floorBps (QUOTE_RPI_FEE_BPS, 0.5) until a real RPI fill shows our true rate. Paradex's
// value is kept in cfg.rpiFeeParadex for the reports; cfg.rpiFeeFrom = 'paradex' only when Paradex's value is charged.
export function applyRpiFee(oms, cfg, bps, floorBps = 0) {
  if (!(Number.isFinite(bps))) return false;
  const floor = Number.isFinite(floorBps) ? floorBps : 0, charged = Math.max(bps, floor);
  if (oms) oms.rpiFeeBps = charged;
  if (cfg) { cfg.rpiFeeBps = charged; cfg.rpiFeeParadex = bps; cfg.rpiFeeFrom = bps >= floor ? 'paradex' : 'assumed'; }
  return true;
}

// The RPI fee line of a report: "0.5 bp assumed (Paradex's market setting: 0 bp, not proven for our account)".
export function rpiFeeText(cfg) {
  const bps = cfg?.rpiFeeBps ?? 0.5, px = cfg?.rpiFeeParadex;
  if (cfg?.rpiFeeFrom === 'paradex') return `${bps} bp (Paradex's market setting)`;
  return `${bps} bp assumed${Number.isFinite(px) ? ` (Paradex's market setting says ${px} bp, not proven for our account)` : ', unverified'}`;
}

// The spec from settings: QUOTE_TICK (wrangler.toml) is only the starting tick, before Paradex's own is read.
export function specFromEnv(env = {}) {
  const tick = Number(env.QUOTE_TICK);
  return new MarketSpec({ market: env.MARKET || DEFAULT_SPEC.market, tick: tick > 0 ? tick : DEFAULT_SPEC.tick });
}
