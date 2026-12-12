// health.js: is every feed alive? (PR #59, robustness before quoting.)
//
// A feed is STALE when nothing has arrived from it for longer than its limit below. Three things follow:
//   1. The quote gate (gate()): quoting is allowed only with a fresh Paradex book AND a fresh Binance
//      reference (perp, or spot when the perp is down). Step 2's quoting must ask the gate before every
//      quote and pull its quotes when it closes. The gate can only stop or reduce, never add risk.
//   2. The reference price falls back from the Binance perp to Binance spot (Feed.reference), and back.
//   3. One Telegram message when a feed has been stale ALERT_AFTER_MS, one when it is back for
//      RECOVER_AFTER_MS. Nothing in between, so a flapping feed does not spam.
// Read-only: it never places, changes or cancels an order.

// What each feed is, how long it may stay silent, and what it is for.
// quotes = quoting stops without it; reference = one of the Binance prices quoting is checked against;
// info = alert only.
export const FEEDS = {
  // PR #61: Paradex sends book and bbo only when they change, so a quiet market can be still for seconds
  // (overnight 2026-11-30: 3.8 s seen). Alive = ANY message on the connection: the market summary comes
  // about once a second and serves as the heartbeat. An unchanged book on a live connection is valid.
  paradex: { label: 'Paradex connection', staleMs: 3_000, role: 'quotes' },
  perp:    { label: 'Binance perp (relay)', staleMs: 2_000, role: 'reference' },     // ~200 messages/s
  spot:    { label: 'Binance spot', staleMs: 2_000, role: 'reference' },             // bookTicker, many/s
  // PR #167: Hyperliquid BTC perp, the backup when the Binance perp relay is silent. Alive = any market message (best
  // bid/ask, trade or the asset context, which comes several times a second), so a still best price stays valid.
  hl:      { label: 'Hyperliquid perp', staleMs: 3_000, role: 'reference' },
  retail:  { label: 'Paradex Retail connection', staleMs: 5_000, role: 'info' },     // its own market summary as heartbeat (PR #61)
};
// PR #167: the gate's reason when no reference price at all is fresh (also used by /replay, market-view.js).
export const NO_REFERENCE = 'no fresh reference price (Binance perp, Hyperliquid and Binance spot all stale)';
// PR #205 (monte review, "one feed-health gate"): a Paradex API book that looks wrong closes the gate like a stale feed,
// so every resting quote is pulled (maker.js pullAll) and quoting comes back on the first check after it looks right.
//   - one side empty (no bid or no ask) while the connection is alive;
//   - crossed or locked: best bid at or above best ask. Paradex should never publish that; it means a bad message.
// Sequence gaps are not checked: every Paradex book message we take is a full snapshot (snapshot@15@50ms), so a lost
// message is repaired by the next one 50 ms later. Live (recorder.js) and /replay (market-view.js) use the same texts.
export function bookProblem(bid, ask, label = 'Paradex API book') {
  const b = Number(bid), a = Number(ask);
  if (!(b > 0) || !(a > 0)) return `${label} one-sided (${b > 0 ? 'no asks' : a > 0 ? 'no bids' : 'empty'})`;
  if (b >= a) return `${label} crossed (best bid ${b} >= best ask ${a})`;
  return null;
}

export const ALERT_AFTER_MS = 10_000;        // stale this long before Telegram is told (short blips stay quiet)
export const RECOVER_AFTER_MS = 30_000;      // fresh this long before "back" is sent
export const COOLDOWN_MS = 10 * 60_000;      // within 10 min of a "back" for the same feed...
export const REALERT_AFTER_MS = 60_000;      // ...a new alert waits 60 s instead of 10 s
export const START_GRACE_MS = 30_000;        // after a (re)start, feeds get 30 s to connect before any alert
export const WINDOW_ALERT_AFTER_MS = 5 * 60_000;   // PR #61: in Paradex's weekday release window, wait 5 min

const dur = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${(ms / 3_600_000).toFixed(1)} h`);

export class FeedHealth {
  // keys: which feeds this engine runs. lastAt(key): our clock (ms) at that feed's last message, or null.
  // reference(now): { src, price, basisBps } or null. onAlert(text, level): sends one alert (notify.js).
  // PR #61: blockers(now) = more reasons not to quote (Paradex's own state); quiet(now) = true while Paradex
  // says it is in a release (alarms stay silent: paradex-state.js sends its own message); inWindow(now) =
  // true in the usual release window (an alert then waits WINDOW_ALERT_AFTER_MS).
  constructor({ keys, lastAt, reference = () => null, onAlert = null, startedAt = Date.now(), limits = FEEDS,
    blockers = () => [], quiet = () => false, inWindow = () => false }) {
    Object.assign(this, { keys: keys.filter((k) => limits[k]), lastAt, reference, onAlert, startedAt, limits, blockers, quiet, inWindow });
    this.state = Object.fromEntries(this.keys.map((k) => [k, { stale: false, since: null, alerted: false, freshSince: null, backAt: null, episodes: 0 }]));
  }

  // Each feed now: fresh or not, and ms since its last message (null = never heard from).
  check(now) {
    const out = {};
    for (const k of this.keys) {
      const at = this.lastAt(k);
      const sinceMs = at == null ? null : now - at;
      out[k] = { fresh: sinceMs != null && sinceMs <= this.limits[k].staleMs, sinceMs, limitMs: this.limits[k].staleMs };
    }
    return out;
  }

  // May the engine quote right now? { ok, reasons: [...], reference }. Checked on the spot, so it is
  // never late: a feed is out of the gate the moment it passes its limit, not when Telegram is told.
  gate(now) {
    const c = this.check(now), reasons = [];
    for (const k of this.keys) if (this.limits[k].role === 'quotes' && !c[k].fresh) reasons.push(`${this.limits[k].label} stale`);
    const ref = this.reference(now);
    if (!ref) reasons.push(NO_REFERENCE);
    for (const r of this.blockers(now) || []) if (r) reasons.push(r);
    return { ok: reasons.length === 0, reasons, reference: ref };
  }

  // Called every 100 ms: follows each feed and sends at most one Telegram message per call.
  evaluate(now) {
    const c = this.check(now), down = [], back = [];
    const warm = now - this.startedAt >= START_GRACE_MS;
    const quiet = this.quiet(now), windowed = this.inWindow(now);
    for (const k of this.keys) {
      const s = this.state[k], fresh = c[k].fresh;
      if (!fresh) {
        if (!s.stale) { s.stale = true; s.since = c[k].sinceMs == null ? this.startedAt : now - c[k].sinceMs + this.limits[k].staleMs; }
        s.freshSince = null;
        // Paradex says it is in a release: no alarm; the count starts again when the release ends.
        if (quiet && !s.alerted) { s.since = now; continue; }
        let wait = s.backAt != null && now - s.backAt < COOLDOWN_MS ? REALERT_AFTER_MS : ALERT_AFTER_MS;
        if (windowed) wait = Math.max(wait, WINDOW_ALERT_AFTER_MS);
        if (!s.alerted && warm && now - s.since >= wait) { s.alerted = true; s.episodes++; down.push(k); }
      } else {
        if (s.freshSince == null) s.freshSince = now;
        if (s.stale && !s.alerted) { s.stale = false; s.since = null; }              // a short blip: nothing said
        else if (s.alerted && now - s.freshSince >= RECOVER_AFTER_MS) {
          back.push([k, s.freshSince - s.since]);
          Object.assign(s, { stale: false, alerted: false, since: null, backAt: now });
        }
      }
    }
    if (!down.length && !back.length) return null;
    const g = this.gate(now), lines = [];
    for (const k of down) lines.push(`FEED STALE: ${this.limits[k].label}, nothing for ${c[k].sinceMs == null ? 'ever (never connected)' : dur(c[k].sinceMs)} (limit ${dur(this.limits[k].staleMs)}).`);
    for (const [k, ms] of back) lines.push(`FEED BACK: ${this.limits[k].label} is live again (was down about ${dur(Math.max(0, ms))}).`);
    lines.push(describeGate(g));
    const text = lines.join('\n');
    // PR #108 (notify.js): a feed quoting needs (Paradex) going stale is critical, any other stale feed a
    // warning; only "back" lines = info.
    const level = down.some((k) => this.limits[k].role === 'quotes') ? 'critical' : down.length ? 'warning' : 'info';
    if (this.onAlert) Promise.resolve().then(() => this.onAlert(text, level)).catch(() => {});
    return text;
  }

  status(now) {
    const c = this.check(now);
    return { feeds: Object.fromEntries(this.keys.map((k) => [k, { ...c[k], alerted: this.state[k].alerted, episodes: this.state[k].episodes }])), gate: this.gate(now) };
  }
}

const REF = { perp: 'Binance perp', hl: 'Hyperliquid perp + last gap to the Binance perp', spot: 'Binance spot + last perp gap', 'hl-raw': 'Hyperliquid perp (no gap known yet)', 'spot-raw': 'Binance spot (no perp gap known yet)' };
export function describeGate(g) {
  const ref = g.reference ? `reference ${REF[g.reference.src] || g.reference.src}` : 'no reference';
  return g.ok ? `Quoting: allowed, ${ref}.` : `Quoting: BLOCKED (${g.reasons.join('; ')}); resting quotes are pulled until it recovers.`;
}

// The /feed lines: each feed's last message and the gate.
export function describeHealth(h) {
  if (!h) return [];
  const lines = ['Feed health (stale = silent past its limit):'];
  for (const [k, f] of Object.entries(h.feeds)) {
    lines.push(`${f.fresh ? '✅' : '❌'} ${FEEDS[k]?.label || k}: ${f.sinceMs == null ? 'never heard' : `${Math.round(f.sinceMs)} ms ago`} (limit ${dur(f.limitMs)})${f.episodes ? `, ${f.episodes} alert${f.episodes > 1 ? 's' : ''} since start` : ''}`);
  }
  lines.push(describeGate(h.gate));
  return lines;
}
