// desk-link.js: the engine's hand-off of its recording to the desk Worker's Recorder (PR #123). Off the trading path.
//
// Once a minute the engine saves its recording (recorder.js -> save). From this PR it also hands the same entries
// to the Recorder in dts-desk (desk/src/recorder.js) over a Durable Object binding. Quoting never waits for it:
// send() only queues and starts a background flush. A minute that could not be sent stays queued (up to 1 h, oldest
// dropped first) and goes with the next one, so a desk deploy or outage loses nothing shorter than 1 h (the engine still keeps its own 7 days).
//
// Read-only for the market: no order, no key. /feed shows one line (describeDesk).

export const DESK_QUEUE_MAX = 60;    // minutes kept in memory while the desk does not answer (1 h, at most ~12 MB)

export class DeskLink {
  // call(entries, keep): sends one minute to the desk (an RPC on the Recorder stub). keep: the engine's retention.
  constructor({ call, keep = {}, now = () => Date.now(), log = () => {}, max = DESK_QUEUE_MAX } = {}) {
    Object.assign(this, { call, keep, now, log, max });
    this.queue = [];
    this.flushing = null;
    this.sent = 0; this.failed = 0; this.dropped = 0;
    this.lastOkAt = null; this.lastError = null; this.lastErrorAt = null;
  }

  // Queue one saved minute and start sending in the background. Never throws, never waits.
  send(entries) {
    if (!entries || !Object.keys(entries).length) return;
    this.queue.push(entries);
    while (this.queue.length > this.max) { this.queue.shift(); this.dropped++; }
    if (!this.flushing) this.flushing = this.flush().finally(() => { this.flushing = null; });
  }

  // Oldest first, one at a time; stops at the first failure (the rest wait for the next minute).
  async flush() {
    while (this.queue.length) {
      try {
        await this.call(this.queue[0], this.keep);
        this.queue.shift();
        this.sent++; this.lastOkAt = this.now();
      } catch (e) {
        this.failed++; this.lastError = String(e?.message || e).slice(0, 160); this.lastErrorAt = this.now();
        this.log({ event: 'desk.send_failed', error: this.lastError, pending: this.queue.length });
        return;
      }
    }
  }

  status() {
    return { sent: this.sent, failed: this.failed, dropped: this.dropped, pending: this.queue.length,
      lastOkAt: this.lastOkAt, lastError: this.lastError, lastErrorAt: this.lastErrorAt };
  }
}

// One /feed line. Times in UTC+1 (Malta), like the dashboard.
export function describeDesk(s) {
  if (!s) return 'Desk copy: off (DESK_COPY is not "on" or the DESK_RECORDER binding is missing)';
  const hm = (t) => (t ? new Date(t + 3_600_000).toISOString().slice(11, 16) : '-');
  const err = s.lastError && (!s.lastOkAt || s.lastErrorAt > s.lastOkAt) ? `; last error ${hm(s.lastErrorAt)}: ${s.lastError}` : '';
  return `Desk copy (recording sent to dts-desk): ${s.sent} minutes sent, last ${hm(s.lastOkAt)} UTC+1, ${s.pending} waiting${s.dropped ? `, ${s.dropped} dropped (desk down > 1 h)` : ''}${err}`;
}
