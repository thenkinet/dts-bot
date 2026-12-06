// market-view.js (PR #129): what the quoting (maker.js) sees of the market, by ONE set of rules for the live
// paper books and for /replay, /flow. Like quantpylib's design: the strategy reads one market interface, fed by
// the live feed or by recorded data, and the rules that turn prices into "the market now" are shared.
//
// Before this PR, replay-quotes.js had its own copy: when the Binance perp was missing it used plain spot (live
// adds the smoothed perp-spot gap), it never noticed a Binance price that had stopped, it stopped quoting after
// 2 s without Paradex (live: 3 s) and it gave its own reason texts. Now both use the functions below.
//
//   nextBasis       the perp-spot gap, smoothed over about a minute (used when the perp is missing)
//   pickReference   the Binance reference: perp while fresh, else spot + the gap (kept an hour), else plain spot
//   marketSnapshot  the prices the maker reads every tick, built from the same fields
//   replayGate      the quote gate for recorded data, with the live limits and reason texts (health.js)
//
// Read-only: pure functions on numbers. No network, no keys, no order. Live behaviour is unchanged by this PR
// (the same code moved here; tests check the numbers).
import { FEEDS } from './health.js';

export const BASIS_TAU_MS = 60_000;      // the perp-spot gap is smoothed over about a minute
export const BASIS_KEEP_MS = 3_600_000;  // and trusted for an hour after it was last updated

// The smoothed gap after one more reading b (= perp / spot - 1) at time at. prev: { v, at } or null.
export function nextBasis(prev, b, at) {
  if (!Number.isFinite(b)) return prev;
  if (!prev) return { v: b, at };
  const w = 1 - Math.exp(-Math.max(0, at - prev.at) / BASIS_TAU_MS);
  return { v: prev.v + w * (b - prev.v), at };
}

// The Binance reference price in USD at `now` (1 USD = 1 USDT, PR #64).
//   perp, spot: { price, at } (at = when it was last heard from, our clock) or null; basis: { v, at } or null.
// Returns { src: 'perp' | 'spot' | 'spot-raw', price, basisBps? } or null when neither is fresh.
export function pickReference({ perp, spot, basis }, now, limits = FEEDS) {
  const fresh = (x, k) => x && x.at != null && now - x.at <= limits[k].staleMs;
  if (fresh(perp, 'perp') && perp.price > 0) return { src: 'perp', price: perp.price };
  if (fresh(spot, 'spot')) {
    if (!(spot.price > 0)) return null;
    if (basis && now - basis.at <= BASIS_KEEP_MS) return { src: 'spot', price: spot.price * (1 + basis.v), basisBps: basis.v * 10_000 };
    return { src: 'spot-raw', price: spot.price };
  }
  return null;
}

const pos = (x) => (x > 0 ? x : null);

// The snapshot the maker reads every tick (maker.js tick()). Missing values are null.
//   reference  the Binance reference (pickReference)
//   apiBid, apiAsk, apiVamp       Paradex API (Pro) book: best prices and the VAMP fair price
//   apiBidSz, apiAskSz            the size (BTC) at those best prices: the most a paper book cross fills (PR #165)
//   apiBid2, apiAsk2              its 2nd-level prices (live only; recorded rows hold only the best prices)
//   retailBid, retailAsk, retailVamp  Paradex Retail book (where RPI orders rest)
export function marketSnapshot({ reference = null, apiBid = null, apiAsk = null, apiBidSz = null, apiAskSz = null, apiBid2 = null, apiAsk2 = null, apiVamp = null, retailBid = null, retailAsk = null, retailVamp = null } = {}) {
  const bid = pos(apiBid), ask = pos(apiAsk), rb = pos(retailBid), ra = pos(retailAsk);
  return {
    reference, apiVamp: pos(apiVamp), apiBid: bid, apiAsk: ask, apiBidSz: bid ? pos(apiBidSz) : null, apiAskSz: ask ? pos(apiAskSz) : null, apiBid2: pos(apiBid2), apiAsk2: pos(apiAsk2),
    apiSpreadBps: bid && ask ? ((ask - bid) / ((ask + bid) / 2)) * 10_000 : null,
    retailBid: rb, retailAsk: ra,
    retailMid: rb && ra ? (rb + ra) / 2 : null, retailVamp: pos(retailVamp),
  };
}

// The quote gate over recorded data: the same limits and the same reason texts as the live gate (health.js
// FeedHealth.gate). paradexAt: when Paradex was last heard from; reference: pickReference's answer; extra: more
// reasons (e.g. the RPI maker's "no Retail book"). Paradex's own state (releases) is not recorded, so it is not here.
export function replayGate({ t, paradexAt, reference, extra = [] }, limits = FEEDS) {
  const reasons = [];
  if (paradexAt == null || t - paradexAt > limits.paradex.staleMs) reasons.push(`${limits.paradex.label} stale`);
  if (!reference) reasons.push('no fresh Binance price (perp and spot both stale)');
  for (const r of extra) if (r) reasons.push(r);
  return { ok: reasons.length === 0, reasons, reference };
}

// Recorded rows repeat the last Binance price even after its feed has stopped (a row has no "heard at" time for
// it). A replay therefore takes one Binance price as stopped when it has not changed for FROZEN_MS WHILE the other
// one kept changing: a quiet market stills both, a dead feed only one. Both stopped at once is taken as a quiet
// market (the replay keeps quoting where live would stop: rare, and a known difference). An approximation: the live
// engine knows within 2 s. UNVERIFIED on recorded hours.
export const FROZEN_MS = 5_000;

// The two Binance prices of a recording, as the reference rule needs them ({ price, at } each).
export class RecordedPrices {
  constructor() { this.perp = { price: null, changedAt: null, seenAt: null }; this.spot = { price: null, changedAt: null, seenAt: null }; }
  update(perp, spot, t) {
    for (const [k, px] of [['perp', perp], ['spot', spot]]) {
      if (!(px > 0)) continue;
      const a = this[k];
      if (px !== a.price) { a.price = px; a.changedAt = t; }
      a.seenAt = t;
    }
  }
  stopped(k, now) {
    const a = this[k], b = this[k === 'perp' ? 'spot' : 'perp'];
    return a.changedAt != null && now - a.changedAt > FROZEN_MS && b.changedAt != null && now - b.changedAt <= FROZEN_MS;
  }
  // { price, at }: at = the last row that carried it, or never when it counts as stopped.
  view(k, now) {
    const a = this[k];
    return a.price == null ? null : { price: a.price, at: this.stopped(k, now) ? -Infinity : a.seenAt };
  }
}
