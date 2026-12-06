// order-budget.js: how many NEW orders an account may send, per Paradex profile (PR #140). PAPER ONLY today; the live
// OMS (build step 8) will use the same counter. Cancels are never counted.
//
// Paradex support (5 Dec 2026): the limits 3 a second, 30 a minute, 500 an hour and 2,000 a day on placing orders
// apply to the RETAIL profile only. Pro orders fall only under the general limit of 800 requests a second per
// account. The rate-limit headers are not a reliable counter, so we count ourselves, over rolling windows (a rolling
// day of at most 2,000 also keeps any calendar day under 2,000). Live, an order answered with the flag INTERACTIVE
// got Retail treatment: the live OMS must count it as Retail.
//
// Pro gets our OWN sanity cap instead (a runaway strategy is stopped long before Paradex's 800 a second).
export const ORDER_LIMITS = {
  pro: [
    { ms: 1_000, max: 20, label: 'a second' },
    { ms: 3_600_000, max: 3_000, label: 'an hour' },
  ],
  retail: [
    { ms: 1_000, max: 3, label: 'a second' },
    { ms: 60_000, max: 30, label: 'a minute' },
    { ms: 3_600_000, max: 500, label: 'an hour' },
    { ms: 86_400_000, max: 2_000, label: 'a day' },
  ],
  // PR #166 (Thierry, 6 Dec: Propr challenge): Propr's API allows 1,200 requests a minute per user, cancels and reads
  // included (github.com/XBorgLabs/propr-docs, docs/api.md, read 6 Dec 2026). We keep new orders well under it, so
  // cancels, position reads and retries always have room.
  propr: [
    { ms: 1_000, max: 5, label: 'a second' },
    { ms: 60_000, max: 300, label: 'a minute' },
  ],
};
export const PROFILE_NOTE = {
  pro: "Pro profile: Paradex only limits 800 requests a second; our own cap",
  retail: "Retail profile: Paradex's limits, counted by us",
  propr: "Propr profile: Propr allows 1,200 requests a minute; our own cap on new orders",
};
export const HOUR_MS = 3_600_000;
// PR #143: Paradex's fees by profile (docs.paradex.trade/trading/trading-fees, read 5 Dec 2026). Pro = paper-oms.js
// defaults (maker 0.5 bp, taker 4.5 bp at tier Pro 0); Retail = 0 and 0.
// PR #156 (Thierry, 6 Dec: "Pro taker fee is 4.5 bp"): the Pro fees we charge on paper, in one place. Paradex's market
// settings (fee_config, shown by the hourly watch) list a lower base rate (taker 2 bp, maker 0): we keep the fee page's.
export const PRO_FEES = { makerFeeBps: 0.5, takerFeeBps: 4.5 };
export const RETAIL_FEES = { makerFeeBps: 0, rpiFeeBps: 0, takerFeeBps: 0 };
// PR #166: Propr's fees. Its API docs (docs/api.md, read 6 Dec 2026) say 0.075% on every fill, maker and taker; its
// rulebook says Hyperliquid's own fees at cost (0.015% maker, 0.045% taker at base tier). UNVERIFIED which applies
// (Thierry asks Propr support): we charge the higher one on paper, so a strategy that wins here wins either way.
export const PROPR_FEES = { makerFeeBps: 7.5, rpiFeeBps: 7.5, takerFeeBps: 7.5 };
// PR #144 (quantpylib review, gap F): Paradex's delays by profile, for the paper exchange (paper-exchange.js). Measured
// from Tokyo by /latencytest (30 Nov 2026; Retail: 8 samples, unverified beyond that): a Pro order rests ~14 ms after it
// is sent and a cancel lands ~11 ms after; a Retail order (and a Retail taker order) waits Paradex's speed bump, ~315 ms
// in all, but a Retail cancel has no bump (~11 ms). Docs say the bump is 300 ms on submit and cancel; we follow what
// we measured.
// PR #166: Propr's delays are NOT measured yet (where api.propr.xyz runs is unknown): 150 ms each way is a cautious guess
// until a read-only ping from the engine measures it. A trend follower barely notices.
export const PROFILE_DELAYS = { pro: { ackMs: 14, cancelMs: 11 }, retail: { ackMs: 315, cancelMs: 11 }, propr: { ackMs: 150, cancelMs: 150 } };

// A paper account on a Paradex profile: Retail gets Retail's fees (0 / 0) and Retail's delays; Pro keeps the paper
// defaults (they are Pro's). Each paper order book has its own paper exchange, so this changes only this account.
// PR #166: Propr gets Propr's fees and (guessed) delays the same way.
const PROFILE_FEES = { retail: RETAIL_FEES, propr: PROPR_FEES };
export function applyProfile(oms, profile) {
  if (!PROFILE_FEES[profile]) return oms;
  if ('takerFeeBps' in oms) Object.assign(oms, PROFILE_FEES[profile]);
  if (oms.exchange) Object.assign(oms.exchange, PROFILE_DELAYS[profile]);
  return oms;
}

export class OrderBudget {
  constructor(profile = 'pro') {
    this.profile = ORDER_LIMITS[profile] ? profile : 'pro';
    this.windows = ORDER_LIMITS[this.profile];
    this.longest = Math.max(...this.windows.map((w) => w.ms));
    this.sent = [];                                   // send times, oldest first, within the longest window
    this.peak = Object.fromEntries(this.windows.map((w) => [w.label, 0]));
    this.held = Object.fromEntries(this.windows.map((w) => [w.label, 0]));
  }

  prune(t) { let i = 0; while (i < this.sent.length && this.sent[i] <= t - this.longest) i++; if (i) this.sent.splice(0, i); }
  // New orders sent in the window of ms ending at t.
  count(t, ms) {
    let lo = 0, hi = this.sent.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.sent[mid] <= t - ms) lo = mid + 1; else hi = mid; }
    return this.sent.length - lo;
  }
  // Would n more new orders at t break a window? Its label ('an hour' ...), or null when they fit.
  full(t, n) {
    if (!(n > 0)) return null;
    this.prune(t);
    for (const w of this.windows) if (this.count(t, w.ms) + n > w.max) { this.held[w.label]++; return w.label; }
    return null;
  }
  add(t) {
    this.sent.push(t);
    for (const w of this.windows) { const c = this.count(t, w.ms); if (c > this.peak[w.label]) this.peak[w.label] = c; }
  }
  lastHour(t) { return this.count(t, HOUR_MS); }
  // "3 a second, 30 a minute, 500 an hour, 2,000 a day"
  describe() { return this.windows.map((w) => `${w.max.toLocaleString('en-US')} ${w.label}`).join(', '); }
  status(t) {
    return { profile: this.profile, limits: this.windows.map((w) => ({ label: w.label, max: w.max, now: this.count(t, w.ms), peak: this.peak[w.label], held: this.held[w.label] })) };
  }
}
