// runner.js: the strategy plug of the portfolio design (architecture/dts-strategy-portfolio.pdf, build step 1).
// PAPER ONLY: a runner is only ever given a paper order book (paper-oms.js). Nothing here can reach Paradex.
//
// Every strategy plugs in the same way. Each step the runner hands it a context:
//   ctx.t        the time (passed in, never read from the clock, so replays are exact)
//   ctx.market   the market view: best prices, VAMP fair, Binance reference (marketFromFeed, shared with the books)
//   ctx.own      its own position, PnL, resting orders (never another strategy's)
//   ctx.budget   its limits: lot, max position, orders per hour (shrunk by the CRO veto)
//   ctx.signal   its q*, ω, κ (today the contract defaults; per-strategy signals come with contract v2)
//   ctx.ind      the shared indicators (indicators.js, PR #148): minute closes, averages, volatility, trade flow
// every cycle time (slot.cycleMs, 100 ms to 60 s), not on every engine tick, OR sooner when the fair price has moved
// slot.moveBps or more since the last cycle (Thierry, 5 Dec: cycles follow volatility; default MOVE_BPS, 0 = time only).
// and the strategy answers with the orders it wants resting: { orders: [{ side, price, size }], note }.
// Build step 4: it may also ask to "take now": take: [{ side, size, limitBps }] = taker orders (IOC) with a price
// limit limitBps beyond Paradex's best opposite price when sent (default 10; step 5). They pass the same budget, account limits and order budget first.
// Step 5: stp: 'expire-maker' = in the shared account, expire our other strategies' orders in the way instead of
// keeping the limit short of them (portfolio.js).
// The runner then:
//   1. asks "may I trade?" (the feed-health gate) and the CRO veto: closed or paused -> it wants nothing;
//   2. trims the wish to the budget (position room per side, daily loss, orders per hour);
//   3. compares the wish with what rests and does only the difference: keep, cancel, place.
// Build step 3: a slot in the shared portfolio paper account (portfolio.js, runner.account) also passes the
// account's limits after its own (daily loss, position, self-trade guard, hourly orders).
// A strategy never places or cancels by itself, so it can never leave a forgotten order behind.
// PR #152 (quantpylib review item 7): event hooks. Besides want() on its cycle, a strategy may react at once to
//   onReference(ctx, cfg, state, price)  every Binance reference price; may answer { cancel: ['BUY'|'SELL', ...] } to
//                                        pull that side's resting orders at once (a fast cancel, why 'fast');
//   onTrade(trade, cfg, state)           every Paradex trade (state only);
//   onFill(fill, cfg, state)             each of its own fills (state only).
// A "managed" strategy (manages: true, e.g. strategies/maker-slot.js, the market maker) keeps its own orders: the runner
// creates it with create(cfg, deps) and passes every event straight on (tick, reference, flow), solo accounts only.
import { contractParams, applyVeto } from './quoter.js';
import { NO_CRO } from './cro.js';
import { describePortfolio } from './portfolio.js';
import { OrderBudget, applyProfile } from './order-budget.js';
import { MarketSpec } from './market-spec.js';

const EPS = 1e-9;
const r8 = (x) => Math.round(x * 1e8) / 1e8;
const DAY = 86_400_000;
// The cycle time (Thierry, 5 Dec): never faster than the engine's 100 ms tick, never slower than a minute.
export const CYCLE_MIN_MS = 100, CYCLE_MAX_MS = 60_000;
export const cycleMs = (slot) => Math.min(CYCLE_MAX_MS, Math.max(CYCLE_MIN_MS, Number(slot?.cycleMs) || CYCLE_MIN_MS));
// Move-triggered cycles (Thierry, 5 Dec): a new cycle also starts as soon as the fair price is MOVE_BPS (2 bp, about
// two typical 1-second BTC moves) away from where the last cycle saw it, still at most once per 100 ms engine tick.
// Quiet market: cycles every cycleMs; busy market: sooner. The order budgets still decide what can be sent.
export const MOVE_BPS = 2;
export const moveBps = (slot) => { const v = Number(slot?.moveBps ?? MOVE_BPS); return Number.isFinite(v) && v > 0 ? v : 0; };
const HOUR = 3_600_000;

export class StrategyRunner {
  constructor(slot, { strategy, market, oms, now = () => Date.now(), signal = () => null, veto = NO_CRO, bookCross = true, log = null, account = null, spec = null, ind = null, env = {} }) {
    Object.assign(this, { slot, strategy, market, oms, now, signal, veto, bookCross, log });
    // PR #147: the market's tick, size step and minimum order value (market-spec.js), shared by the engine's slots.
    this.spec = spec || new MarketSpec();
    // PR #148: the shared indicators (indicators.js), fed by the engine or /replay, never by the runner.
    this.ind = ind;
    this.account = null;
    if (account) account.join(this);   // sets this.account
    this.cfg = { ...strategy.defaults, ...(slot.settings || {}) };
    this.state = strategy.init ? strategy.init(this.cfg) : {};
    // PR #152: a managed strategy (the market maker) keeps its own orders on this slot's paper book.
    this.managed = null;
    if (strategy.manages) {
      if (account) throw new Error(`slot ${slot.id}: a managed strategy runs on its own (solo) account`);
      this.managed = strategy.create(this.cfg, { market, oms, now, signal, veto, log, env });
    }
    // PR #152: the strategy's own fill hook, after the book's (a managed strategy sets the book's itself).
    if (strategy.onFill && !strategy.manages) {
      const prev = oms.onFill;
      oms.onFill = (f) => { prev?.(f); try { strategy.onFill(f, this.cfg, this.state); } catch { /* never breaks the book */ } };
    }
    this.lastAt = null;
    this.lastFair = null;          // the fair price the last cycle saw (move-triggered cycles)
    this.placedAt = [];            // send times of the last hour's new orders (the order-rate budget)
    // PR #140: a solo slot's own paper account also has its Paradex profile's order limits (order-budget.js); a
    // portfolio slot uses its account's instead.
    this.venue = new OrderBudget(slot.profile || 'pro');
    // Paradex fees by profile (its fee page, read 5 Dec): Pro maker 0.5 / taker 4.5 bp (paper-oms defaults), Retail 0 / 0.
    // PR #144: and Paradex's delays by profile (Retail: ~315 ms speed bump on placing, order-budget.js PROFILE_DELAYS).
    if (!account) applyProfile(oms, this.venue.profile);
    this.day = null; this.dayStartPnl = 0; this.stoppedFor = null;
    this.last = null;
    this.startedAt = null;
    this.stats = { steps: 0, trading: 0, gated: 0, reasons: {}, kept: 0, trimmed: 0, rateHeld: 0, selfCross: 0, lossStops: 0,
      peak: 0, maxDrawdown: 0, maxAbsPos: 0, postOnly: 0, errors: 0, maxOrdersHour: 0, selfTrade: 0, accountTrimmed: 0, moveCycles: 0, tooSmall: 0 };
  }

  // PR #152: event hooks (see the top of this file). A failing hook never breaks the feed.
  onReference(t, px) {
    if (!(px > 0)) return null;
    if (this.managed) return this.managed.onReference(t, px);
    if (!this.strategy.onReference) return null;
    let r = null;
    try { r = this.strategy.onReference({ t, price: px, own: this.own(null) }, this.cfg, this.state, px); } catch { this.stats.errors++; return null; }
    const sides = Array.isArray(r?.cancel) ? r.cancel : [];
    let n = 0;
    for (const o of this.oms.resting()) if (sides.includes(o.side)) { if (this.oms.cancel(o.id, t, 'fast')) n++; }
    if (n) this.stats.fastCancels = (this.stats.fastCancels || 0) + n;
    return n ? { cancelled: n, sides } : null;
  }
  onFlow(t, buy, sell) { this.managed?.onFlow?.(t, buy, sell); }
  onTrade(tr) {
    if (this.managed || !this.strategy.onTrade) return;
    try { this.strategy.onTrade(tr, this.cfg, this.state); } catch { this.stats.errors++; }
  }
  // Does the live feed need to call the hooks (engine wiring: no listener when nothing listens)?
  hooks() { return { ref: Boolean(this.managed || this.strategy.onReference), flow: Boolean(this.managed?.onFlow), trade: Boolean(!this.managed && this.strategy.onTrade) }; }

  // The price used to value the position: the fair price when there is one.
  markPx(m) { return m?.apiVamp > 0 ? m.apiVamp : m?.reference?.price > 0 ? m.reference.price : null; }

  tick(t = this.now()) {
    if (this.startedAt == null) this.startedAt = t;
    // PR #152: a managed strategy does its own 100 ms step (gate, book upkeep, quotes, limits).
    if (this.managed) { this.stats.steps++; this.last = this.managed.tick(t); return this.last; }
    // Paper exchange upkeep, as for the market-making books: cancels that have landed, and book-cross fills.
    this.oms.sweep?.(t);
    const m = this.market.snapshot(t);
    this.oms.onTakes?.(t, m.apiBid, m.apiAsk);   // build step 4: taker orders that have reached Paradex
    if (this.bookCross && this.oms.onBook) this.oms.onBook(t, m.apiBid, m.apiAsk, m.apiBidSz, m.apiAskSz);
    const px = this.markPx(m);
    if (this.lastAt != null && t - this.lastAt < cycleMs(this.slot)) {
      const mv = moveBps(this.slot);
      if (!(mv > 0 && px > 0 && this.lastFair > 0 && (Math.abs(px - this.lastFair) / this.lastFair) * 10_000 >= mv)) return this.last;
      this.stats.moveCycles++;
    }
    this.lastAt = t;
    if (px > 0) this.lastFair = px;
    const s = this.stats;
    s.steps++;
    const pnl = px ? this.oms.pnl(px) : null;
    if (pnl != null) { s.peak = Math.max(s.peak, pnl); s.maxDrawdown = Math.max(s.maxDrawdown, s.peak - pnl); }
    s.maxAbsPos = Math.max(s.maxAbsPos, Math.abs(this.oms.position));

    // 1. May it trade at all?
    const day = Math.floor(t / DAY);
    if (day !== this.day) { this.day = day; this.dayStartPnl = pnl ?? 0; this.stoppedFor = null; }
    // The CRO (cro.js): its veto reads this slot's equity (and its shared account's) now; it can only reduce risk.
    const v = this.veto({ t, pnl, account: this.account ? this.account.pnl(px) : null });
    const p = applyVeto(contractParams(this.signal(), t), v);
    const b = this.budget(p);
    const g = this.market.gate(t);
    let reasons = null;
    // CRO flatten (90% of a loss limit used): pull everything and close the position with one taker order, whatever
    // the feed gate says (closing only reduces risk). Never more than one closing order on its way at a time.
    if (v?.flatten) return this.flatten(t, m, px, v);
    if (!g.ok) reasons = g.reasons;
    else if (p.paused) reasons = [`CRO pause${v?.why ? ` (${v.why})` : ''}`];
    else if (this.stoppedFor === day) reasons = ['daily loss limit'];
    else if (this.account && (reasons = this.account.blocked(t, px))) reasons = [reasons];
    else if (pnl != null && b.dailyLossUsd > 0 && pnl - this.dayStartPnl <= -b.dailyLossUsd) {
      this.stoppedFor = day; s.lossStops++; reasons = ['daily loss limit'];
      this.log?.({ event: 'slot.loss_stop', slot: this.slot.id, pnlDay: pnl - this.dayStartPnl });
    }
    if (reasons) {
      for (const r of reasons) s.reasons[r] = (s.reasons[r] || 0) + 1;
      s.gated++;
      this.apply(t, [], 'pull', true);
      this.account?.watch(t);
      this.last = { t, trading: false, reasons };
      return this.last;
    }

    // 2. Ask the strategy, then trim to the budget.
    const ctx = { t, market: m, signal: p, budget: b, own: this.own(px), spec: this.spec, ind: this.ind };
    let wish;
    try { wish = this.strategy.want(ctx, this.cfg, this.state) || { orders: [] }; } catch (e) {
      s.errors++;
      if (s.errors <= 3 || s.errors % 1000 === 0) this.log?.({ event: 'slot.want_failed', slot: this.slot.id, error: String(e.message || e), n: s.errors });
      wish = { orders: [], note: 'strategy error' };
    }
    let takes = this.takes(wish.take || [], b, m, px);
    let orders = this.trim(wish.orders || [], b, m, takes);
    if (this.account) ({ orders, takes } = this.account.admit(this, { orders, takes }, t, p.sizeMult));
    s.trading++;
    // 3. Do only the difference.
    const did = this.apply(t, orders, null, false, takes);
    this.account?.watch(t);
    this.last = { t, trading: true, note: wish.note ?? null, wanted: orders.length, ...did };
    return this.last;
  }

  // CRO flatten: no resting order, and a taker order (limit 10 bp beyond Paradex's best price) that closes the position.
  flatten(t, m, px, v) {
    const s = this.stats, why = `CRO flatten${v.why ? ` (${v.why})` : ''}`;
    s.reasons[why] = (s.reasons[why] || 0) + 1;
    s.gated++;
    const pos = r8(this.oms.position), pending = this.oms.pendingTakes?.() ?? 0;
    let takes = [];
    if (Math.abs(pos) > EPS && Math.abs(pending) < EPS && this.oms.take) {
      const side = pos > 0 ? 'SELL' : 'BUY', size = this.spec.size(Math.abs(pos));
      const ref = side === 'BUY' ? (m?.apiAsk > 0 ? m.apiAsk : px) : (m?.apiBid > 0 ? m.apiBid : px);
      if (size > 0 && ref > 0) {
        takes = [{ side, size, limitPx: this.spec.price(ref * (1 + (side === 'BUY' ? 10 : -10) / 10_000), side) }];
        s.croFlattens = (s.croFlattens || 0) + 1;
        this.log?.({ event: 'cro.flatten', slot: this.slot.id, position: pos, why: v.why });
      }
    }
    // force: a pull and a closing order always pass the order budgets (they only reduce risk).
    const did = this.apply(t, [], 'cro', true, takes);
    this.account?.watch(t);
    this.last = { t, trading: false, reasons: [why], ...did };
    return this.last;
  }

  // The budget in force: the slot's, shrunk (never grown) by the CRO veto's size factor.
  budget(p) {
    const B = this.slot.budget || {};
    const lot = B.lot || 0.0002, mult = Math.max(0, Math.min(1, p.sizeMult ?? 1));
    return { lot, maxPos: r8((B.maxLots ?? 0) * lot * mult), ordersPerHour: B.ordersPerHour ?? 0, dailyLossUsd: B.dailyLossUsd ?? 0 };
  }

  own(px) {
    return { position: this.oms.position, pendingTakes: this.oms.pendingTakes?.() ?? 0, pnl: px ? this.oms.pnl(px) : null, fees: this.oms.fees,
      resting: this.oms.resting().map((o) => ({ id: o.id, side: o.side, price: o.price, size: o.size, remaining: o.remaining })) };
  }

  // Budget layer 1: well-formed orders only; never a bid at or above its own ask (it would trade with itself);
  // post-only (step 3): never a bid at or above Paradex's best ask, nor an ask at or below its best bid (Paradex
  // would refuse it); per side, the wanted size never takes the position past maxPos (orders kept in the strategy's
  // order, nearest first; one that does not fit is dropped).
  // Build step 4: "take now" wishes, to taker orders: a price limit from fair (never through it: limitBps >= 0), and
  // whole sizes within the position room (position + taker orders on their way). They come before resting orders.
  takes(list, b, m, px) {
    const fair = m?.apiVamp > 0 ? m.apiVamp : px;
    if (!list.length || !(fair > 0) || !this.oms.take) return [];
    const room = this.room(b), out = [];
    for (const w of list) {
      if ((w.side !== 'BUY' && w.side !== 'SELL') || !(w.size > 0)) continue;
      if (w.size > room[w.side] + EPS) { this.stats.trimmed++; continue; }
      room[w.side] -= w.size;
      // Step 5: the limit is limitBps BEYOND Paradex's best opposite price when sent (the slippage it accepts while the
      // order travels), not from fair: Paradex's API book is 15-40 bp wide, so a limit 10 bp from fair never fills.
      const bps = Math.max(0, Number.isFinite(w.limitBps) ? w.limitBps : 10);
      const ref = w.side === 'BUY' ? (m?.apiAsk > 0 ? m.apiAsk : fair) : (m?.apiBid > 0 ? m.apiBid : fair);
      // PR #147: the limit on the tick, never looser than asked (a buy limit rounds down, a sell limit up).
      out.push({ side: w.side, size: w.size, limitPx: this.spec.price(ref * (1 + (w.side === 'BUY' ? bps : -bps) / 10_000), w.side), ...(w.stp === 'expire-maker' ? { stp: 'expire-maker' } : {}) });
    }
    return out;
  }

  // Position room per side under maxPos: what the position plus taker orders on their way leave.
  room(b) {
    const pos = r8(this.oms.position + (this.oms.pendingTakes?.() ?? 0));
    return { BUY: b.maxPos - pos, SELL: b.maxPos + pos };
  }

  trim(orders, b, m = null, takes = []) {
    // PR #147: every wished order onto Paradex's grid first (market-spec.js: a bid's price rounds down, an ask's up, the
    // size down to the step); one Paradex would refuse (under its minimum order value) is dropped and counted.
    const sp = this.spec;
    let ok = orders.filter((o) => (o.side === 'BUY' || o.side === 'SELL') && o.price > 0 && o.size > 0)
      .map((o) => ({ ...o, price: sp.price(o.price, o.side), size: sp.size(o.size) }))
      .filter((o) => {
        if (o.size > 0 && !(sp.minNotional > 0 && o.price * o.size < sp.minNotional - 1e-9)) return true;
        this.stats.tooSmall++; return false;
      });
    if (m) {
      const n = ok.length;
      ok = ok.filter((o) => (o.side === 'BUY' ? !(m.apiAsk > 0 && o.price >= m.apiAsk) : !(m.apiBid > 0 && o.price <= m.apiBid)));
      this.stats.postOnly += n - ok.length;
    }
    const bids = ok.filter((o) => o.side === 'BUY'), asks = ok.filter((o) => o.side === 'SELL');
    if (bids.length && asks.length && Math.max(...bids.map((o) => o.price)) >= Math.min(...asks.map((o) => o.price))) {
      this.stats.selfCross++;
      return [];
    }
    const out = [], room = this.room(b);
    for (const k of takes) room[k.side] -= k.size;   // the takes go first
    for (const o of ok) {
      if (o.size <= room[o.side] + EPS) { room[o.side] -= o.size; out.push(o); } else this.stats.trimmed++;
    }
    return out;
  }

  // Compare the wish with what rests: keep the same side and price, cancel the rest, place what is missing.
  // Orders-per-hour: when the new orders would not fit in the hour's budget, nothing changes this step (the
  // old quotes stay) — except a pull, which is always allowed.
  apply(t, orders, why, force, takes = []) {
    const rest = this.oms.resting(), used = new Set(), toPlace = [];
    for (const w of orders) {
      const o = rest.find((r) => !used.has(r.id) && r.side === w.side && Math.abs(r.price - w.price) < EPS && r.remaining > EPS);
      if (o) used.add(o.id); else toPlace.push(w);
    }
    const toCancel = rest.filter((r) => !used.has(r.id));
    const hourAgo = t - 3_600_000;
    while (this.placedAt.length && this.placedAt[0] <= hourAgo) this.placedAt.shift();
    const limit = this.slot.budget?.ordersPerHour ?? 0, nNew = toPlace.length + takes.length;
    if (!force && nNew && limit > 0 && this.placedAt.length + nNew > limit) {
      this.stats.rateHeld++;
      return { placed: 0, cancelled: 0, kept: rest.length, held: true };
    }
    // Build step 3: the shared account's hourly budget too (all its strategies together).
    const w = force ? null : this.account ? this.account.rateFull(t, nNew) : this.venue.full(t, nNew);
    if (w) {
      this.stats.rateHeld++;
      return { placed: 0, cancelled: 0, kept: rest.length, held: true, by: this.account ? 'account' : 'profile', window: w };
    }
    for (const o of toCancel) this.oms.cancel(o.id, t, why);
    // Step 5: a take with stp 'expire-maker' first expires our own resting orders in its way (portfolio.js).
    for (const k of takes) for (const x of k.expire || []) x.oms.cancel(x.id, t, 'stp');
    for (const w of toPlace) { this.oms.place({ side: w.side, price: w.price, size: w.size, role: w.role || 'quote', meta: { slot: this.slot.id } }, t); this.placedAt.push(t); }
    for (const k of takes) { this.oms.take({ side: k.side, size: k.size, limitPx: k.limitPx, meta: { slot: this.slot.id } }, t); this.placedAt.push(t); }
    // PR #191: the step's new orders go out together: on Retail one batch request (1 unit per 50 orders).
    if (nNew) { if (this.account) this.account.placed(t, nNew); else this.venue.add(t, nNew); }
    if (this.placedAt.length > this.stats.maxOrdersHour) this.stats.maxOrdersHour = this.placedAt.length;
    this.stats.kept += used.size;
    return { placed: toPlace.length, cancelled: toCancel.length, kept: used.size, ...(takes.length ? { took: takes.length } : {}) };
  }

  // Fill rate (Thierry, 5 Dec: every slot always measures it, to watch itself): fills an hour since the start and in
  // the last hour, and the share of the orders it placed that ended up filled.
  fillRate(t = this.now()) {
    const c = this.oms.counts, up = this.startedAt == null ? 0 : t - this.startedAt;
    const lastHour = this.oms.fills.filter((f) => f.at > t - HOUR).length;
    return { perHour: up >= 60_000 ? (c.fills * HOUR) / up : null, lastHour, ofOrders: c.placed ? (c.filledOrders || 0) / c.placed : null,
      capped: lastHour >= this.oms.fills.length && this.oms.fills.length >= 200 };
  }

  status(t = this.now()) {
    if (this.managed) return this.managedStatus(t);
    const m = this.market.snapshot(t), px = this.markPx(m);
    const c = this.oms.counts;
    return {
      slot: this.slot.id, profile: this.account ? this.account.orders.profile : this.venue.profile, strategy: this.strategy.name, label: this.strategy.label || this.strategy.name, account: this.account ? this.account.id : this.slot.account,
      upMs: this.startedAt == null ? 0 : t - this.startedAt, cycleMs: cycleMs(this.slot), moveBps: moveBps(this.slot), fillRate: this.fillRate(t), delays: { ackMs: this.oms.exchange?.ackMs ?? null, cancelMs: this.oms.exchange?.cancelMs ?? null }, spec: this.spec.describe(), last: this.last, cfg: this.cfg, budget: this.slot.budget,
      position: this.oms.position, pnl: px ? this.oms.pnl(px) : null, fees: this.oms.fees, mark: px,
      counts: { placed: c.placed, cancelled: c.cancelled, fills: c.fills, volume: c.volume, filledOrders: c.filledOrders, crossFills: c.crossFills || 0,
        takes: c.takes || 0, takesFilled: c.takesFilled || 0, takesMissed: c.takesMissed || 0, takerVolume: c.takerVolume || 0 },
      resting: this.oms.resting().sort((a, b) => b.price - a.price).map((o) => ({ side: o.side, price: o.price, remaining: o.remaining })),
      fills: this.oms.fills.slice(-5), stats: { ...this.stats, maxAbsPos: Math.max(this.stats.maxAbsPos, Math.abs(this.oms.position)) }, ordersLastHour: this.placedAt.length, state: this.state,
    };
  }
}

// PR #152: a managed slot's status: the maker's own numbers in the shape every slot's has.
StrategyRunner.prototype.managedStatus = function managedStatus(t = this.now()) {
  const ms = this.managed.status(t), c = this.oms.counts;
  return {
    slot: this.slot.id, profile: this.venue.profile, strategy: this.strategy.name, label: this.strategy.label || this.strategy.name, account: this.slot.account, managed: true,
    upMs: this.startedAt == null ? 0 : t - this.startedAt, cycleMs: CYCLE_MIN_MS, moveBps: 0, fillRate: this.fillRate(t),
    delays: { ackMs: this.oms.exchange?.ackMs ?? null, cancelMs: this.oms.exchange?.cancelMs ?? null }, spec: this.spec.describe(),
    last: ms.last ? { t: ms.last.t, trading: ms.last.quoting, reasons: ms.last.reasons, note: ms.last.quoting ? `quoting around ${ms.last.centre?.price?.toFixed(1)}` : null } : null,
    cfg: this.cfg, budget: this.slot.budget, position: ms.position, pnl: ms.pnl, fees: ms.fees, mark: ms.stats.lastPx ?? null,
    counts: { placed: c.placed, cancelled: c.cancelled, fills: c.fills, volume: c.volume, filledOrders: c.filledOrders, crossFills: c.crossFills || 0,
      takes: c.takes || 0, takesFilled: c.takesFilled || 0, takesMissed: c.takesMissed || 0, takerVolume: c.takerVolume || 0 },
    resting: ms.resting.map((o) => ({ side: o.side, price: o.price, remaining: o.remaining })), fills: ms.fills,
    stats: { ...this.stats, maxAbsPos: ms.stats.maxAbsPos, maxDrawdown: ms.maxDrawdown, trading: ms.stats.quoting, gated: ms.stats.gated, reasons: ms.stats.reasons, fastCancels: ms.stats.fastCancels },
    ordersLastHour: 0, state: null, maker: ms,
  };
};

// Wire a runner to the live Observer (recorder.js): the 100 ms tick and every Paradex trade (paper fills).
// Returns a function that unhooks it.
// Build step 3: a portfolio slot's trades go through its account (one handler for all its strategies; a Set keeps
// it once).
export function attachRunner(obs, runner) {
  const trade = runner.account ? runner.account.onTrade : (tr) => runner.oms.onTrade(tr);
  const tick = (t) => runner.tick(t);
  obs.feed.tradeListeners.add(trade);
  obs.runners.add(tick);
  // PR #152: the event hooks, only for a runner that has some (no listener otherwise: nothing changes for the others).
  const h = runner.hooks();
  const ref = h.ref ? (at) => { const r = obs.feed.reference(at); if (r) runner.onReference(at, r.price); } : null;
  const hookTrade = h.trade ? (tr) => runner.onTrade(tr) : null;
  if (ref) obs.feed.refListeners.add(ref);
  if (hookTrade) obs.feed.tradeListeners.add(hookTrade);
  return () => { obs.feed.tradeListeners.delete(trade); obs.runners.delete(tick); if (ref) obs.feed.refListeners.delete(ref); if (hookTrade) obs.feed.tradeListeners.delete(hookTrade); };
}

// The /strategies answer (fixed-width text, Telegram and the app).
export function describeStrategies(list, account = null, indLine = null) {
  if (!list.length) return 'No strategy slot runs (slots.js; turn one on in wrangler.toml, e.g. SLOT_FSQ = "on").';
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
  const lines = ['Strategy slots (PAPER ONLY, nothing sent to Paradex), since the last restart', ''];
  lines.push(`${'slot'.padEnd(6)}${'PnL$'.padStart(8)}${'fills'.padStart(7)}${'pos BTC'.padStart(10)}${'DD$'.padStart(7)}${'orders/h'.padStart(10)}`);
  for (const st of list) lines.push(`${st.slot.padEnd(6)}${n(st.pnl, 2).padStart(8)}${String(st.counts.fills).padStart(7)}${n(st.position, 4).padStart(10)}${n(st.stats.maxDrawdown, 2).padStart(7)}${String(st.ordersLastHour).padStart(10)}`);
  for (const st of list) {
    const s = st.stats, L = st.last, b = st.budget || {};
    lines.push('', `${st.slot}: ${st.label} (${st.account} paper account), up ${Math.round(st.upMs / 60_000)} min`);
    if (!L) lines.push('  No step yet.');
    else if (!L.trading) lines.push(`  Now: NOT trading (${L.reasons.join('; ')})`);
    else lines.push(`  Now: ${L.note ?? 'trading'}${L.held ? ` (held: ${L.by === 'account' ? `the account's order limit (${L.window})` : L.by === 'profile' ? `its Paradex profile's order limit (${L.window})` : 'its hourly order budget'} used up, old quotes kept)` : ''}`);
    if (!st.resting.length) lines.push('  Resting: nothing');
    for (const o of st.resting) lines.push(`  ${o.side === 'BUY' ? 'bid' : 'ask'} ${n(o.price, 1).padStart(9)}  ${o.remaining}${st.mark ? `  ${n(((o.price - st.mark) / st.mark) * 10_000, 1)} bp from fair` : ''}`);
    lines.push(`  Cycle time: asked every ${st.cycleMs < 1000 ? `${st.cycleMs} ms` : `${st.cycleMs / 1000} s`} what it wants${st.moveBps ? `, or sooner when the fair price moves ${st.moveBps} bp (${s.moveCycles || 0} early cycles)` : ''}`);
    const fr = st.fillRate;
    if (fr) lines.push(`  Fill rate: ${fr.perHour == null ? '? (under a minute up)' : `${n(fr.perHour, 1)} fills/h since the start`}, ${fr.capped ? '200+' : fr.lastHour} in the last hour; ${fr.ofOrders == null ? 'no order placed yet' : `${n(100 * fr.ofOrders, 1)}% of the orders it placed got filled`}`);
    lines.push(`  Settings: ${Object.entries(st.cfg).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    lines.push(`  Budget: max ${b.maxLots} lots of ${b.lot} BTC, ${b.ordersPerHour} new orders/h, stops after -$${b.dailyLossUsd} in a UTC day (${st.profile} profile)`);
    // PR #144: the paper delays of its Paradex profile (Retail: the ~315 ms speed bump on placing)
    if (st.delays?.ackMs != null) lines.push(`  Paper delays (${st.profile} profile, measured): an order rests ${st.delays.ackMs} ms after it is sent, a cancel lands after ${st.delays.cancelMs} ms`);
    lines.push(`  Trading ${pct(s.trading, s.steps)} of steps; orders placed ${st.counts.placed}, cancelled ${st.counts.cancelled}, fills ${st.counts.fills} (${st.counts.crossFills} by book cross), $${n(st.counts.volume, 0)} traded`);
    if (st.counts.takes) lines.push(`  Taker orders: ${st.counts.takes} sent, ${st.counts.takesFilled} filled, ${st.counts.takesMissed} found no price within their limit; $${n(st.counts.takerVolume, 0)} taken`);
    lines.push(`  Budget said no: ${s.trimmed} orders past max position, ${s.rateHeld} steps held by the hourly order budget, ${s.selfCross} self-crossing wishes, ${s.postOnly || 0} orders through Paradex's book, ${s.tooSmall || 0} under Paradex's minimum order value, ${s.lossStops} daily-loss stops`);
    if (st.account !== 'solo') lines.push(`  Account said no: ${s.accountTrimmed || 0} orders past the account's position limit, ${s.selfTrade || 0} orders that would have traded with another of our strategies`);
    if (s.errors) lines.push(`  Strategy errors caught: ${s.errors} (it wanted nothing on those steps)`);
    const top = Object.entries(s.reasons).sort((a, b2) => b2[1] - a[1]).slice(0, 2).map(([r, k]) => `${r} ${pct(k, s.steps)}`).join('; ');
    if (top) lines.push(`  Blocked by: ${top}`);
    lines.push(`  Position ${n(st.position, 4)} BTC (max ${n(s.maxAbsPos, 4)}), PnL ${n(st.pnl, 2)} USD after ${n(st.fees, 3)} fees, worst drawdown ${n(s.maxDrawdown, 2)} USD`);
  }
  if (list[0]?.spec) lines.push('', `Market rules used for every paper order (PR #147): ${list[0].spec}`);
  if (indLine) lines.push('', `${indLine} (PR #148)`);
  if (account) lines.push('', describePortfolio(account));
  lines.push('', 'Records: each slot keeps its own exchange-style records (orders, fills, position) like the paper books; the portfolio account keeps one more set with all its strategies together (h1r:pf:).');
  lines.push('Paper fills assume any trade through our price would have hit us: a rough guide, not a forecast.');
  return lines.join('\n');
}
