// maker.js: step 2, quoting on the contract's defaults. The one file to read to see how the bot would quote.
//
// SHADOW ONLY in this PR: it is handed a paper order book (paper-oms.js) and nothing else. It cannot
// place, change or cancel a real order; there is no code path from here to Paradex.
//
// Every 100 ms (tick):
//   1. Ask the quote gate (health.js, PR #59). Closed, or the CRO veto says pause -> pull everything.
//   2. Centre = the Binance reference plus Paradex's smoothed premium (QUOTE_FAIR, see quoter.js).
//   3. Parameters = the signal's ω, κ, q* if one is valid, else the defaults (0, 5, 0); CRO veto applied.
//   4. Width = max(floor, volatility, Paradex spread); lean = ω + pull toward q* (inventory skew).
//   5. Ladder = scaled-beta lots over QUOTE_LEVELS prices per side, never more than MAX_POSITION allows.
//   6. Keep resting orders that are still close to their target (queue place), cancel the rest, place new.
// On every Binance price (fast cancel): if it moved QUOTE_FAST_CANCEL_BPS within QUOTE_FAST_WINDOW_MS,
//   pull the side in the way at once (bids on a drop, asks on a rise) and keep it out for QUOTE_COOLDOWN_MS.
//   Exits (hanging orders) stay unless QUOTE_HANG_FAST_CANCEL = "on": being lifted on one only closes a position.
// PR #94, "Pro + RPI" (cfg.rpiShare > 0): step 5 also builds an RPI ladder in the Retail book (same centre, same
//   rules, width from the Retail spread, never crossing the Retail best price) with QUOTE_RPI_SHARE of each side's
//   volume; the Pro ladder keeps the rest. One position and one MAX_POSITION for both; exits and the martingale are Pro.
// On every fill (hanging orders): a reduce-only exit is left resting where the opposite quote of the pair
//   was (2 x the half-width past the fill price, + QUOTE_HANG_EDGE_BPS); the ladder does not move it. It goes after QUOTE_HANG_MAX_S, or once it is QUOTE_HANG_MAX_BPS
//   from the centre, or with everything else when the gate closes.
import { contractParams, applyVeto, Premium, centre, Volatility, widths, quoteBook, diffOrders, FillRate, fillTargetMult, CONTRACT, restFor, PriceRange, quoteConfig } from './quoter.js';
import { profileLots } from './profile.js';
import { quoteRow, fillRow, orderRow, markRow, ACT_COLS, LIVE_HORIZONS_S } from './dashboard.js';
import { MarkoutBook } from './markout.js';
import { InternalOmega } from './internal-omega.js';
import { marketSnapshot } from './market-view.js';
import { onTick } from './market-spec.js';
import { NO_CRO } from './cro.js';

// PR #152: the Maker's settings from wrangler.toml-style settings, in shadow (paper) mode: the one rule /replay's rows and
// the maker slots (strategies/maker-slot.js) both use. QUOTE_FAST_CANCEL_BPS = "off" turns the fast cancel off.
export function makerConfig(env = {}) {
  const cfg = quoteConfig({ ...env, QUOTING: 'shadow' });
  if (env.QUOTE_FAST_CANCEL_BPS === 'off') cfg.fastBps = Infinity;
  return cfg;
}

export class Maker {
  // market: { gate(t), snapshot(t) } (marketFromFeed below, or a replay's). oms: a paper order book.
  // signal(): the last accepted contract message or null. veto(): the CRO's limits or null.
  constructor(cfg, { market, oms, now = () => Date.now(), signal = () => null, veto = NO_CRO, log = null }) {
    Object.assign(this, { cfg, market, oms, now, signal, veto, log });
    this.premium = new Premium(cfg.premiumTauMs);
    this.vol = new Volatility();
    this.refs = [];                       // recent reference prices [t, px] for the fast cancel
    this.block = { BUY: 0, SELL: 0 };     // side kept out until this time
    this.startedAt = now();
    this.fillRate = new FillRate(cfg.fillWindowMs, this.startedAt);   // PR #73: our ladder fills per hour
    this.fillMult = 1;                    // smoothed width multiplier from the fill rate
    this.range = cfg.rangeMode ? new PriceRange({ hours: cfg.rangeHours }) : null;   // PR #97
    // PR #105: internal ω from the Binance perp (flow and/or EMA cross), used only while no signal is in force
    this.iomega = cfg.iomega && cfg.iomega !== 'off' ? new InternalOmega({ mode: cfg.iomega, flowTauMs: cfg.iomegaFlowMs, fastTauMs: cfg.iomegaFastMs, slowTauMs: cfg.iomegaSlowMs, scale: cfg.iomegaScale }) : null;
    this.fillAt = null;
    this.entry = { qty: 0, px: 0, since: null, marti: 0 };   // PR #74: the open position's average entry, for the martingale
    this.last = null;                     // the last tick's decision, for /quotes
    this.stats = { ticks: 0, quoting: 0, gated: 0, reasons: {}, fastCancels: 0, hangs: 0, hangsFilled: 0, hangsDropped: 0,
      onDefaults: 0, halfSum: 0, halfN: 0, multSum: 0, why: {}, maxAbsPos: 0, pnlStart: null,
      pnlPeak: 0, maxDrawdown: 0, martiPlaced: 0, martiFilled: 0, martiNoRoom: 0,
      // PR #75: position cycles (flat -> position -> flat) and the average lots per level on each side
      cycles: { n: 0, byExit: 0, sumMs: 0, maxMs: 0, exitSumMs: 0, recent: [] }, levelLots: { BUY: [], SELL: [] }, levelTicks: 0 };
    oms.onFill = (f) => this.onFill(f);
    // PR #94: each ladder's share of the side volume (Pro only: all of it to Pro)
    this.cfgPro = cfg.rpiShare > 0 ? { ...cfg, sideMax: cfg.sideMax * (1 - cfg.rpiShare) } : cfg;
    this.cfgRpi = cfg.rpiShare > 0 ? { ...cfg, sideMax: cfg.sideMax * cfg.rpiShare } : null;
  }

  // ---- 1. The 100 ms loop -------------------------------------------------------------------------
  tick(t = this.now()) {
    this.stats.ticks++;
    this.oms.sweep?.(t);
    const m = this.market.snapshot(t);
    this.oms.onTakes?.(t, m.apiBid, m.apiAsk);   // a CRO flatten's closing order that has reached Paradex (none otherwise)
    // PR #92 / #165: a resting paper order that Paradex's best opposite price has gone strictly through fills (book
    // cross), up to the size at that price.
    if (this.cfg.bookCross && this.oms.onBook) this.oms.onBook(t, m.apiBid, m.apiAsk, m.apiBidSz, m.apiAskSz);
    // Paradex's own level against Binance: the Retail mid when fresh (tight book), else the API VAMP.
    const level = m.retailMid > 0 ? m.retailMid : m.apiVamp;
    if (m.reference?.price > 0 && level > 0) this.premium.update(t, level, m.reference.price);

    const g = this.market.gate(t);
    // The CRO (cro.js): its veto reads this book's equity (paper PnL at the fair price) now; it only reduces risk.
    const vpx = m.apiVamp > 0 ? m.apiVamp : m.reference?.price > 0 ? m.reference.price : null;
    const v = this.veto({ t, pnl: vpx ? this.oms.pnl(vpx) : null });
    let params = applyVeto(contractParams(this.signal(), t), v);
    if (v?.flatten) return this.croFlatten(t, m, vpx, v);
    const c = g.ok ? centre(this.cfg, m, this.premium) : null;
    if (!g.ok || params.paused || !c) {
      const reasons = !g.ok ? g.reasons : params.paused ? [`CRO pause${v?.why ? ` (${v.why})` : ''}`] : ['no centre price yet'];
      for (const r of reasons) this.stats.reasons[r] = (this.stats.reasons[r] || 0) + 1;
      this.stats.gated++;
      this.pullAll(t, reasons.join('; '));
      this.last = { t, quoting: false, reasons };
      return this.last;
    }
    this.stats.quoting++;
    if (params.src === 'defaults') this.stats.onDefaults++;
    // PR #105: on the defaults, the internal ω takes the contract ω's place (a signal's ω always wins). Inventory skew on top, as usual.
    if (this.iomega && params.src === 'defaults') { const w = this.iomega.value(t); params = { ...params, omega: w, omegaSrc: 'internal' }; this.iomega.sample(t, w); }
    this.vol.update(t, c.price);

    // ---- 2. Widths and the ladder ----
    // PR #73: on the defaults, the width follows our fill rate (fewer fills than the target -> tighter, more
    // -> wider), moving smoothly; with a signal it stays at 1. Inventory pushes out the side that adds risk.
    if (this.fillAt == null) this.fillRate.startedAt = t;   // the clock starts at the first tick (replays too)
    const goal = params.src === 'defaults' && this.fillRate.warm(t) ? fillTargetMult(this.cfg, this.fillRate.perHour(t)) : 1;
    const dt = this.fillAt == null ? 0 : t - this.fillAt;
    this.fillMult += (goal - this.fillMult) * (1 - Math.exp(-dt / this.cfg.fillTauMs));
    this.fillAt = t;
    const onWidth = this.cfg.adapt !== 'kappa', onKappa = this.cfg.adapt !== 'width';
    // PR #85: flat for QUOTE_FLAT_AFTER_S -> tighten step by step (defaults only; a fill or a position resets it)
    if (Math.abs(this.oms.position) < this.cfg.lot / 2) { if (this.flatSince == null) this.flatSince = t; } else this.flatSince = null;
    const flatMs = this.flatSince == null ? 0 : t - this.flatSince;
    const flat = this.cfg.flatAfterMs > 0 && params.src === 'defaults' ? Math.max(0, Math.min(1, (flatMs - this.cfg.flatAfterMs) / this.cfg.flatRampMs)) : 0;
    if (flat > 0) this.stats.flatTicks = (this.stats.flatTicks || 0) + 1;
    const w = widths(this.cfg, { sigma1sBps: this.vol.sigma1s(), apiSpreadBps: m.apiSpreadBps, widen: params.widen, fillMult: onWidth ? this.fillMult : 1, position: this.oms.position, flat });
    // PR #97: depth = the p80 price range over one rest period (the rest that applies now), κ capped (flatter beta)
    let rangeBps = null;
    if (this.range && params.src === 'defaults') {
      rangeBps = this.range.p(restFor(this.cfg, { fillMult: this.fillMult, src: params.src }) / 1000, this.cfg.rangePct);
      if (rangeBps > 0) { w.depthBps = rangeBps; this.stats.rangeSum = (this.stats.rangeSum || 0) + rangeBps; this.stats.rangeN = (this.stats.rangeN || 0) + 1; }
    }
    const kappaMult = (onKappa ? 1 / (this.fillMult * this.fillMult) : 1) * (flat > 0 ? 1 + 3 * flat : 1);   // flat: κ up to x4 more, within the raised cap   // fills at 1/4 of the target: κ x 4
    this.stats.halfSum += w.halfBps; this.stats.multSum += this.fillMult; this.stats.halfN++; this.stats.why[w.why] = (this.stats.why[w.why] || 0) + 1;
    this.tidyHangs(t, c.price);
    this.martingale(t, c.price, w);
    const hanging = this.oms.resting().filter((o) => o.role === 'hang' || o.role === 'avg');
    const block = { BUY: t < this.block.BUY, SELL: t < this.block.SELL };
    const noLossEntry = this.cfg.noLossClose && Math.abs(this.oms.position) > 1e-12 ? this.entry.px * (1 - Math.sign(this.oms.position) * this.lastResort(t) / 10_000) : null;   // PR #93: walks with the last resort
    const inflightNow = this.oms.inflight?.(t) || [];
    const book = quoteBook(this.cfgPro, { centre: c.price, halfBps: w.halfBps, halfBySide: w.side, kappaMult, flat, depthBps: w.depthBps,
      kappaMax: this.range && params.src === 'defaults' ? this.cfg.rangeKappa : null,
      noLossEntry, bestBid: m.apiBid, bestAsk: m.apiAsk,
      position: this.oms.position, hanging, inflight: inflightNow, params, block });
    // PR #94: the RPI ladder (Pro + RPI book only), against the Retail book. No fresh Retail book -> none.
    let rbook = null, rw = null;
    if (this.cfgRpi && m.retailBid > 0 && m.retailAsk > m.retailBid) {
      const rs = ((m.retailAsk - m.retailBid) / ((m.retailAsk + m.retailBid) / 2)) * 10_000;
      rw = widths(this.cfg, { sigma1sBps: this.vol.sigma1s(), apiSpreadBps: rs, widen: params.widen, fillMult: onWidth ? this.fillMult : 1, position: this.oms.position, flat });
      // PR #98: from the Retail touch: the nearest level at the Retail best price on each side (in bp from the centre),
      // scaled by the inventory push/pull of the width (the side that adds sits further, the side that reduces closer)
      let rHalf = rw.halfBps, rSide = rw.side;
      if (this.cfg.rpiFromTouch) {
        const tb = Math.max(0, ((c.price - m.retailBid) / c.price) * 10_000), ta = Math.max(0, ((m.retailAsk - c.price) / c.price) * 10_000);
        const k = (s) => (rw.side?.[s] && rw.halfBps > 0 ? rw.side[s] / rw.halfBps : 1);
        rSide = { BUY: tb * k('BUY'), SELL: ta * k('SELL') }; rHalf = (rSide.BUY + rSide.SELL) / 2;
      }
      rbook = quoteBook(this.cfgRpi, { centre: c.price, halfBps: rHalf, halfBySide: rSide, kappaMult, flat, depthBps: rw.depthBps,
        noLossEntry, bestBid: m.retailBid, bestAsk: m.retailAsk, position: this.oms.position, hanging, inflight: inflightNow, params, block });
      for (const o of rbook.orders) o.role = 'rpi';
    }

    // ---- 3. Keep / cancel / place ----
    const ladder = this.oms.resting().filter((o) => o.role === 'ladder');
    const restMs = restFor(this.cfg, { fillMult: this.fillMult, src: params.src });   // PR #88: adaptive rest
    if (this.last) this.last.restMs = restMs;
    const d = diffOrders(ladder, book.orders, { tolBps: this.cfg.requoteTolBps, centre: c.price, t,
      minRestMs: restMs, maxBps: this.cfg.requoteMaxBps, floorBps: Math.max(this.cfg.absMinHalfBps, w.parts.vol) });
    for (const o of d.cancel) this.oms.cancel(o.id, t);
    const places = [...d.place];
    if (this.cfgRpi) {
      const dr = diffOrders(this.oms.resting().filter((o) => o.role === 'rpi'), rbook ? rbook.orders : [], { tolBps: this.cfg.requoteTolBps, centre: c.price, t,
        minRestMs: restMs, maxBps: this.cfg.requoteMaxBps, floorBps: Math.max(this.cfg.absMinHalfBps, rw ? rw.parts.vol : w.parts.vol) });
      for (const o of dr.cancel) this.oms.cancel(o.id, t);
      places.push(...dr.place);
    }
    // Hard limit, checked on what can still fill: everything resting plus every order whose cancel has not
    // landed yet (including the ones just cancelled). A new order that does not fit waits for the next tick.
    const cap = { BUY: Math.min(this.cfg.sideMax * (params.sizeMult ?? 1), this.cfg.maxPosition - this.oms.position),
      SELL: Math.min(this.cfg.sideMax * (params.sizeMult ?? 1), this.cfg.maxPosition + this.oms.position) };
    const live = { BUY: 0, SELL: 0 };
    for (const o of [...this.oms.resting(), ...(this.oms.inflight?.(t) || [])]) live[o.side] += o.remaining;
    for (const o of places.sort((a, b) => a.level - b.level)) {
      if (live[o.side] + o.size > cap[o.side] + 1e-12) { this.stats.deferred = (this.stats.deferred || 0) + 1; continue; }
      live[o.side] += o.size;
      this.oms.place({ ...o, role: o.role === 'rpi' ? 'rpi' : 'ladder' }, t);
    }

    const pos = Math.abs(this.oms.position);
    if (pos > this.stats.maxAbsPos) this.stats.maxAbsPos = pos;
    // PR #93: how long the book stays in a position, and at MAX_POSITION (it can then only reduce)
    if (pos >= this.cfg.lot / 2) this.stats.inPosTicks = (this.stats.inPosTicks || 0) + 1;
    if (pos >= this.cfg.maxPosition - this.cfg.lot / 2) this.stats.atMaxTicks = (this.stats.atMaxTicks || 0) + 1;
    if (pos >= this.cfg.lot / 2 && this.stats.firstPosAt == null) this.stats.firstPosAt = t;
    this.stats.startAt ??= t;
    this.stats.lastPx = c.price;
    if (this.stats.pnlStart == null) this.stats.pnlStart = this.oms.pnl(c.price);
    const pnl = this.oms.pnl(c.price) - this.stats.pnlStart;     // PR #74: worst drop from the best paper PnL so far
    if (pnl > this.stats.pnlPeak) this.stats.pnlPeak = pnl;
    if (this.stats.pnlPeak - pnl > this.stats.maxDrawdown) this.stats.maxDrawdown = this.stats.pnlPeak - pnl;
    this.stats.kSum = (this.stats.kSum || 0) + (book.kappas.BUY + book.kappas.SELL) / 2;
    this.stats.levelTicks++;
    for (const o of book.orders) { const a = this.stats.levelLots[o.side]; a[o.level] = (a[o.level] || 0) + o.size / this.cfg.lot; }
    this.last = { t, quoting: true, centre: c, width: w, lean: book.lean, modes: book.modes, kappas: book.kappas, params, block, flat, flatMs,
      kept: d.keep.length, cancelled: d.cancel.length, placed: d.place.length,
      rpi: this.cfgRpi ? (rbook ? { width: rw, kappas: rbook.kappas, bid: m.retailBid, ask: m.retailAsk } : { off: 'no fresh Retail book' }) : null };
    return this.last;
  }

  // ---- 2. Fast cancel, on every Binance price ------------------------------------------------------
  onReference(t, px) {
    if (!(px > 0)) return null;
    this.range?.update(t, px);   // PR #97
    this.iomega?.onRef(t, px);   // PR #105
    const win = this.cfg.fastMs;
    this.refs.push([t, px]);
    while (this.refs.length && this.refs[0][0] < t - win) this.refs.shift();
    let hi = -Infinity, lo = Infinity;
    for (const [, p] of this.refs) { if (p > hi) hi = p; if (p < lo) lo = p; }
    const drop = ((hi - px) / hi) * 10_000, rise = ((px - lo) / lo) * 10_000;
    const side = drop >= this.cfg.fastBps ? 'BUY' : rise >= this.cfg.fastBps ? 'SELL' : null;
    if (!side) return null;
    const { fresh, n } = this.pullSide(t, side, 'fast');
    if (fresh) this.stats.fastCancels++;
    this.refs = [[t, px]];                // the move is spent: measure the next one from here
    return { side, moveBps: side === 'BUY' ? -drop : rise, cancelled: n };
  }

  // PR #67: the Binance order-flow alarm (flow.js FlowAlarm), used by /flow's replay only. side = the side to
  // pull: 'SELL' when buyers rush in on Binance, 'BUY' when sellers do. Same pull and cooldown as a fast cancel.
  onFlowAlarm(t, side) {
    const { fresh, n } = this.pullSide(t, side, 'flow');
    if (fresh) this.stats.flowCancels = (this.stats.flowCancels || 0) + 1;
    return { side, cancelled: n };
  }

  // PR #105: one Binance perp flow row (market buy and sell volume since the previous row), for the internal ω.
  onFlow(t, buy, sell) { this.iomega?.onFlow(t, buy, sell); }

  // Cancel our resting orders on one side and keep that side out for QUOTE_COOLDOWN_MS.
  pullSide(t, side, why) {
    const fresh = t >= this.block[side];
    this.block[side] = t + this.cfg.cooldownMs;
    let n = 0;
    for (const o of this.oms.resting()) if (o.side === side && (o.role === 'ladder' || o.role === 'rpi' || o.role === 'avg' || this.cfg.hangFastCancel)) { this.oms.cancel(o.id, t, why); n++; }
    return { fresh, n };
  }

  // ---- 3. Hanging orders, on every fill ------------------------------------------------------------
  onFill(f) {
    this.trackEntry(f);
    if (f.role === 'take') return;   // a CRO flatten's closing order (croFlatten): no exit, no fill-rate count
    if (f.role === 'avg') { this.stats.martiFilled++; this.entry.marti++; if (this.cfg.exitMode === 'per-fill') this.exitAtAverage(f.at); return; }
    if (f.role === 'hang') { this.stats.hangsFilled++; return; }
    this.fillRate.add(f.at);              // PR #73: ladder fills set the width (tighter when few, wider when many)
    if (this.cfg.exitMode !== 'per-fill') return;   // PR #76: the single average exit is kept in tidyHangs; PR #95: 'none' has no exit
    const side = f.side === 'BUY' ? 'SELL' : 'BUY';
    // The other half of the pair: the exit sits where the opposite quote was when we got filled (twice the
    // half-width past the fill price), plus QUOTE_HANG_EDGE_BPS.
    const half = this.last?.width?.halfBps ?? this.cfg.minHalfBps;
    const e = (2 * half + this.cfg.hangEdgeBps) / 10_000, tick = this.cfg.tick;
    const raw = side === 'SELL' ? f.price * (1 + e) : f.price * (1 - e);
    const price = onTick(raw, tick, side);   // PR #147: the one rounding rule
    this.oms.place({ side, price, size: f.size, role: 'hang', meta: { entry: f.price, at: f.at, startBps: 2 * half + this.cfg.hangEdgeBps } }, f.at);
    this.stats.hangs++;
  }

  // PR #74: the open position's average entry (fills that add to it average in; fills that reduce it leave the
  // price; crossing zero starts a new one).
  trackEntry(f) {
    const e = this.entry, sgn = f.side === 'BUY' ? 1 : -1, before = e.qty, after = Math.round((before + sgn * f.size) * 1e8) / 1e8;
    if (Math.abs(after) < 1e-12) { this.closeCycle(f); this.entry = { qty: 0, px: 0, since: null, marti: 0 }; return; }
    if (before !== 0 && Math.sign(after) !== Math.sign(before)) this.closeCycle(f);
    if (before === 0 || Math.sign(after) !== Math.sign(before)) { this.entry = { qty: after, px: f.price, since: f.at, changed: f.at, marti: 0 }; return; }
    if (Math.abs(after) > Math.abs(before)) e.px = (e.px * Math.abs(before) + f.price * f.size) / Math.abs(after);
    e.qty = after; e.changed = f.at;
  }

  // PR #75: a position went back to flat (or through it): how long it was open and whether an exit closed it.
  closeCycle(f) {
    const c = this.stats.cycles, e = this.entry;
    if (e.since == null) return;
    const ms = Math.max(0, f.at - e.since);
    c.n++; c.sumMs += ms; if (ms > c.maxMs) c.maxMs = ms;
    if (f.role === 'hang') { c.byExit++; c.exitSumMs += ms; }
    if (e.lastResort) this.stats.lastResortCloses = (this.stats.lastResortCloses || 0) + 1;   // PR #93
    c.recent.push(ms); if (c.recent.length > 500) c.recent.shift();
  }

  // PR #74: the martingale. One averaging order at a time on the side that adds, only when the position has
  // waited long enough and the price is far enough against it, and only within MAX_POSITION (ladder orders on
  // that side are cancelled to make room; the order waits for their cancel to land).
  martingale(t, px, w) {
    const cfg = this.cfg, e = this.entry, pos = this.oms.position;
    const avg = this.oms.resting().filter((o) => o.role === 'avg');
    const side = pos > 0 ? 'BUY' : 'SELL';
    for (const o of avg) if (Math.abs(pos) < 1e-12 || o.side !== side || (Math.abs(o.price - px) / px) * 10_000 > cfg.hangMaxBps) this.oms.cancel(o.id, t);
    if (!cfg.martiLevels || Math.abs(pos) < 1e-12 || e.since == null || e.marti >= cfg.martiLevels) return;
    if (avg.some((o) => o.side === side) || t - e.since < cfg.martiAfterMs) return;
    // PR #79: one try per QUOTE_MARTI_AFTER_S (an averaging order pulled by a fast cancel or the price is not
    // re-sent at once: 1,111 placed for 4 filled), and never while a fast cancel keeps that side out.
    if ((e.martiTry != null && t - e.martiTry < cfg.martiAfterMs) || t < (this.block?.[side] ?? 0)) return;
    // The open position's drawdown, in bp of its average entry: the martingale only helps a position in trouble.
    const against = pos > 0 ? ((e.px - px) / e.px) * 10_000 : ((px - e.px) / e.px) * 10_000;
    const longEnough = cfg.martiTimeMs > 0 && t - e.since >= cfg.martiTimeMs * (e.marti + 1) && against > 0;
    if (against < cfg.martiStepBps * (e.marti + 1) && !longEnough) return;
    const byTime = against < cfg.martiStepBps * (e.marti + 1);
    const cap = side === 'BUY' ? cfg.maxPosition - pos : cfg.maxPosition + pos;
    if (cap + 1e-12 < cfg.lot) { e.martiFirst ??= t; if (!e.noRoom) { e.noRoom = true; this.stats.martiNoRoom++; } return; }   // counted once per position
    // PR #75: sized to the position (QUOTE_MARTI_MULT x |position|), whole lots, at least 1, within MAX_POSITION
    const lots = Math.max(1, Math.min(Math.floor(cap / cfg.lot + 1e-9), Math.round((Math.abs(pos) * cfg.martiMult) / cfg.lot)));
    const size = Number((lots * cfg.lot).toFixed(8));
    let live = 0;
    for (const o of [...this.oms.resting(), ...(this.oms.inflight?.(t) || [])]) if (o.side === side) live += o.remaining;
    if (live + size > cap + 1e-12) {
      for (const o of this.oms.resting()) if (o.side === side && (o.role === 'ladder' || o.role === 'rpi')) this.oms.cancel(o.id, t);
      return;                             // placed on a later tick, once those cancels have landed
    }
    // PR #79: at the nearest quote's distance, but never further than the drawdown step (a wide, volatile moment
    // used to put it past QUOTE_HANG_MAX_BPS, where it was cancelled at the next tick)
    const half = Math.min(w.side?.[side] ?? w.halfBps, cfg.martiStepBps) / 10_000, tick = cfg.tick;
    const raw = side === 'BUY' ? px * (1 - half) : px * (1 + half);
    const price = onTick(raw, tick, side);   // PR #147: the one rounding rule
    this.oms.place({ side, price, size, role: 'avg', meta: { entry: e.px, at: t } }, t);
    this.stats.martiPlaced++;
    if (byTime) this.stats.martiByTime = (this.stats.martiByTime || 0) + 1;
    e.martiTry = t;
    e.martiFirst ??= t;   // PR #93: the last resort counts from here
  }

  // PR #74: after an averaging fill, every exit is replaced by one for the whole position at the new average
  // entry + QUOTE_MARTI_EDGE_BPS (closer than the old exits, so the position can close sooner).
  exitAtAverage(t) {
    const e = this.entry, pos = this.oms.position;
    if (Math.abs(pos) < 1e-12) return;
    for (const o of this.oms.resting()) if (o.role === 'hang') this.oms.cancel(o.id, t);
    const side = pos > 0 ? 'SELL' : 'BUY', edge = this.cfg.martiEdgeBps / 10_000, tick = this.cfg.tick;
    const raw = side === 'SELL' ? e.px * (1 + edge) : e.px * (1 - edge);
    const price = onTick(raw, tick, side);   // PR #147: the one rounding rule
    // Exits whose cancel has not landed can still fill: the new exit leaves room for them (no flip past flat).
    const pending = (this.oms.inflight?.(t) || []).filter((o) => o.side === side && o.role === 'hang').reduce((a, o) => a + o.remaining, 0);
    const size = Math.round((Math.abs(pos) - pending) * 1e8) / 1e8;
    if (size < 1e-12) return;
    this.oms.place({ side, price, size, role: 'hang', meta: { entry: e.px, at: t, marti: true, startBps: this.cfg.martiEdgeBps } }, t);
    this.stats.hangs++;
  }

  // Exits that are too old or too far go; exits larger than the position (a ladder order closed some of it)
  // shrink, so a hanging order never adds to the position.
  tidyHangs(t, px) {
    if (this.cfg.exitMode === 'average') return this.averageExit(t, px);
    if (this.cfg.exitMode === 'none') { for (const o of this.oms.resting()) if (o.role === 'hang') this.oms.cancel(o.id, t); return; }   // PR #95
    const cfg = this.cfg, tick = cfg.tick;
    const cap = { SELL: Math.max(0, this.oms.position), BUY: Math.max(0, -this.oms.position) };
    // PR #76: replacements wait until no cancelled exit on that side can still fill (no flip past flat).
    const inflight = { BUY: 0, SELL: 0 };
    for (const o of this.oms.inflight?.(t) || []) if (o.role === 'hang') inflight[o.side] += o.remaining;
    for (const o of this.oms.resting().filter((x) => x.role === 'hang')) cap[o.side] -= o.remaining;
    const queue = this.hangQueue || [];
    this.hangQueue = [];
    for (const h of queue) {
      if (inflight[h.side] > 1e-12) { this.hangQueue.push(h); continue; }
      const size = Math.round(Math.min(h.size, cap[h.side]) * 1e8) / 1e8;
      if (size < 1e-12) continue;
      this.oms.place({ side: h.side, price: this.exitPrice(h.meta, h.side, t, px), size, role: 'hang', meta: h.meta }, t);
      cap[h.side] -= size;
    }
    const cap2 = { SELL: Math.max(0, this.oms.position), BUY: Math.max(0, -this.oms.position) };
    for (const o of this.oms.resting().filter((x) => x.role === 'hang').sort((a, b) => b.meta.at - a.meta.at)) {
      const far = (Math.abs(o.price - px) / px) * 10_000 > cfg.hangMaxBps, old = t - o.meta.at > cfg.hangMaxMs;
      if (far || old || cap2[o.side] <= 1e-12) { this.oms.cancel(o.id, t); this.stats.hangsDropped++; continue; }
      const want = Math.round(Math.min(o.remaining, cap2[o.side]) * 1e8) / 1e8;
      cap2[o.side] -= want;
      // PR #76: an exit larger than the position shrinks (it used to be dropped), and an ageing exit moves closer.
      const target = cfg.hangDecayMs > 0 ? this.exitPrice(o.meta, o.side, t, px) : o.price;
      if (want < o.remaining - 1e-12 || Math.abs(target - o.price) >= tick * 0.5 && (Math.abs(target - o.price) / px) * 10_000 >= 1) {
        this.oms.cancel(o.id, t);
        this.hangQueue.push({ side: o.side, size: want, meta: o.meta });
        this.stats.hangsMoved = (this.stats.hangsMoved || 0) + 1;
      }
    }
  }

  // PR #76 (Thierry's model): one exit for the whole position, at the average entry + QUOTE_EXIT_BPS, redone when
  // the position changes; it moves toward breakeven (then QUOTE_HANG_LOSS_BPS past it) as time passes since that
  // change. Always passive. A new exit waits until the old one's cancel has landed (never more than the position).
  averageExit(t, px) {
    const cfg = this.cfg, e = this.entry, pos = this.oms.position, tick = cfg.tick;
    const hangs = this.oms.resting().filter((o) => o.role === 'hang');
    if (Math.abs(pos) < 1e-12 || e.since == null) { for (const o of hangs) this.oms.cancel(o.id, t); return; }
    const side = pos > 0 ? 'SELL' : 'BUY', size = Math.round(Math.abs(pos) * 1e8) / 1e8;
    const meta = { entry: e.px, at: e.changed ?? e.since, startBps: cfg.exitBps, avgExit: true };
    const price = this.exitPrice(meta, side, t, px);
    const ok = hangs.length === 1 && hangs[0].side === side && Math.abs(hangs[0].remaining - size) < 1e-12
      && hangs[0].meta?.at === meta.at && Math.abs((hangs[0].meta?.entry ?? 0) - meta.entry) < 1e-9
      && (Math.abs(price - hangs[0].price) < tick * 0.5 || (Math.abs(price - hangs[0].price) / px) * 10_000 < Math.max(1, cfg.requoteMaxBps))
      // placed at least the floor away from the centre; kept while the centre has not gone past it (a centre moving
      // toward our exit is the chance to be filled, not a reason to move it away)
      && (side === 'SELL' ? hangs[0].price >= px : hangs[0].price <= px);
    if (ok) return;
    for (const o of hangs) { this.oms.cancel(o.id, t); this.stats.hangsMoved = (this.stats.hangsMoved || 0) + 1; }
    if ((this.oms.inflight?.(t) || []).some((o) => o.role === 'hang')) return;   // next tick
    this.oms.place({ side, price, size, role: 'hang', meta }, t);
    this.stats.hangs++;
  }

  // PR #76: where an exit should rest now. Starts meta.startBps past the entry (the paired quote), then moves
  // linearly to QUOTE_HANG_LOSS_BPS on the losing side of the entry over QUOTE_HANG_DECAY_S. Always passive.
  // PR #93: the loss accepted now, in bp of the average entry (0 = not yet: the martingale comes first). It grows
  // by QUOTE_LAST_RESORT_BPS_PER_MIN, in whole 0.5 bp steps, with no cap.
  lastResort(t) {
    const cfg = this.cfg, e = this.entry;
    if (!(cfg.lastResortMs > 0) || e.since == null || Math.abs(this.oms.position) < 1e-12) return 0;
    const from = cfg.martiLevels ? e.martiFirst : e.since;
    if (from == null) return 0;
    const bps = Math.floor((Math.max(0, t - from - cfg.lastResortMs) / 60_000) * cfg.lastResortBpsPerMin * 2) / 2;
    if (bps > 0 && !e.lastResort) { e.lastResort = true; this.stats.lastResorts = (this.stats.lastResorts || 0) + 1; }
    if (bps > (this.stats.lastResortMaxBps || 0)) this.stats.lastResortMaxBps = bps;
    return bps;
  }

  exitPrice(meta, side, t, px) {
    const cfg = this.cfg, tick = cfg.tick;
    const s0 = meta.startBps ?? 0, k = cfg.hangDecayMs > 0 ? Math.min(1, Math.max(0, t - meta.at) / cfg.hangDecayMs) : 0;
    const loss = cfg.noLossClose ? 0 : cfg.hangLossBps;   // PR #79: breakeven at worst
    const off = (s0 - (s0 + loss) * k) / 10_000;
    let p = side === 'SELL' ? meta.entry * (1 + off) : meta.entry * (1 - off);
    const floor = cfg.absMinHalfBps / 10_000;
    // PR #93: last resort, from breakeven toward the nearest passive price (a loss, only after the martingale)
    const lr = meta.avgExit || meta.entry === this.entry.px ? this.lastResort(t) : 0;
    if (lr > 0) p = side === 'SELL' ? Math.min(p, meta.entry * (1 - lr / 10_000)) : Math.max(p, meta.entry * (1 + lr / 10_000));
    p = side === 'SELL' ? Math.max(p, px * (1 + floor)) : Math.min(p, px * (1 - floor));
    return onTick(p, tick, side);   // PR #147: the one rounding rule
  }

  // CRO flatten (90% of a loss limit used): every order pulled (exits too), and one taker order (limit 10 bp beyond
  // Paradex's best price) closes the position; never a second one while one is on its way.
  croFlatten(t, m, px, v) {
    const why = `CRO flatten${v.why ? ` (${v.why})` : ''}`;
    this.stats.reasons[why] = (this.stats.reasons[why] || 0) + 1;
    this.stats.gated++;
    this.pullAll(t, why);
    const pos = this.oms.position, pending = this.oms.pendingTakes?.() ?? 0;
    if (Math.abs(pos) > 1e-12 && Math.abs(pending) < 1e-12 && this.oms.take) {
      const side = pos > 0 ? 'SELL' : 'BUY';
      const ref = side === 'BUY' ? (m.apiAsk > 0 ? m.apiAsk : px) : (m.apiBid > 0 ? m.apiBid : px);
      if (ref > 0) {
        const tick = this.cfg.tick || 0.1, raw = ref * (1 + (side === 'BUY' ? 10 : -10) / 10_000);
        this.oms.take({ side, size: Math.abs(pos), limitPx: side === 'BUY' ? Math.floor(raw / tick) * tick : Math.ceil(raw / tick) * tick, meta: { role: 'cro' } }, t);
        this.stats.croFlattens = (this.stats.croFlattens || 0) + 1;
        this.log?.({ event: 'cro.flatten', position: pos, why: v.why });
      }
    }
    this.last = { t, quoting: false, reasons: [why] };
    return this.last;
  }

  pullAll(t, why) {
    const live = this.oms.resting();
    for (const o of live) this.oms.cancel(o.id, t, 'pull');
    if (live.length) this.log?.({ event: 'maker.pull', why, cancelled: live.length });
  }

  // ---- What /quotes shows --------------------------------------------------------------------------
  status(t = this.now()) {
    const s = this.stats, px = s.lastPx;
    const rest = this.oms.resting().sort((a, b) => b.price - a.price);
    return {
      mode: this.cfg.mode, upMs: t - this.startedAt, last: this.last, resting: rest,
      position: this.oms.position, pnl: px ? this.oms.pnl(px) - (s.pnlStart || 0) : 0, fees: this.oms.fees,
      counts: this.oms.counts, fills: this.oms.fills.slice(-5), stats: s,
      avgHalfBps: s.halfN ? s.halfSum / s.halfN : null, avgFillMult: s.halfN ? s.multSum / s.halfN : null, avgKappa: s.halfN ? s.kSum / s.halfN : null,
      maxDrawdown: s.maxDrawdown, entry: this.entry, track: trackSummary(this),
      fillsPerH: this.fillRate.perHour(t), fillMult: this.fillMult, cfg: this.cfg,
      iomega: this.iomega ? this.iomega.summary() : null,
    };
  }
}

// The live market for the Maker, read from the H1 Observer (recorder.js). Read-only.
export function marketFromFeed(obs) {
  const f = obs.feed;
  return {
    gate: (t) => obs.quoteGate(t),
    snapshot: (t) => {
      const fresh = (at, ms) => at != null && t - at <= ms;
      const bbo = f.bbo && fresh(f.bbo.at, 2000) ? f.bbo : null;
      // One sort per side gives the best price and the 2nd level (ref-skew quoter, slot qmm): no extra work per tick.
      const lbs = f.lob.receivedAt != null ? f.lob.levels('BUY') : null, las = lbs ? f.lob.levels('SELL') : null;
      const bid = bbo?.bid ?? lbs?.[0]?.[0], ask = bbo?.ask ?? las?.[0]?.[0];
      const bidSz = bbo ? bbo.bidSize : lbs?.[0]?.[1], askSz = bbo ? bbo.askSize : las?.[0]?.[1];   // PR #165: size at the best price
      const rb = fresh(f.lobRetail.receivedAt, 5000) ? f.lobRetail.best() : null;
      const rv = rb ? f.lobRetail.vamp({ depthUsd: f.depthUsd }) : null;
      // PR #129: the snapshot is built by market-view.js, the same builder /replay uses.
      return marketSnapshot({
        reference: f.reference(t), apiVamp: f.fair()?.fair ?? null, apiBid: bid ?? null, apiAsk: ask ?? null, apiBidSz: bidSz ?? null, apiAskSz: askSz ?? null,
        apiBid2: lbs?.[1]?.[0] ?? null, apiAsk2: las?.[1]?.[0] ?? null,
        retailBid: rb?.bid, retailAsk: rb?.ask, retailVamp: rv?.fair ?? null,   // PR #94: where RPI orders rest
      });
    },
  };
}

// Wire a Maker to the live Observer: the 100 ms tick, every Binance price (fast cancel) and every Paradex
// trade (paper fills). Returns a function that unhooks it. sink (PR #94): where its quotes, fills and orders are
// recorded for the dashboard: the Observer itself (Pro only) or one of its extra books (obs.addBook, Pro + RPI).
export function attachMaker(obs, maker, sink = obs) {
  const ref = (at) => { const r = obs.feed.reference(at); if (r) maker.onReference(at, r.price); };
  const trade = (tr) => maker.oms.onTrade(tr);
  obs.feed.refListeners.add(ref);
  obs.feed.tradeListeners.add(trade);
  // Dashboard (PR #63): the paper quotes once a second and every paper fill are saved with the minute.
  // PR #66 (tuning views): every paper order's life (placed, until when, how it ended), the centre price at
  // each fill (spread captured) and 1 s and 10 s later (fill quality), and the minute's activity counts.
  // PR #99: each fill's markout curve (1 s, 5 s, 10 s, 30 s, 1 min, 5 min; markout.js), saved once its 5 min are up.
  // Reference: the Binance perp (spot when missing), the same as /replay. A restart drops the fills still waiting.
  const book = new MarkoutBook({ horizons: LIVE_HORIZONS_S, onDone: (rec) => sink.recordMark?.(markRow(rec, LIVE_HORIZONS_S)) });
  const refAt = (t) => obs.feed.reference(t)?.price ?? null;
  sink.onTick = (t) => { maker.tick(t); const r = refAt(t); if (r) book.onRef(t, r); };
  const onFill = maker.oms.onFill;
  maker.oms.onFill = (f) => {
    onFill?.(f);
    const c = maker.last?.quoting ? maker.last.centre.price : null;
    sink.recordFill?.(fillRow(f, c));
    book.add(f, c, refAt(f.at));
  };
  const onDone = maker.oms.onDone;
  maker.oms.onDone = (o, end, how) => { onDone?.(o, end, how); sink.recordOrder?.(orderRow(o, end, how)); };
  sink.quoteRow = (t) => quoteRow(maker, t);
  // Activity counts since the last saved minute (ACT_COLS); peek = do not start a new minute.
  let prev = ACT_COLS.map(() => 0);
  sink.actRow = (peek = false) => {
    const s = maker.stats, c = maker.oms.counts;
    const cur = [s.ticks, s.quoting, s.fastCancels, c.placed, c.cancelled, c.fills, s.halfSum, s.halfN, c.cancelBy?.cycle, c.cancelBy?.toxic, c.cancelBy?.pull];
    const d = cur.map((v, i) => Math.round(((v || 0) - prev[i]) * 1000) / 1000);
    if (!peek) prev = cur.map((v) => v || 0);
    return d;
  };
  return () => {
    obs.feed.refListeners.delete(ref); obs.feed.tradeListeners.delete(trade);
    sink.onTick = null; sink.quoteRow = null; sink.actRow = null; maker.oms.onFill = onFill; maker.oms.onDone = onDone;
  };
}

// The /quotes answer (fixed-width text for Telegram).
// PR #75: the tracking Thierry asked for, as plain numbers (/quotes, /replay and the dashboard).
export function trackSummary(mk) {
  const s = mk.stats, c = s.cycles, k = mk.oms.counts, cfg = mk.cfg;
  const sorted = [...c.recent].sort((a, b) => a - b);
  const per = (side) => Array.from({ length: cfg.levels }, (_, i) => (s.levelTicks ? Math.round(((s.levelLots[side][i] || 0) / s.levelTicks) * 10) / 10 : 0));
  const flatLots = profileLots({ levels: cfg.levels, mode: cfg.modeBase, kappa: CONTRACT.kappa.def, lots: Math.floor(cfg.sideMax / cfg.lot + 1e-9) });
  return {
    orders: { placed: k.placed, filled: k.filledOrders ?? 0, fills: k.fills, cancelCycle: k.cancelBy?.cycle ?? 0, cancelToxic: k.cancelBy?.toxic ?? 0, cancelPull: k.cancelBy?.pull ?? 0 },
    cycles: { n: c.n, byExit: c.byExit, avgMs: c.n ? c.sumMs / c.n : null, exitAvgMs: c.byExit ? c.exitSumMs / c.byExit : null,
      medianMs: sorted.length ? sorted[sorted.length >> 1] : null, maxMs: c.n ? c.maxMs : null },
    levels: { BUY: per('BUY'), SELL: per('SELL'), flat: flatLots, kappa: CONTRACT.kappa.def },
  };
}
const dur = (ms) => (ms == null ? '-' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

// PR #94: the paper books side by side, for the top of /quotes. books = [[label, status], ...] (PR #100: a third,
// "No hanging exit"). Null when only one runs.
export function describeBooks(books) {
  const on = books.filter(([, st]) => st);
  if (on.length < 2) return null;
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const w = Math.max(16, ...on.map(([l]) => l.length + 1));   // PR #107: the longest book name
  const row = (label, st) => `${label.padEnd(w)}${n(st.pnl, 2).padStart(8)}${String(st.counts.fills).padStart(6)}${String(st.counts.rpiFills || 0).padStart(5)}${n(st.position, 4).padStart(9)}${n(st.maxDrawdown, 2).padStart(7)}`;
  const rpi = on.find(([l]) => /RPI/.test(l))?.[1];
  return ['Paper books side by side (since the last restart)', `${'book'.padEnd(w)}${'PnL$'.padStart(8)}${'fills'.padStart(6)}${'RPI'.padStart(5)}${'pos BTC'.padStart(9)}${'DD$'.padStart(7)}`,
    ...on.map(([l, st]) => row(l, st)),
    ...(rpi ? [`RPI = fills on RPI orders (Retail takers only, a trade through our price; fee ${rpi.cfg?.rpiFeeBps ?? 0.5} bp ${rpi.cfg?.rpiFeeFrom === 'paradex' ? "from Paradex's market settings" : 'assumed, unverified'}).`] : []),
    ...(on.some(([l]) => /no hanging exit/i.test(l)) ? ['No hanging exit = no exit order: positions close only through the skewed ladder (martingale and last resort the same).'] : [])].join('\n');
}

export function describeMaker(st) {
  if (!st) return 'Quoting is off (QUOTING is not "shadow" in wrangler.toml).';
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '-');
  const s = st.stats, L = st.last;
  const lines = [`Step 2 quoting: SHADOW (paper orders only, nothing sent to Paradex), up ${Math.round(st.upMs / 60_000)} min`];
  if (!L) lines.push('No tick yet.');
  else if (!L.quoting) lines.push(`Now: NOT quoting (${L.reasons.join('; ')})`);
  else {
    lines.push(`Centre ${n(L.centre.price, 1)} from ${L.centre.src}${L.centre.premiumBps != null ? `, Paradex premium ${n(L.centre.premiumBps)} bp` : ''}`);
    lines.push(`Params ${L.params.src}: q* ${n(L.params.qstar, 2)}, ω ${n(L.params.omega, 2)}, κ ${n(L.params.kappa, 0)} · lean ${n(L.lean, 2)}`);
    lines.push(`Width: nearest ${n(L.width.halfBps)} bp from centre (set by ${L.width.why}), ladder ${n(L.width.depthBps, 0)} bp deep`);
    if (L.width.side) lines.push(`  bids ${n(L.width.side.BUY)} bp, asks ${n(L.width.side.SELL)} bp (the side that would add to the position sits further)`);
    if (L.flat > 0) lines.push(`  flat for ${Math.round(L.flatMs / 60_000)} min: quotes tightened ${Math.round(L.flat * 100)}% of the way (fewer fills while flat)`);
    if (L.kappas) lines.push(`  κ bids ${n(L.kappas.BUY)}, asks ${n(L.kappas.SELL)} (high = bunched near the centre; the side that reduces the position is higher)`);
    if (st.cfg?.fillTargetPerH > 0) lines.push(`Fill rate ${n(st.fillsPerH)}/h vs target ${n(st.cfg.fillTargetPerH)}/h -> ${st.cfg.adapt === 'width' ? `width x${n(st.fillMult, 2)} (below 1 = tighter)` : `κ x${n(1 / (st.fillMult * st.fillMult), 2)} (above 1 = bunched nearer)${st.cfg.adapt === 'both' ? `, width x${n(st.fillMult, 2)}` : ''}`}`);
    if (st.cfg?.restAdapt && L.restMs != null) lines.push(`Rest: each quote stays at least ${Math.round(L.restMs / 1000)} s (adaptive ${Math.round(st.cfg.restMinMs / 1000)}-${Math.round(st.cfg.restMaxMs / 1000)} s: fewer fills -> longer, more -> shorter)`);
    if (L.rpi) lines.push(L.rpi.off ? `RPI ladder: none now (${L.rpi.off})` : `RPI ladder (Retail book ${n(L.rpi.bid, 1)} / ${n(L.rpi.ask, 1)}): nearest bids ${n(L.rpi.width.side.BUY)} bp, asks ${n(L.rpi.width.side.SELL)} bp, κ ${n(L.rpi.kappas.BUY)} / ${n(L.rpi.kappas.SELL)}`);
    if (L.block.BUY || L.block.SELL) lines.push(`Fast cancel: ${[L.block.BUY && 'bids', L.block.SELL && 'asks'].filter(Boolean).join(' and ')} pulled for now`);
  }
  lines.push('', 'Would rest now (price, size BTC, bp from centre):');
  const c = L?.centre?.price;
  if (!st.resting.length) lines.push('  (nothing)');
  for (const o of st.resting) lines.push(`  ${o.side === 'BUY' ? 'bid' : 'ask'} ${n(o.price, 1).padStart(9)}  ${String(o.remaining).padEnd(7)} ${c ? n(((o.price - c) / c) * 10_000).padStart(6) : ''}${o.role === 'hang' ? '  exit' : o.role === 'avg' ? '  averaging (martingale)' : o.role === 'rpi' ? '  RPI' : ''}`);
  lines.push('', 'Since start (paper):');
  lines.push(`  quoting ${pct(s.quoting, s.ticks)} of the time, on defaults ${pct(s.onDefaults, s.quoting)}, avg nearest ${n(st.avgHalfBps)} bp, avg κ ${n(st.avgKappa)}, avg fill-rate factor x${n(st.avgFillMult, 2)}`);
  const top = Object.entries(s.reasons).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r, k]) => `${r} ${pct(k, s.ticks)}`).join('; ');
  if (top) lines.push(`  blocked by: ${top}`);
  lines.push(`  orders placed ${st.counts.placed}, cancelled ${st.counts.cancelled} (${n((st.counts.placed + st.counts.cancelled) / Math.max(1, st.upMs / 60_000), 0)}/min), fast cancels ${s.fastCancels}`);
  if (st.cfg?.rpiShare > 0) lines.push(`  RPI fills ${st.counts.rpiFills || 0} ($${n(st.counts.rpiVolume || 0, 0)}), only on RPI trades through our price, fee ${st.cfg.rpiFeeBps} bp (${st.cfg.rpiFeeFrom === 'paradex' ? "Paradex's market settings" : 'assumed, unverified'})`);
  lines.push(`  fills ${st.counts.fills} ($${n(st.counts.volume, 0)}), exits placed ${s.hangs}, filled ${s.hangsFilled}, dropped ${s.hangsDropped}, moved closer or resized ${s.hangsMoved || 0}`);
  const T = st.track;
  if (T) {
    lines.push(`  orders: placed ${T.orders.placed}, filled ${T.orders.filled}, cancelled ${T.orders.cancelCycle} (new cycle) + ${T.orders.cancelToxic} (toxic flow) + ${T.orders.cancelPull} (gate closed)`);
    lines.push(`  positions closed ${T.cycles.n}, by an exit ${T.cycles.byExit}; open for ${dur(T.cycles.avgMs)} on average (median ${dur(T.cycles.medianMs)}, longest ${dur(T.cycles.maxMs)}), by an exit ${dur(T.cycles.exitAvgMs)}`);
    lines.push(`  average lots per level, nearest first: bids ${T.levels.BUY.map((x) => n(x)).join(' ') || '-'} · asks ${T.levels.SELL.map((x) => n(x)).join(' ') || '-'}`);
    lines.push(`  beta profile when flat (κ ${n(T.levels.kappa, 0)}): ${T.levels.flat.join(' ')} lots`);
  }
  lines.push(`  position ${n(st.position, 5)} BTC (max ${n(s.maxAbsPos, 5)}), PnL ${n(st.pnl, 2)} USD after ${n(st.fees, 3)} fees, worst drawdown ${n(s.maxDrawdown, 2)} USD`);
  if (st.cfg?.martiLevels) lines.push(`  martingale (max ${st.cfg.martiLevels} level${st.cfg.martiLevels > 1 ? 's' : ''}): placed ${s.martiPlaced} (${s.martiByTime || 0} on the timer), filled ${s.martiFilled}, skipped at MAX_POSITION ${s.martiNoRoom}${st.cfg.lastResortMs > 0 ? `; last resort (${Math.round(st.cfg.lastResortMs / 60_000)} min after the martingale, then ${st.cfg.lastResortBpsPerMin} bp/min): started ${s.lastResorts || 0}, closed ${s.lastResortCloses || 0}, largest loss accepted ${s.lastResortMaxBps || 0} bp` : ''}`);
  lines.push('', 'Paper fills (PR #165 full-cross rule) count only a trade or a best price strictly through our price, never one at it: a rough guide, not a forecast.');
  return lines.join('\n');
}
