// busy.js: the "engine busy" gauge. READ-ONLY: it only measures.
//
// A Durable Object does one thing at a time. While it builds a dashboard chart, runs an export or a
// replay slice, a Paradex or Binance message has to wait. This gauge measures that wait the simple way:
// a timer asks to run every TICK_MS; the delay between when it should have run and when it did run is
// how long the engine was busy with something else (the "event-loop delay").
//
// Each minute keeps p50, p99, the worst delay and how many ticks were 20 ms or more late. /feed shows the
// last minute and the worst of the last hour, so a dashboard load or a job can be seen in numbers.
//
// UNVERIFIED on Cloudflare: a Worker's clock only moves between events, so a delay caused by pure
// computing shows up at the next timer, not during it. That is what we want here (the wait a message
// would have seen), but the precision is a few ms at best.

export const BUSY_TICK_MS = 50;
export const BUSY_LATE_MS = 20;
export const BUSY_KEEP_MIN = 60;

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);

export function summariseMinute(minute, delays) {
  const s = [...delays].sort((a, b) => a - b);
  return {
    minute, ticks: s.length,
    p50: pct(s, 0.5), p99: pct(s, 0.99), max: s.length ? s[s.length - 1] : null,
    late: s.filter((d) => d >= BUSY_LATE_MS).length,
  };
}

export class BusyGauge {
  constructor({ tickMs = BUSY_TICK_MS, now = () => Date.now(), every = (f, ms) => setInterval(f, ms), stopEvery = (id) => clearInterval(id), onMinute = null, onStall = null, stallMs = 250 } = {}) {
    Object.assign(this, { tickMs, now, every, stopEvery, onMinute, onStall, stallMs });
    this.timer = null;
    this.last = null;
    this.minute = null;
    this.delays = [];
    this.minutes = [];   // the last BUSY_KEEP_MIN closed minutes, oldest first
  }

  start() {
    if (this.timer != null) return this;
    this.last = this.now();
    this.timer = this.every(() => this.tick(), this.tickMs);
    return this;
  }

  stop() {
    if (this.timer != null) this.stopEvery(this.timer);
    this.timer = null;
  }

  tick(t = this.now()) {
    const delay = Math.max(0, t - this.last - this.tickMs);
    this.last = t;
    const m = Math.floor(t / 60_000) * 60_000;
    if (this.minute != null && m !== this.minute) this.close();
    this.minute = m;
    this.delays.push(delay);
    // PR #153 (black box): one very late timer = the engine was stuck (or frozen) that long. From when, and how long.
    if (this.onStall && delay >= this.stallMs) { try { this.onStall(delay, t - delay - this.tickMs, t); } catch { /* the gauge never breaks the engine */ } }
  }

  close() {
    if (this.minute == null || !this.delays.length) return;
    const row = summariseMinute(this.minute, this.delays);
    this.minutes.push(row);
    if (this.minutes.length > BUSY_KEEP_MIN) this.minutes.shift();
    this.delays = [];
    try { this.onMinute?.(row); } catch { /* the gauge never breaks the engine */ }
  }

  status() {
    const cur = this.delays.length ? summariseMinute(this.minute, this.delays) : null;
    const last = this.minutes.length ? this.minutes[this.minutes.length - 1] : cur;
    const hour = this.minutes;
    const worst = hour.length ? hour.reduce((a, r) => (r.max > a.max ? r : a)) : null;
    return {
      tickMs: this.tickMs,
      lastMinute: last,
      hour: hour.length ? {
        minutes: hour.length,
        p99Max: Math.max(...hour.map((r) => r.p99 ?? 0)),
        max: worst.max, maxAt: worst.minute,
        late: hour.reduce((a, r) => a + r.late, 0),
        ticks: hour.reduce((a, r) => a + r.ticks, 0),
      } : null,
    };
  }
}

// One /feed line. tz offset +1 h (Malta), like the dashboard.
export function describeBusy(s) {
  if (!s || !s.lastMinute) return 'Engine busy: measuring (first minute)';
  const L = s.lastMinute;
  const hm = (t) => new Date(t + 3_600_000).toISOString().slice(11, 16);
  const head = `Engine busy (event-loop delay, ${s.tickMs} ms timer): last minute p50 ${L.p50} ms, p99 ${L.p99} ms, max ${L.max} ms, ${L.late} ticks ≥${BUSY_LATE_MS} ms late`;
  if (!s.hour) return head;
  const H = s.hour;
  return `${head}\n  last ${H.minutes} min: worst p99 ${H.p99Max} ms, worst single ${H.max} ms at ${hm(H.maxAt)} UTC+1, ${H.late} of ${H.ticks} ticks ≥${BUSY_LATE_MS} ms late`;
}
