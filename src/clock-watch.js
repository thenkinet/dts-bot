// clock-watch.js: how far each venue's clock is from ours, measured once a minute (PR #194).
//
// Thierry (9 Dec 2026): "synchronization between all venue clocks we analyze". Every recorded row has two stamps: the
// venue's own time (t) and our arrival (at, the engine's clock). Comparing venues on `at` is already fair (one clock).
// What a clock gap spoils is "at - t" (the delay) and comparing venues on their own stamps: on 9 Dec the Binance perp
// arrived ~27 ms BEFORE its own stamp, which only a clock gap explains. So once a minute, in the background, we ask
// each venue for its server time the NTP way and keep one row per venue:
//   offsetMs  venue clock minus ours, from the try with the shortest round trip (best of CLOCK_TRIES)
//   errMs     how wrong that can be at most: half that round trip
//   rttMs     that round trip
//   ageMs     median "at - t" of the venue's live best bid/ask over the last ~500 messages (feed.js Age)
//   delayMs   ageMs + offsetMs: the one-way delay venue -> engine, with the clock gap taken out
//   sameStampPct  share of that feed's messages since the last row stamped with exactly the same `at` as the message
//                 before it (any feed). A Worker's clock only moves on I/O, so a burst read in one go shares a stamp;
//                 this says how much of "at" is a burst stamp rather than a true arrival.
// Binance: /fapi/v1/time through the relay (the round trip includes the relay hop, so errMs is larger, ~5-15 ms).
// Paradex: /system/time straight from the engine. Hyperliquid has no server-time call: offset stays empty, its age and
// burst share are still kept (its t is the block time, so its age = block -> us, not a clock gap).
// Never on the trading path: started from the 100 ms tick but never awaited, one run at a time, failures leave a gap.
// Pure (no network imports): the readers are given by recorder.js (clockReaders there), so feed.js can use StampCounter.
export const CLOCK_EVERY_MS = 60_000;
export const CLOCK_TRIES = 3;
export const CLOCK_COLS = ['venue', 't', 'offsetMs', 'errMs', 'rttMs', 'ageMs', 'delayMs', 'sameStampPct'];

const round1 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);

// NTP-style: tries [{ t0, t1, server }] -> the best guess of server clock minus ours, or null.
export function bestOffset(tries) {
  const ok = tries.filter((x) => Number.isFinite(x.server) && x.server > 0 && x.t1 >= x.t0);
  if (!ok.length) return null;
  const b = ok.reduce((a, c) => (c.t1 - c.t0 < a.t1 - a.t0 ? c : a));
  const rtt = b.t1 - b.t0;
  return { offsetMs: round1(b.server - (b.t0 + b.t1) / 2), errMs: round1(rtt / 2), rttMs: rtt };
}

// One venue's server time, CLOCK_TRIES times in a row. read() -> server time in ms (throws or null when it fails).
export async function measure(read, now, tries = CLOCK_TRIES) {
  const out = [];
  for (let i = 0; i < tries; i++) {
    const t0 = now();
    try { const server = Number(await read()); out.push({ t0, t1: now(), server }); } catch { /* a failed try is skipped */ }
  }
  return bestOffset(out);
}

// Counts, per venue, how many messages carried the same arrival stamp as the message just before (feed.js calls see()).
export class StampCounter {
  constructor() { this.last = null; this.c = {}; }
  see(venue, at) {
    const c = (this.c[venue] ||= { n: 0, same: 0 });
    c.n++; if (at === this.last) c.same++;
    this.last = at;
  }
  // The share since the last take, in %, then start again.
  take(venue) {
    const c = this.c[venue];
    if (!c || !c.n) return null;
    const pct = round1((100 * c.same) / c.n);
    this.c[venue] = { n: 0, same: 0 };
    return pct;
  }
}

export class ClockWatch {
  // readers: { venue: async () => server ms }. ages: () => { venue: median age ms }. stamps: StampCounter.
  // keep(row): CLOCK_COLS row for the recording. now: our clock.
  constructor({ readers, ages, stamps, keep, now = () => Date.now(), everyMs = CLOCK_EVERY_MS, venues = ['binance', 'paradex', 'hyperliquid'] }) {
    Object.assign(this, { readers, ages, stamps, keep, now, everyMs, venues });
    this.nextAt = 0; this.busy = false; this.last = {};
  }

  // Called on every tick; starts one background run a minute and returns at once.
  maybeRun(t) {
    if (this.busy || t < this.nextAt) return null;
    this.busy = true; this.nextAt = t + this.everyMs;
    return this.run().catch(() => { /* the next minute tries again */ }).finally(() => { this.busy = false; });
  }

  async run() {
    const ages = this.ages() || {};
    const got = await Promise.all(this.venues.map(async (v) => [v, this.readers[v] ? await measure(this.readers[v], this.now).catch(() => null) : null]));
    const t = this.now();
    for (const [venue, m] of got) {
      const age = round1(ages[venue]), same = this.stamps?.take(venue) ?? null;
      if (!m && age == null) continue;
      const row = [venue, t, m?.offsetMs ?? null, m?.errMs ?? null, m?.rttMs ?? null, age, m && age != null ? round1(age + m.offsetMs) : null, same];
      this.last[venue] = row;
      this.keep(row);
    }
  }
}
