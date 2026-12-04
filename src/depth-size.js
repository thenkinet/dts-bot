// depth-size.js: the 1-hour SIZE TEST for recording Paradex depth "per change". READ-ONLY: it only counts.
//
// Thierry, 4 Dec 2026 (high-fidelity simulation design, architecture/dts-high-fidelity-simulation.pdf): before we
// decide to archive the order book at every change (needed for the "queue position" fill rule), measure on
// one real hour how many changes there are and how big they would be. Nothing here is saved anywhere: the
// counts live in memory and disappear at the next restart (every merge restarts the engine).
//
// For each book (API book, Retail book), after the Feed has applied a message:
//   - msgs: book messages received (Paradex sends the top 15 levels at most every 50 ms)
//   - changes: messages where at least one of the top N levels changed (what we would save), for N = 15 and 5
//   - levels: how many price levels changed (a level with a new size, a new level, or a removed one)
//   - bytes, two ways of writing it as CSV (the archive's format):
//       full  = one line per change with the whole top 15 (t, at, seq, then price,size for every level)
//       delta = one line per changed level (t, at, seq, side, price, size; size 0 = level removed)
//   - gzip: the first SAMPLE_BYTES of each format are kept and compressed on request, to turn raw bytes
//     into the size R2 would really hold.
// It stops counting after MAX_MS (results stay until the next restart), so it costs nothing after that.
// Cost while on: a sort of ~30 levels per book message (~40 a second), a few µs each.

export const DEPTH_SIZE_MAX_MS = 3 * 3_600_000;
export const SAMPLE_BYTES = 512 * 1024;
export const R2_USD_PER_GB_MONTH = 0.015;   // R2 standard storage, checked 4 Dec 2026
export const R2_FREE_GB = 10;

const TOPS = [15, 5];

function topLevels(lob, n) {
  const m = new Map();
  for (const [p, s] of lob.levels('BUY').slice(0, n)) m.set(`B${p}`, s);
  for (const [p, s] of lob.levels('SELL').slice(0, n)) m.set(`S${p}`, s);
  return m;
}

// Levels that differ between two top-N maps: [[key, newSize]] (newSize 0 = removed).
export function changedLevels(prev, next) {
  const out = [];
  for (const [k, s] of next) if (prev.get(k) !== s) out.push([k, s]);
  for (const k of prev.keys()) if (!next.has(k)) out.push([k, 0]);
  return out;
}

class BookCount {
  constructor() {
    this.msgs = 0;
    this.prev = Object.fromEntries(TOPS.map((n) => [n, new Map()]));
    this.top = Object.fromEntries(TOPS.map((n) => [n, { changes: 0, levels: 0, deltaBytes: 0, sample: [], sampleBytes: 0 }]));
    this.fullBytes = 0; this.fullSample = []; this.fullSampleBytes = 0;
  }

  add(lob, at) {
    this.msgs++;
    const head = `${lob.updatedAt ?? ''},${at},${lob.seq ?? ''}`;
    for (const n of TOPS) {
      const next = topLevels(lob, n);
      const diff = changedLevels(this.prev[n], next);
      this.prev[n] = next;
      if (!diff.length) continue;
      const c = this.top[n];
      c.changes++; c.levels += diff.length;
      for (const [k, s] of diff) {
        const line = `${head},${k[0] === 'B' ? 'BUY' : 'SELL'},${k.slice(1)},${s}\n`;
        c.deltaBytes += line.length;
        if (c.sampleBytes < SAMPLE_BYTES) { c.sample.push(line); c.sampleBytes += line.length; }
      }
      if (n === 15) {
        const cells = [];
        for (const [k, s] of next) cells.push(`${k.slice(1)},${s}`);
        const line = `${head},${cells.join(',')}\n`;
        this.fullBytes += line.length;
        if (this.fullSampleBytes < SAMPLE_BYTES) { this.fullSample.push(line); this.fullSampleBytes += line.length; }
      }
    }
  }
}

async function gzipLen(text, gzip) {
  if (!text) return 0;
  return gzip(new TextEncoder().encode(text));
}

// Default gzip: CompressionStream (in Workers and in Node 18+).
async function streamGzip(bytes) {
  const cs = new CompressionStream('gzip');
  const w = cs.writable.getWriter(); w.write(bytes); w.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return buf.byteLength;
}

export class DepthSizer {
  constructor({ maxMs = DEPTH_SIZE_MAX_MS } = {}) {
    this.maxMs = maxMs;
    this.startAt = null; this.lastAt = null; this.done = false;
    this.books = { api: new BookCount(), retail: new BookCount() };
  }

  // After the Feed applied an order_book message. book: 'api' | 'retail'.
  onBook(book, lob, at) {
    if (this.done || !lob || !Number.isFinite(at)) return;
    if (this.startAt == null) this.startAt = at;
    if (at - this.startAt > this.maxMs) { this.done = true; return; }
    this.lastAt = at;
    this.books[book]?.add(lob, at);
  }

  // The gzip samples (at most 6 x 512 KB) stay in memory until the next restart.

  // Everything /depthsize shows. gzip: async (bytes) => compressed length (tests pass their own).
  async measure({ gzip = streamGzip } = {}) {
    const ms = this.startAt != null && this.lastAt != null ? this.lastAt - this.startAt : 0;
    const perDay = (x) => (ms > 0 ? (x * 86_400_000) / ms : 0);
    const out = { minutes: ms / 60_000, done: this.done, books: {} };
    for (const [name, b] of Object.entries(this.books)) {
      const ratio = async (sampleLines, sampleBytes) => (sampleBytes > 0 ? (await gzipLen(sampleLines.join(''), gzip)) / sampleBytes : null);
      const fullRatio = await ratio(b.fullSample, b.fullSampleBytes);
      const r = { msgs: b.msgs, msgsPerSec: ms > 0 ? b.msgs / (ms / 1000) : 0, full: null, tops: {} };
      r.full = { changes: b.top[15].changes, bytes: b.fullBytes, gzRatio: fullRatio, gbPerDayGz: fullRatio == null ? null : (perDay(b.fullBytes) * fullRatio) / 1e9 };
      for (const n of TOPS) {
        const c = b.top[n];
        const dr = await ratio(c.sample, c.sampleBytes);
        r.tops[n] = { changes: c.changes, changesPerSec: ms > 0 ? c.changes / (ms / 1000) : 0, levels: c.levels, bytes: c.deltaBytes, gzRatio: dr, gbPerDayGz: dr == null ? null : (perDay(c.deltaBytes) * dr) / 1e9 };
      }
      out.books[name] = r;
    }
    return out;
  }
}

// R2 cost of keeping `gbPerDay` for one year: what the bill is per month once a year is stored.
export function yearCost(gbPerDay) {
  const gb = gbPerDay * 365;
  return { gb, usdPerMonth: Math.max(0, gb - R2_FREE_GB) * R2_USD_PER_GB_MONTH };
}

const f1 = (x) => (x == null ? '?' : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
const mb = (gb) => (gb == null ? '?' : gb >= 1 ? `${f1(gb)} GB` : `${f1(gb * 1000)} MB`);

// The text for /depthsize (Telegram and the app). Plain words first, details after.
export function describeDepthSize(m) {
  if (!m || !(m.minutes > 0)) return 'Depth size test: starting. The engine counts from its last restart; ask again in an hour.';
  const L = [];
  const mins = Math.round(m.minutes);
  const ready = m.minutes >= 55;
  L.push(`Depth size test (read-only, nothing saved): ${mins} min measured${m.done ? ' (finished, 3 h)' : ''}.`);
  L.push(ready ? 'READY: one hour or more measured. Send this screen to Claude.' : `NOT READY YET: wait until it shows 60 min (about ${Math.max(1, 60 - mins)} min more).`);
  // Headline: the cheapest complete option (both books, top 15 delta) and the top 5 option.
  const tot = (n) => Object.values(m.books).reduce((a, b) => a + (b.tops[n]?.gbPerDayGz ?? 0), 0);
  const fullTot = Object.values(m.books).reduce((a, b) => a + (b.full?.gbPerDayGz ?? 0), 0);
  for (const [label, gb] of [['Top 15 levels, changes only', tot(15)], ['Top 5 levels, changes only', tot(5)], ['Top 15, whole book at each change', fullTot]]) {
    const y = yearCost(gb);
    L.push(`  ${label}: ${mb(gb)} a day compressed; a year = ${mb(y.gb)} = about $${y.usdPerMonth.toFixed(2)} a month in R2`);
  }
  L.push('');
  for (const [name, b] of Object.entries(m.books)) {
    L.push(`${name === 'api' ? 'API (Pro) book' : 'Retail book'}: ${b.msgs} messages (${f1(b.msgsPerSec)}/s)`);
    for (const n of [15, 5]) {
      const t = b.tops[n];
      L.push(`  top ${n}: ${t.changes} changes (${f1(t.changesPerSec)}/s), ${t.levels} levels changed, ${mb(t.bytes / 1e9)} raw, gzip x${t.gzRatio ? f1(1 / t.gzRatio) : '?'} -> ${mb(t.gbPerDayGz)}/day`);
    }
    L.push(`  whole top 15 per change: ${mb(b.full.bytes / 1e9)} raw, gzip x${b.full.gzRatio ? f1(1 / b.full.gzRatio) : '?'} -> ${mb(b.full.gbPerDayGz)}/day`);
  }
  L.push('');
  L.push('Per day = this period scaled to 24 h (quiet and busy hours differ: UNVERIFIED for a full day). R2 $0.015/GB-month, first 10 GB free.');
  return L.join('\n');
}
