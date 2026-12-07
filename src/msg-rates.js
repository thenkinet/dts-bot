// msg-rates.js (PR #172, cost): how many messages each feed connection sends the engine, per second.
//
// Why: Cloudflare bills a Durable Object for the WebSocket messages it RECEIVES, 20 messages = 1 request,
// $0.15 per million requests (first 1M a month included; pricing page read 5 Dec 2026). On the 7 Dec bill this
// line was ~$0.60 a day (~$18 a month), the biggest one. This shows which feed it comes from, so the right one
// gets trimmed. Off the trading path: it only reads the counters the sockets already keep, once a minute.
//
// A message relayed through the small relay box (probe/src/small-box.js) is also received once by that box's own
// Durable Object (it accepts both ends), so a relay message may be billed twice: shown as "x2 if the box counts".

export const SAMPLE_MS = 60_000;          // one sample a minute
export const KEEP = 61;                   // an hour of samples
export const PER_REQUEST = 20;            // WebSocket messages per billed request
export const USD_PER_M_REQ = 0.15;
const MONTH_S = 30 * 86_400;

// $ a month for a steady rate of messages a second into one Durable Object.
export const usdPerMonth = (perS) => (perS * MONTH_S / PER_REQUEST / 1e6) * USD_PER_M_REQ;

export class MsgRates {
  constructor() { this.samples = []; this.lastAt = null; }

  // counts: { name: messages so far }. Called often (every tick); samples only once a minute.
  maybeSample(t, counts) {
    if (this.lastAt != null && t - this.lastAt < SAMPLE_MS) return false;
    this.lastAt = t;
    this.samples.push({ t, counts: { ...counts } });
    if (this.samples.length > KEEP) this.samples.shift();
    return true;
  }

  // Messages a second per feed over the last hour (or what we have, at least one minute), newest sample = now.
  // A counter that went down (socket replaced) restarts from 0 for that feed.
  rates() {
    const s = this.samples;
    if (s.length < 2) return null;
    const a = s[0], b = s[s.length - 1], sec = (b.t - a.t) / 1000;
    if (!(sec > 0)) return null;
    const feeds = {};
    let total = 0;
    for (const [name, nb] of Object.entries(b.counts)) {
      const na = a.counts[name];
      const n = na != null && nb >= na ? nb - na : nb;
      const perS = n / sec;
      feeds[name] = { perS: Math.round(perS * 10) / 10, usdMonth: Math.round(usdPerMonth(perS) * 100) / 100 };
      total += perS;
    }
    return { minutes: Math.round(sec / 60), feeds, totalPerS: Math.round(total * 10) / 10, usdMonth: Math.round(usdPerMonth(total) * 100) / 100 };
  }
}

// /feed lines, biggest feed first.
export function describeRates(r) {
  if (!r) return ['Messages into the engine: counting (shows after 2 minutes)'];
  const rows = Object.entries(r.feeds).sort((x, y) => y[1].perS - x[1].perS)
    .map(([name, f]) => `  ${name}: ${f.perS}/s ≈ $${f.usdMonth.toFixed(2)}/month${/perp/.test(name) ? ' (x2 if the relay box counts too)' : ''}`);
  return [`Messages into the engine, last ${r.minutes} min: ${r.totalPerS}/s ≈ $${r.usdMonth.toFixed(2)}/month (Cloudflare: 20 messages = 1 request, $0.15 per million)`, ...rows];
}
