// quoter.js: step 2's quoting rules, as pure functions (no network, no orders). maker.js calls them.
//
//   contract   ω, κ, q* from a signal when one is valid, else the contract's defaults (0, 5, 0), each
//              clamped to its range. The CRO veto can only reduce risk.
//   centre     where our quotes are centred (QUOTE_FAIR): the Binance reference plus Paradex's own premium
//              (default), or the Paradex API or Retail VAMP.
//   widths     how far from the centre the nearest level sits: a floor, raised when the market is jumpy
//              (volatility) or when Paradex's spread is wide.
//   lean       one number, -1..+1: the signal's ω plus the pull back toward q* (inventory skew). +1 = bids
//              closer to the centre, asks further; -1 = the opposite.
//   ladder     the price levels of each side and the lots on each (scaled-beta profile, profile.js).
//   diff       which resting orders to keep, cancel or place, keeping queue place where we can.
import { profileLots } from './profile.js';
import { onTick } from './market-spec.js';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const num = (v, d) => { const n = Number(v); return v == null || v === '' || !Number.isFinite(n) ? d : n; };

// ---- The contract (version 1): ranges and defaults ----------------------------------------------
export const CONTRACT = {
  qstar: { min: -1, max: 1, def: 0 },
  omega: { min: -1, max: 1, def: 0 },
  kappa: { min: 1, max: 50, def: 5 },
};

// The parameters in force at `now`. sig: the last accepted signal ({ qstar, omega, kappa, ts, ttl_s, id })
// or null. A missing, stale or unreadable value falls back to its default; every value is clamped.
export function contractParams(sig, now) {
  const defaults = { qstar: CONTRACT.qstar.def, omega: CONTRACT.omega.def, kappa: CONTRACT.kappa.def, src: 'defaults' };
  if (!sig) return { ...defaults, reason: 'no signal' };
  const ts = Number(sig.ts) < 1e12 ? Number(sig.ts) * 1000 : Number(sig.ts);   // seconds or ms
  const ttl = num(sig.ttl_s, 0) * 1000;
  if (!(ts > 0) || !(ttl > 0) || now > ts + ttl) return { ...defaults, reason: 'signal expired' };
  const pick = (k) => clamp(num(sig[k], CONTRACT[k].def), CONTRACT[k].min, CONTRACT[k].max);
  return { qstar: pick('qstar'), omega: pick('omega'), kappa: pick('kappa'), src: 'signal', id: sig.id, until: ts + ttl };
}

// The CRO veto (step 4) can only reduce risk: a pause, wider quotes, smaller size, a q* closer to flat.
// veto: { pause, widen (>= 1), size (0..1), qstarCap (0..1) } or null. Anything that would add risk is
// ignored (a widen below 1, a size above 1, ...).
export function applyVeto(p, veto) {
  if (!veto) return { ...p, widen: 1, sizeMult: 1, paused: false };
  const widen = Math.max(1, num(veto.widen, 1)), sizeMult = clamp(num(veto.size, 1), 0, 1);
  const cap = clamp(num(veto.qstarCap, 1), 0, 1);
  return { ...p, qstar: clamp(p.qstar, -cap, cap), widen, sizeMult, paused: Boolean(veto.pause) };
}

// ---- Settings from wrangler.toml -----------------------------------------------------------------
export function quoteConfig(env = {}) {
  const lot = num(env.QUOTE_LOT, num(env.ORDER_SIZE, 0.0002));
  const maxPos = num(env.MAX_POSITION, 0);
  return {
    mode: env.QUOTING === 'shadow' ? 'shadow' : 'off',            // there is no "live" mode in this code
    // PR #98: 'retail-mid' = the Retail (RPI) book's mid as the centre (Thierry's proposal, /replay row 'centre RPI mid')
    fair: ['reference', 'api-vamp', 'retail-vamp', 'retail-mid'].includes(env.QUOTE_FAIR) ? env.QUOTE_FAIR : 'reference',
    levels: clamp(Math.round(num(env.QUOTE_LEVELS, 5)), 1, 20),
    lot,                                                          // one order's size (BTC); >= Paradex's $10 minimum
    tick: num(env.QUOTE_TICK, 0.1),
    maxPosition: maxPos,                                          // hard cap on |position| (the same MAX_POSITION as Track A)
    sideMax: num(env.QUOTE_SIDE_MAX, maxPos),                     // most volume resting on one side
    minHalfBps: Math.max(0.5, num(env.QUOTE_MIN_HALF_BPS, 3)),    // nearest level at least this far from the centre
    depthBps: Math.max(0, num(env.QUOTE_DEPTH_BPS, 10)),          // the ladder spans [half, half + depth]
    // PR #97 (Thierry): "on" (defaults only) = the ladder's depth is the p80 of the Binance price range over one rest
    // period (high - low in bp, rolling QUOTE_RANGE_HOURS, from 30 min of data), and κ is capped at QUOTE_RANGE_KAPPA
    // (2 = the same volume on every level) so the outer levels carry volume.
    rangeMode: env.QUOTE_RANGE_MODE === 'on',
    // PR #105 (Thierry): internal ω (internal-omega.js), on the defaults only: 'flow', 'ema' (EMA cross) or 'both'. Off live.
    iomega: ['flow', 'ema', 'both'].includes(env.QUOTE_IOMEGA) ? env.QUOTE_IOMEGA : 'off',
    iomegaFlowMs: Math.max(1, num(env.QUOTE_IOMEGA_FLOW_S, 30)) * 1000,
    iomegaFastMs: Math.max(1, num(env.QUOTE_IOMEGA_FAST_S, 10)) * 1000,
    iomegaSlowMs: Math.max(2, num(env.QUOTE_IOMEGA_SLOW_S, 60)) * 1000,
    iomegaScale: Math.max(0.1, num(env.QUOTE_IOMEGA_SCALE, 2)),
    rangeHours: clamp(num(env.QUOTE_RANGE_HOURS, 24), 1, 168),
    rangePct: clamp(num(env.QUOTE_RANGE_PCT, 80), 50, 99),
    rangeKappa: clamp(num(env.QUOTE_RANGE_KAPPA, 2.5), 1, 50),
    volMult: Math.max(0, num(env.QUOTE_VOL_MULT, 1)),             // half >= volMult x expected move over the horizon
    volHorizonS: Math.max(0.05, num(env.QUOTE_VOL_HORIZON_S, 1)),
    spreadMult: Math.max(0, num(env.QUOTE_SPREAD_MULT, 0.25)),    // half >= spreadMult x Paradex API spread
    modeBase: clamp(num(env.QUOTE_MODE_BASE, 0.5), 0, 1),         // where each side's peak sits with no lean
    invGain: Math.max(0, num(env.QUOTE_INV_GAIN, 1)),             // how hard inventory pulls the lean
    requoteTolBps: Math.max(0, num(env.QUOTE_REQUOTE_TOL_BPS, 1)), // a resting order this close to its target stays
    fastBps: Math.max(0.1, num(env.QUOTE_FAST_CANCEL_BPS, 2)),    // Binance moves this much...
    fastMs: Math.max(10, num(env.QUOTE_FAST_WINDOW_MS, 200)),     // ...within this long: pull the side in the way
    cooldownMs: Math.max(0, num(env.QUOTE_COOLDOWN_MS, 1000)),    // and keep it pulled this long
    hangEdgeBps: Math.max(0, num(env.QUOTE_HANG_EDGE_BPS, 0)),    // exit = the paired quote's price (2 x half past the fill) + this
    hangMaxMs: Math.max(1000, num(env.QUOTE_HANG_MAX_S, 300) * 1000),
    hangMaxBps: Math.max(1, num(env.QUOTE_HANG_MAX_BPS, 30)),
    // PR #76: an exit moves toward its entry as it ages, reaching entry - QUOTE_HANG_LOSS_BPS (a small accepted loss)
    // after QUOTE_HANG_DECAY_S; always passive (never nearer the centre than the absolute floor). 0 = fixed, as before.
    hangDecayMs: Math.max(0, num(env.QUOTE_HANG_DECAY_S, 0)) * 1000,
    // PR #76 (Thierry): "average" = ONE exit for the whole position at its average entry + QUOTE_EXIT_BPS, redone every
    // time the position changes, ageing toward breakeven from that change; "per-fill" = one exit per fill (as before).
    // PR #95 (Thierry): "none" = no hanging exit at all; positions close only through the skewed ladder (the
    // martingale and the last resort still apply: the last resort then walks the closing ladder's limit)
    exitMode: env.QUOTE_EXIT_MODE === 'average' ? 'average' : env.QUOTE_EXIT_MODE === 'none' ? 'none' : 'per-fill',
    exitBps: Math.max(0, num(env.QUOTE_EXIT_BPS, 6)),
    hangLossBps: Math.max(0, num(env.QUOTE_HANG_LOSS_BPS, 0)),
    // PR #79 (Thierry): never close at a loss, breakeven at worst. "on": exits stop at the entry (QUOTE_HANG_LOSS_BPS
    // is ignored) and ladder orders that would reduce the position never sit past the average entry.
    noLossClose: env.QUOTE_NO_LOSS_CLOSE === 'on',
    // PR #93 (Thierry): last resort. A loss is accepted only after the martingale: QUOTE_LAST_RESORT_S after it was
    // first tried (or found no room at MAX_POSITION; with the martingale off, after the position opened), if the
    // position is still open, the exit walks down from breakeven by QUOTE_LAST_RESORT_BPS_PER_MIN, step by step,
    // with no cap (it stops only at the current price, always passive), and the closing ladder walks with it. 0 = off.
    lastResortMs: Math.max(0, num(env.QUOTE_LAST_RESORT_S, 0)) * 1000,
    lastResortBpsPerMin: Math.max(0.01, num(env.QUOTE_LAST_RESORT_BPS_PER_MIN, 0.5)),     // an exit further than this from the centre is dropped
    hangFastCancel: env.QUOTE_HANG_FAST_CANCEL === 'on',          // "on" = a fast cancel pulls exits too (default: exits stay)
    // PR #73: width adapts to the fill rate (defaults only) and to inventory (always). 0 turns each off.
    fillTargetPerH: Math.max(0, num(env.QUOTE_FILL_TARGET_PER_H, 3)),   // paper fills per hour we aim for
    fillWindowMs: Math.max(10, num(env.QUOTE_FILL_WINDOW_MIN, 60)) * 60_000,   // fill rate counted over this long
    fillMultMin: clamp(num(env.QUOTE_FILL_MULT_MIN, 0.5), 0.1, 1),      // tightest: half the normal width
    fillMultMax: Math.max(1, num(env.QUOTE_FILL_MULT_MAX, 2)),          // widest: twice the normal width
    fillTauMs: Math.max(1, num(env.QUOTE_FILL_TAU_S, 300)) * 1000,      // the multiplier moves over ~5 min, not in jumps
    absMinHalfBps: Math.max(0.5, num(env.QUOTE_ABS_MIN_HALF_BPS, 1.5)), // never nearer than this, whatever the fill rate
    // PR #73: what the fill rate moves: "kappa" (Thierry's choice: few fills -> κ up, volume bunched near the
    // centre; many -> κ down, spread out), "width" (the nearest distance) or "both".
    adapt: ['kappa', 'width', 'both'].includes(env.QUOTE_ADAPT) ? env.QUOTE_ADAPT : 'kappa',
    invKappa: Math.max(0, num(env.QUOTE_INV_KAPPA, 0)),
    // PR #76: the fill rate and inventory may push κ up to this, no further (a signal's own κ is never cut), so the
    // beta shape still spreads over the levels instead of piling everything on the nearest one.
    kappaAdaptMax: clamp(num(env.QUOTE_KAPPA_ADAPT_MAX, 50), 1, 50),
    // PR #85 (Thierry): the position should not stay flat long. Flat for QUOTE_FLAT_AFTER_S -> over QUOTE_FLAT_RAMP_S the
    // width goes down to QUOTE_FLAT_MULT x, the floor down to QUOTE_FLAT_MIN_HALF_BPS (never inside the 1 s move) and
    // the κ cap up to QUOTE_FLAT_KAPPA_MAX (volume bunched near the price). A fill resets it. 0 = off.
    flatAfterMs: Math.max(0, num(env.QUOTE_FLAT_AFTER_S, 0)) * 1000,
    flatRampMs: Math.max(1, num(env.QUOTE_FLAT_RAMP_S, 600)) * 1000,
    flatMult: clamp(num(env.QUOTE_FLAT_MULT, 0.6), 0.1, 1),
    flatMinHalfBps: Math.max(0.5, num(env.QUOTE_FLAT_MIN_HALF_BPS, 1)),
    flatKappaMax: clamp(num(env.QUOTE_FLAT_KAPPA_MAX, 20), 1, 50),            // inventory: κ x (1 + this x |x|) on the reducing side, / on the adding side
    invTighten: clamp(num(env.QUOTE_INV_TIGHTEN, 0), 0, 0.9),          // the side that reduces the position comes this much closer at full size
    // PR #73: slower re-quoting. A ladder order younger than QUOTE_MIN_REST_S stays while it is within
    // QUOTE_REQUOTE_MAX_BPS of its target and not nearer the centre than the absolute floor. Fast cancel still pulls it.
    // PR #74: a small martingale. When a position has waited QUOTE_MARTI_AFTER_S and the price has gone
    // QUOTE_MARTI_STEP_BPS against its average entry, one more lot is bid (or offered) to average the entry,
    // and when it fills every exit moves to the new average + QUOTE_MARTI_EDGE_BPS. At most QUOTE_MARTI_LEVELS
    // per position (0 = off, 2 at most), and never past MAX_POSITION: with MAX_POSITION = 2 lots, only from 1 lot.
    martiLevels: clamp(Math.floor(num(env.QUOTE_MARTI_LEVELS, 0)), 0, 2),
    martiAfterMs: Math.max(0, num(env.QUOTE_MARTI_AFTER_S, 60)) * 1000,
    martiStepBps: Math.max(1, num(env.QUOTE_MARTI_STEP_BPS, 8)),
    martiEdgeBps: Math.max(0, num(env.QUOTE_MARTI_EDGE_BPS, 1)),
    // PR #79 (Thierry): also after this long in the position (x2 for a 2nd level), even below the drawdown step,
    // as long as the price is against the entry (averaging a winning position would not help close it). 0 = off.
    martiTimeMs: Math.max(0, num(env.QUOTE_MARTI_TIME_S, 0)) * 1000,
    martiMult: clamp(num(env.QUOTE_MARTI_MULT, 1), 0.1, 2),   // PR #75: averaging order = this x the position (1 = double it), in whole lots, within MAX_POSITION
    minRestMs: Math.max(0, num(env.QUOTE_MIN_REST_S, 0)) * 1000,
    // PR #88 (Thierry): adaptive rest, like κ. "on" (defaults only): the same smoothed fill-rate factor sets the
    // minimum rest. On target: QUOTE_MIN_REST_S. Fewer fills -> longer, up to QUOTE_REST_MAX_S at half the target's
    // factor (fills at 1/4 of the target); more fills -> much shorter, down to QUOTE_REST_MIN_S at 4x the target.
    restAdapt: env.QUOTE_REST_ADAPT === 'on',
    restMinMs: Math.max(0.5, num(env.QUOTE_REST_MIN_S, 2)) * 1000,
    restMaxMs: Math.max(0, num(env.QUOTE_REST_MAX_S, 60)) * 1000,
    requoteMaxBps: Math.max(0, num(env.QUOTE_REQUOTE_MAX_BPS, 3)),
    invWiden: Math.max(0, num(env.QUOTE_INV_WIDEN, 1)),                 // side that adds to the position: x (1 + this x |pos|/max)
    premiumTauMs: Math.max(1000, num(env.QUOTE_PREMIUM_TAU_S, 60) * 1000),
    // PR #92 (Thierry): paper fills also when Paradex's best opposite price crosses our resting order, not only
    // when a trade prints through it (PR #165: strictly through, up to the size there). "off" = trades only.
    bookCross: env.QUOTE_BOOK_CROSS !== 'off',
    makerFeeBps: num(env.QUOTE_MAKER_FEE_BPS, 0.5),               // Pro maker fee, for the paper PnL
    // PR #94 (Thierry): the "Pro + RPI" paper book. QUOTE_RPI = "on": besides the Pro ladder, an RPI ladder rests in
    // the Retail book (against the Retail best bid/ask and spread) and fills only on RPI trades through its price.
    // QUOTE_RPI_SHARE of each side's volume goes to it, the rest to Pro; one position, one MAX_POSITION for both.
    // Exits and the martingale stay Pro orders. QUOTE_RPI_FEE_BPS: the RPI maker fee, 0.5 bp ASSUMED (unverified).
    rpiShare: env.QUOTE_RPI === 'on' ? clamp(num(env.QUOTE_RPI_SHARE, 0.5), 0, 1) : 0,
    // PR #191: Paradex's own RPI fee is read (market-spec.js) and charged only if not below this; rpiFeeFrom says which.
    rpiFeeBps: num(env.QUOTE_RPI_FEE_BPS, num(env.QUOTE_MAKER_FEE_BPS, 0.5)),
    rpiFeeFrom: env.QUOTE_RPI_FEE_FROM === 'paradex' ? 'paradex' : 'assumed',
    rpiFeeParadex: env.QUOTE_RPI_FEE_PARADEX != null && env.QUOTE_RPI_FEE_PARADEX !== '' && Number.isFinite(Number(env.QUOTE_RPI_FEE_PARADEX)) ? Number(env.QUOTE_RPI_FEE_PARADEX) : null,
    // PR #98 (Thierry): the RPI ladder starts at the Retail touch (its nearest bid at the Retail best bid, ask at the
    // best ask; inventory still pushes the adding side out in the same ratio). "off" = from the width, as PR #94.
    rpiFromTouch: env.QUOTE_RPI_FROM_TOUCH !== 'off',
  };
}

// ---- Centre ---------------------------------------------------------------------------------------
// Paradex's premium over the Binance reference, smoothed over about a minute: the reference moves first
// (Binance leads by ~100-200 ms), the premium puts the centre on Paradex's own price level.
export class Premium {
  constructor(tauMs = 60_000) { this.tauMs = tauMs; this.v = null; this.at = null; }
  update(t, paradexPx, refPx) {
    if (!(paradexPx > 0 && refPx > 0)) return this.v;
    const p = paradexPx / refPx - 1;
    if (this.v == null) { this.v = p; this.at = t; return p; }
    const w = 1 - Math.exp(-Math.max(0, t - this.at) / this.tauMs);
    this.v += w * (p - this.v); this.at = t;
    return this.v;
  }
}

// The centre price. m: { reference: { price }, apiVamp, retailMid, retailVamp }. Null = cannot quote.
export function centre(cfg, m, premium) {
  if (cfg.fair === 'api-vamp') return m.apiVamp > 0 ? { price: m.apiVamp, src: 'api-vamp' } : null;
  if (cfg.fair === 'retail-vamp') return m.retailVamp > 0 ? { price: m.retailVamp, src: 'retail-vamp' } : null;
  if (cfg.fair === 'retail-mid') return m.retailMid > 0 ? { price: m.retailMid, src: 'retail-mid' } : null;
  const ref = m.reference?.price;
  if (!(ref > 0) || premium?.v == null) return null;
  return { price: ref * (1 + premium.v), src: `reference (${m.reference.src})`, premiumBps: premium.v * 10_000 };
}

// ---- PR #97: the price range over one rest period ----------------------------------------------------
// Per-second high and low of the reference price, kept for `hours` (a ring). p(windowS, pct) = the pct-th
// percentile of (high - low) / mid over back-to-back windows of windowS seconds, in bp. Recomputed at most once a
// minute; null until there are 30 min of data.
export class PriceRange {
  constructor({ hours = 24 } = {}) {
    this.n = Math.round(hours * 3600);
    this.hi = new Float64Array(this.n); this.lo = new Float64Array(this.n); this.sec = new Float64Array(this.n).fill(-1);
    this.first = null; this.cache = null;
  }
  update(t, px) {
    if (!(px > 0)) return;
    const s = Math.floor(t / 1000), i = s % this.n;
    if (this.sec[i] !== s) { this.sec[i] = s; this.hi[i] = px; this.lo[i] = px; } else { if (px > this.hi[i]) this.hi[i] = px; if (px < this.lo[i]) this.lo[i] = px; }
    if (this.first == null) this.first = s;
    this.last = s;
  }
  p(windowS, pct = 80) {
    if (this.last == null || this.last - this.first < 1800) return null;
    const w = Math.max(1, Math.round(windowS));
    if (this.cache && this.cache.w === w && this.cache.pct === pct && this.last - this.cache.at < 60) return this.cache.v;
    const from = Math.max(this.first, this.last - this.n + 1), out = [];
    for (let a = this.last - w + 1; a >= from; a -= w) {
      let hi = -Infinity, lo = Infinity;
      for (let s = a; s < a + w; s++) { const i = s % this.n; if (this.sec[i] !== s) continue; if (this.hi[i] > hi) hi = this.hi[i]; if (this.lo[i] < lo) lo = this.lo[i]; }
      if (hi > 0 && lo > 0) out.push(((hi - lo) / ((hi + lo) / 2)) * 10_000);
    }
    if (out.length < 20) return null;
    out.sort((x, y) => x - y);
    const v = out[Math.min(out.length - 1, Math.floor((pct / 100) * out.length))];
    this.cache = { w, pct, at: this.last, v };
    return v;
  }
}

// ---- Volatility -----------------------------------------------------------------------------------
// Exponentially weighted variance of the centre's moves, sampled every tick, as bp per sqrt(second).
export class Volatility {
  constructor({ halfLifeMs = 60_000, floorBps = 0.2 } = {}) { Object.assign(this, { halfLifeMs, floorBps }); this.var = null; this.last = null; }
  update(t, px) {
    if (!(px > 0)) return;
    if (this.last && t > this.last.t) {
      const dt = (t - this.last.t) / 1000, r = Math.log(px / this.last.px) * 10_000;
      const inst = (r * r) / dt;                                   // bp^2 per second
      const w = 1 - Math.pow(0.5, (t - this.last.t) / this.halfLifeMs);
      this.var = this.var == null ? inst : this.var + w * (inst - this.var);
    }
    if (!this.last || t > this.last.t) this.last = { t, px };
  }
  sigma1s() { return this.var == null ? null : Math.max(this.floorBps, Math.sqrt(this.var)); }
}

// How far the nearest level sits from the centre (half, bp) and how deep the ladder goes.
// fillMult (PR #73): < 1 tightens when we get fewer fills than the target, > 1 widens when we get more. It
// never takes the nearest level inside the expected 1-second move (vol) or below QUOTE_ABS_MIN_HALF_BPS.
// position (PR #73): the side that would add to the position is pushed out by (1 + invWiden x |x|); the
// side that reduces it stays where it is. The CRO's widen applies last and only widens.
export function widths(cfg, { sigma1sBps, apiSpreadBps, widen = 1, fillMult = 1, position = 0, flat = 0 }) {
  const parts = {
    floor: cfg.minHalfBps,
    vol: sigma1sBps != null ? cfg.volMult * sigma1sBps * Math.sqrt(cfg.volHorizonS) : 0,
    spread: apiSpreadBps != null ? cfg.spreadMult * apiSpreadBps : 0,
  };
  let why = Object.entries(parts).sort((x, y) => y[1] - x[1])[0][0];
  const base = Math.max(parts.floor, parts.vol, parts.spread);
  // PR #85: flat (0..1) lowers the floor toward QUOTE_FLAT_MIN_HALF_BPS and scales the width toward QUOTE_FLAT_MULT
  const abs0 = cfg.absMinHalfBps ?? 0.5, f = Math.max(0, Math.min(1, flat || 0));
  const abs = f ? abs0 + (Math.min(abs0, cfg.flatMinHalfBps ?? abs0) - abs0) * f : abs0;
  const flatMult = f ? 1 + ((cfg.flatMult ?? 1) - 1) * f : 1;
  const raw = Math.max(abs, parts.vol, base * fillMult * flatMult);
  // The fill rate scales the base; it never goes inside the expected 1 s move nor below the absolute floor.
  if (fillMult !== 1 || f) why = raw === parts.vol ? 'vol' : raw === abs && base * fillMult * flatMult < abs ? 'absolute floor' : `${why} x ${f ? 'flat' : 'fill rate'}`;
  const half = raw * widen;
  const x = cfg.maxPosition > 0 ? clamp(position / cfg.maxPosition, -1, 1) : 0;
  const push = 1 + (cfg.invWiden ?? 0) * Math.abs(x);
  // PR #73: the side that reduces the position comes closer (QUOTE_INV_TIGHTEN), never inside the 1 s move nor the floor.
  const pull = Math.max(abs, parts.vol, half * (1 - (cfg.invTighten ?? 0) * Math.abs(x)));
  const side = { BUY: x > 0 ? half * push : x < 0 ? pull : half, SELL: x < 0 ? half * push : x > 0 ? pull : half };
  return { halfBps: half, baseBps: base * widen, side, fillMult, depthBps: cfg.depthBps * widen, why, parts };
}

// ---- Fill rate (PR #73) ---------------------------------------------------------------------------
// Our own (paper) fills per hour over the last windowMs. Until the window has passed since start, the
// time so far counts (at least 10 min), so the first fill does not look like hundreds an hour.
export class FillRate {
  constructor(windowMs = 3_600_000, startedAt = 0) { Object.assign(this, { windowMs, startedAt }); this.t = []; }
  add(t) { this.t.push(t); }
  perHour(now) {
    while (this.t.length && this.t[0] < now - this.windowMs) this.t.shift();
    const span = Math.max(10 * 60_000, Math.min(this.windowMs, now - this.startedAt));
    return (this.t.length * 3_600_000) / span;
  }
  warm(now) { return now - this.startedAt >= 10 * 60_000; }
}

// The width multiplier the fill rate asks for: sqrt(rate / target), within [min, max]. No fills -> min.
export function fillTargetMult(cfg, ratePerH) {
  if (!(cfg.fillTargetPerH > 0)) return 1;
  return clamp(Math.sqrt(ratePerH / cfg.fillTargetPerH), cfg.fillMultMin, cfg.fillMultMax);
}

// ---- Lean (ω plus inventory skew) -----------------------------------------------------------------
// x = position / MAX_POSITION. Long beyond q* -> lean negative (asks closer: sell); short -> positive.
export function lean({ omega = 0, qstar = 0, x = 0, invGain = 1 }) {
  return clamp(omega + invGain * (qstar - x), -1, 1);
}

// Mode of each side from the lean: +1 puts the bid peak at the nearest level and the ask peak at the
// farthest; 0 leaves both at modeBase.
// The lean moves each peak from modeBase toward 0 (nearest) or 1 (farthest), so it still works with
// modeBase 0 (PR #73); with modeBase 0.5 this is the same as before.
export function sideModes(L, modeBase = 0.5) {
  const move = (m, d) => clamp(d >= 0 ? m + d * (1 - m) : m + d * m, 0, 1);
  return { bid: move(modeBase, -L), ask: move(modeBase, L) };
}

// ---- Ladder -------------------------------------------------------------------------------------
// PR #147: prices go onto the tick by the one rounding rule (market-spec.js onTick: bids down, asks up).

// n prices for one side, nearest first, evenly spread in bp over [half, half + depth], on the tick grid,
// never crossing Paradex's best price on the other side (so each would rest as post-only).
export function ladderPrices({ side, centre: c, halfBps, depthBps, levels, tick, bestBid, bestAsk }) {
  const out = [];
  for (let i = 0; i < levels; i++) {
    const d = (halfBps + (levels > 1 ? (depthBps * i) / (levels - 1) : 0)) / 10_000;
    let p = onTick(side === 'BUY' ? c * (1 - d) : c * (1 + d), tick, side);
    if (side === 'BUY' && bestAsk > 0) p = Math.min(p, onTick(bestAsk - tick, tick, 'BUY'));
    if (side === 'SELL' && bestBid > 0) p = Math.max(p, onTick(bestBid + tick, tick, 'SELL'));
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

// What we want resting, both sides. s: { centre, halfBps, depthBps, bestBid, bestAsk, position, hanging, inflight,
// params: { qstar, omega, kappa, sizeMult }, block: { BUY, SELL } (fast-cancel cooldowns) }.
// The lots on each side never exceed what keeps |position| <= MAX_POSITION if all of them filled.
export function quoteBook(cfg, s) {
  const p = s.params, x = cfg.maxPosition > 0 ? s.position / cfg.maxPosition : 0;
  const L = lean({ omega: p.omega, qstar: p.qstar, x, invGain: cfg.invGain });
  const modes = sideModes(L, cfg.modeBase);
  const hangBuy = (s.hanging || []).filter((o) => o.side === 'BUY').reduce((a, o) => a + o.size, 0);
  const hangSell = (s.hanging || []).filter((o) => o.side === 'SELL').reduce((a, o) => a + o.size, 0);
  // Orders whose cancel is on its way can still fill: they count against the room until it lands.
  const inflight = (side) => (s.inflight || []).filter((o) => o.side === side).reduce((a, o) => a + o.remaining, 0);
  const room = {
    BUY: Math.min(cfg.sideMax * (p.sizeMult ?? 1), cfg.maxPosition - s.position) - hangBuy - inflight('BUY'),
    SELL: Math.min(cfg.sideMax * (p.sizeMult ?? 1), cfg.maxPosition + s.position) - hangSell - inflight('SELL'),
  };
  // PR #73: κ per side = the contract's κ x the fill-rate factor (s.kappaMult), then inventory: the side that
  // reduces the position concentrates (x (1 + invKappa |x|)), the side that adds spreads out (/ the same). 1..50.
  const inv = 1 + (cfg.invKappa ?? 0) * Math.min(1, Math.abs(x));
  const kOf = (side) => {
    const reduces = (side === 'SELL' && x > 0) || (side === 'BUY' && x < 0), adds = (side === 'BUY' && x > 0) || (side === 'SELL' && x < 0);
    const capK = (cfg.kappaAdaptMax ?? 50) + ((cfg.flatKappaMax ?? 50) - (cfg.kappaAdaptMax ?? 50)) * Math.max(0, Math.min(1, s.flat || 0));
    const k = Math.min(p.kappa * (s.kappaMult ?? 1) * (reduces ? inv : adds ? 1 / inv : 1), Math.max(p.kappa, capK));
    return Math.round(clamp(s.kappaMax > 0 ? Math.min(k, s.kappaMax) : k, CONTRACT.kappa.min, CONTRACT.kappa.max) * 10) / 10;   // PR #97: kappaMax
  };
  const kappas = { BUY: kOf('BUY'), SELL: kOf('SELL') };
  const orders = [];
  for (const side of ['BUY', 'SELL']) {
    if (s.block?.[side]) continue;
    const lots = Math.floor(Math.max(0, room[side]) / cfg.lot + 1e-9);
    if (!lots) continue;
    let prices = ladderPrices({ side, centre: s.centre, halfBps: s.halfBySide?.[side] ?? s.halfBps, depthBps: s.depthBps, levels: cfg.levels, tick: cfg.tick, bestBid: s.bestBid, bestAsk: s.bestAsk });
    // PR #79: the side that reduces the position never quotes past the average entry (no loss on closing).
    const reducing = (side === 'SELL' && s.position > 0) || (side === 'BUY' && s.position < 0);
    if (reducing && s.noLossEntry > 0) {
      const lim = onTick(s.noLossEntry, cfg.tick, side);
      const step = (s.depthBps / Math.max(1, cfg.levels - 1)) / 10_000;
      // levels that would sit past the entry move to the entry and beyond, keeping their spacing
      // PR #147: each floor rounded toward no loss (an ask up, a bid down); before, to the nearest tick (could be 1 tick short).
      prices = prices.map((p, i) => (side === 'SELL' ? Math.max(p, onTick(lim * (1 + step * i), cfg.tick, 'SELL')) : Math.min(p, onTick(lim * (1 - step * i), cfg.tick, 'BUY'))));
    }
    const per = profileLots({ levels: prices.length, mode: side === 'BUY' ? modes.bid : modes.ask, kappa: kappas[side], lots });
    prices.forEach((price, i) => { if (per[i]) orders.push({ side, price, size: Number((per[i] * cfg.lot).toFixed(8)), level: i, role: 'ladder' }); });
  }
  return { orders, lean: L, modes, room, kappas };
}

// ---- Diff ---------------------------------------------------------------------------------------
// resting / desired: [{ side, price, size, ... }]. A resting order stays when a desired one on the same
// side has the same size and a price within tolBps (it keeps its queue place); everything else that is
// resting is cancelled and everything else desired is placed.
// PR #73: { t, minRestMs, maxBps, floorBps }: an order younger than minRestMs is kept while within maxBps of
// its nearest target (3 x maxBps when it sits further out than the target) and at least floorBps from the
// centre (orders slow down; fast cancel still works).
// PR #88: the minimum rest for this tick. fillMult runs 0.5 (too few fills) .. 1 (on target) .. 2 (too many), and the
// rest moves on a log scale from QUOTE_REST_MAX_S through QUOTE_MIN_REST_S to QUOTE_REST_MIN_S.
export function restFor(cfg, { fillMult = 1, src = 'defaults' } = {}) {
  if (!cfg.restAdapt || src !== 'defaults') return cfg.minRestMs;
  const lo = Math.min(cfg.restMinMs, cfg.restMaxMs), hi = Math.max(cfg.restMinMs, cfg.restMaxMs);
  const base = Math.max(lo, Math.min(hi, cfg.minRestMs || lo));
  const x = Math.max(-1, Math.min(1, Math.log2(Math.max(1e-6, fillMult))));
  return Math.round(x < 0 ? base * (hi / base) ** -x : base * (lo / base) ** x);
}

export function diffOrders(resting, desired, { tolBps = 1, centre: c, t = 0, minRestMs = 0, maxBps = 0, floorBps = 0 } = {}) {
  const keep = [], cancel = [], used = new Set();
  const left = desired.map((d) => d.size);   // PR #75: what each target still needs once kept orders count against it
  for (const r of [...resting].sort((a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0))) {
    const young = minRestMs > 0 && r.sentAt != null && t - r.sentAt < minRestMs;
    // Same size first; a young order may also stand for part of a larger target (never more than the target,
    // so the book never holds more than the profile asks for).
    const pick = (fits) => {
      let best = -1, bestD = Infinity;
      desired.forEach((d, j) => {
        if (used.has(j) || d.side !== r.side || !fits(j)) return;
        const dist = Math.abs(d.price - r.price);
        if (dist < bestD) { bestD = dist; best = j; }
      });
      return { best, bestD };
    };
    let { best, bestD } = pick((j) => Math.abs(left[j] - r.size) <= 1e-12);
    if (best < 0 && young) ({ best, bestD } = pick((j) => r.size < left[j] - 1e-12));
    const ref = c || r.price;
    // A young order further out than its target (safer) may drift 3x as far as one that ended up nearer.
    const further = best >= 0 && (r.side === 'BUY' ? r.price < desired[best].price : r.price > desired[best].price);
    const lim = young ? Math.max(tolBps, further ? 3 * maxBps : maxBps) : tolBps;
    const safe = !young || !c || (r.side === 'BUY' ? (c - r.price) / c : (r.price - c) / c) * 10_000 >= floorBps - 1e-9;
    if (best >= 0 && safe && (bestD / ref) * 10_000 <= lim + 1e-9) {
      left[best] = Math.round((left[best] - r.size) * 1e8) / 1e8;
      if (left[best] <= 1e-12) used.add(best);
      keep.push(r);
    } else cancel.push(r);
  }
  const place = [];
  desired.forEach((d, j) => { if (!used.has(j)) place.push(left[j] === d.size ? d : { ...d, size: left[j] }); });
  return { keep, cancel, place };
}
