// paradex-state.js: is Paradex open for trading? (PR #61.) Read-only: one public GET, no key, no order.
//
// Paradex releases new code every weekday around 04:30 UTC (about 15 min). During a release its state,
// read from GET /v1/system/state, goes  ok -> cancel_only (~2-3 min) -> post_only (~1-2 min) -> ok,
// and can also say "maintenance" (trading unavailable). In cancel_only and post_only, Paradex
// auto-cancels any order more than 5 bp from its External Fair Price (docs, read 2026-11-30:
// https://docs.paradex.trade/docs/trading/maintenance-mode). There is no WebSocket message for it.
//
// What the engine does with it:
//   - anything but "ok": quoting stops (resting quotes pulled), no new order, signals wait;
//   - back to "ok": SETTLE_MS more before quoting resumes, while prices settle;
//   - Telegram: one message when it starts, one when it ends (with how long each state lasted);
//   - the stale-feed alarms (health.js) stay quiet while Paradex says it is not ok.
// A failed read changes nothing (the last known state stays): the feed alarms still guard the engine.

export const STATE_PATH = '/system/state';
export const SETTLE_MS = 60_000;             // after "ok" comes back, wait this long before quoting
export const POLL_MS = 5_000;                // read the state every 5 s...
export const POLL_WINDOW_MS = 1_000;         // ...and every 1 s in the release window
export const WINDOW = { fromMin: 4 * 60 + 15, toMin: 5 * 60 };   // 04:15-05:00 UTC, Monday to Friday
export const UNREAD_MS = 30_000;             // no answer for this long: shown as "unknown" in /feed

// Is t (ms) inside the weekday release window (UTC)?
export function inReleaseWindow(t) {
  const d = new Date(t), day = d.getUTCDay(), min = d.getUTCHours() * 60 + d.getUTCMinutes();
  return day >= 1 && day <= 5 && min >= WINDOW.fromMin && min < WINDOW.toMin;
}

const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
const dur = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

export class ParadexState {
  // read(): resolves to Paradex's status string ("ok", "maintenance", "cancel_only", "post_only").
  // onAlert(text, level): one alert (notify.js, PR #108).
  constructor({ read, now = () => Date.now(), onAlert = null, settleMs = SETTLE_MS, timeoutMs = 2_000 }) {
    Object.assign(this, { read, now, onAlert, settleMs, timeoutMs });
    this.status = null;          // last status read (lower case), null = never read
    this.since = null;           // when that status began (our clock)
    this.okSince = null;         // when "ok" last came back after a non-ok state (null = not settling)
    this.readAt = null;          // last successful read
    this.lastTry = -Infinity; this.busy = false;
    this.episode = null;         // the current release: { from, steps: [[status, at]] }
    this.history = [];           // the last 10 releases: { from, to, steps }
    this.stats = { reads: 0, errors: 0, lastError: null };
  }

  // Called every 100 ms: starts a read when one is due (5 s, or 1 s in the release window).
  maybePoll(t = this.now()) {
    const every = inReleaseWindow(t) || (this.status && this.status !== 'ok') || this.okSince != null ? POLL_WINDOW_MS : POLL_MS;
    if (this.busy || t - this.lastTry < every) return null;
    this.lastTry = t; this.busy = true;
    const timeout = new Promise((_, no) => { this.timer = setTimeout(() => no(new Error('timeout')), this.timeoutMs); });
    return Promise.race([Promise.resolve().then(() => this.read()), timeout])
      .then((s) => this.onStatus(String(s || '').toLowerCase(), this.now()))
      .catch((e) => { this.stats.errors++; this.stats.lastError = String(e.message || e).slice(0, 100); })
      .finally(() => { clearTimeout(this.timer); this.busy = false; });
  }

  // One status read at time t.
  onStatus(s, t) {
    if (!s) throw new Error('empty status');
    this.stats.reads++; this.readAt = t;
    const was = this.status;
    if (s !== was) { this.status = s; this.since = t; }
    if (s !== 'ok') {
      this.okSince = null;
      if (!this.episode) {
        this.episode = { from: t, steps: [[s, t]] };
        this.say(`PARADEX ${s.toUpperCase()} (since ${hhmm(t)} UTC). Quoting stopped and resting quotes pulled; no new orders, signals wait. `
          + `Usual sequence: cancel_only 2-3 min, post_only 1-2 min, then ok. Feed alarms are quiet meanwhile.`, 'warning');
      } else if (s !== was) this.episode.steps.push([s, t]);
    } else if (this.episode && this.okSince == null) {
      this.okSince = t;
    }
    // Settled: "ok" for settleMs after a release. Report it once and close the episode.
    if (this.episode && this.okSince != null && t - this.okSince >= this.settleMs) {
      const e = this.episode, steps = [...e.steps, ['ok', this.okSince]];
      const parts = steps.slice(0, -1).map(([st, at], i) => `${st} ${dur(steps[i + 1][1] - at)}`);
      this.history.push({ from: e.from, to: this.okSince, steps });
      if (this.history.length > 10) this.history.shift();
      this.episode = null; this.okSince = null;
      this.say(`PARADEX OK again since ${hhmm(steps.at(-1)[1])} UTC (${parts.join(', ')}; ${dur(steps.at(-1)[1] - e.from)} in all). `
        + `Settled ${Math.round(this.settleMs / 1000)} s: quoting resumes.`, 'info');
    }
    return this.status;
  }

  // PR #108: level for notify.js (a release = warning: planned, the bot steps aside; settled = info).
  say(text, level) { if (this.onAlert) Promise.resolve().then(() => this.onAlert(text, level)).catch(() => {}); }

  // Why the engine must not quote or place an order now, or null. Never read = no opinion (null).
  blocking(t = this.now()) {
    if (this.status && this.status !== 'ok') return `Paradex ${this.status}`;
    if (this.okSince != null && t - this.okSince < this.settleMs) return `Paradex back to ok, settling (${Math.ceil((this.settleMs - (t - this.okSince)) / 1000)} s left)`;
    return null;
  }

  // In a release (not ok, or settling): the stale-feed alarms stay quiet.
  inRelease(t = this.now()) { return this.blocking(t) != null; }

  view(t = this.now()) {
    const fresh = this.readAt != null && t - this.readAt <= UNREAD_MS;
    return { status: fresh ? this.status : this.status ? `${this.status} (unread for ${Math.round((t - (this.readAt ?? t)) / 1000)} s)` : 'unknown',
      since: this.since, blocking: this.blocking(t), episode: this.episode, last: this.history.at(-1) || null, ...this.stats };
  }
}

// The /feed line.
export function describeState(v) {
  if (!v) return [];
  const last = v.last ? `; last release ${hhmm(v.last.from)}-${hhmm(v.last.to)} UTC (${v.last.steps.slice(0, -1).map(([s]) => s).join(' → ')})` : '';
  return [`Paradex state: ${v.status}${v.blocking ? ` → ${v.blocking}` : ''}${v.errors ? `, ${v.errors} failed reads (${v.lastError})` : ''}${last}`];
}
