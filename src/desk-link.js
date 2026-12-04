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
    this.gap = false;   // PR #125: minutes were dropped; the next minute sent tells the desk (it restarts "complete since")
    this.lastOkAt = null; this.lastError = null; this.lastErrorAt = null;
  }

  // Queue one saved minute and start sending in the background. Never throws, never waits.
  send(entries) {
    if (!entries || !Object.keys(entries).length) return;
    this.queue.push(entries);
    while (this.queue.length > this.max) { this.queue.shift(); this.dropped++; this.gap = true; }
    if (!this.flushing) this.flushing = this.flush().finally(() => { this.flushing = null; });
  }

  // Oldest first, one at a time; stops at the first failure (the rest wait for the next minute).
  async flush() {
    while (this.queue.length) {
      try {
        const gap = this.gap;
        await this.call(this.queue[0], gap ? { ...this.keep, gap: true } : this.keep);
        if (gap) this.gap = false;
        this.queue.shift();
        this.sent++; this.lastOkAt = this.now();
      } catch (e) {
        this.failed++; this.lastError = String(e?.message || e).slice(0, 160); this.lastErrorAt = this.now();
        this.log({ event: 'desk.send_failed', error: this.lastError, pending: this.queue.length });
        return;
      }
    }
  }

  // PR #125: true when every saved minute has reached the desk (nothing waiting, nothing being sent).
  idle() { return this.sent > 0 && this.queue.length === 0 && !this.flushing; }

  status() {
    return { sent: this.sent, failed: this.failed, dropped: this.dropped, pending: this.queue.length,
      lastOkAt: this.lastOkAt, lastError: this.lastError, lastErrorAt: this.lastErrorAt };
  }
}

// One /feed line (two with the desk's coverage, PR #125). Times in UTC+1 (Malta), like the dashboard.
export function describeDesk(s, cov = null) {
  if (!s) return 'Desk copy: off (DESK_COPY is not "on" or the DESK_RECORDER binding is missing)';
  const hm = (t) => (t ? new Date(t + 3_600_000).toISOString().slice(11, 16) : '-');
  const err = s.lastError && (!s.lastOkAt || s.lastErrorAt > s.lastOkAt) ? `; last error ${hm(s.lastErrorAt)}: ${s.lastError}` : '';
  const head = `Desk copy (recording sent to dts-desk): ${s.sent} minutes sent, last ${hm(s.lastOkAt)} UTC+1, ${s.pending} waiting${s.dropped ? `, ${s.dropped} dropped (desk down > 1 h)` : ''}${err}`;
  if (!cov?.coverFrom) return head;
  const d = new Date(cov.coverFrom + 3_600_000).toISOString();
  return `${head}\n  complete since ${d.slice(5, 10)} ${d.slice(11, 16)} UTC+1: /replay, /flow, /export and the archive read there for windows after that`;
}
