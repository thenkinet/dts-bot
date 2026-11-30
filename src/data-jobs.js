// data-jobs.js: the recorded data, straight from Telegram, with no Terminal and no token to handle (PR #62).
//   /export [hours]  the saved 100 ms rows and Paradex trades as two compressed CSV files in the chat
//   /replay [hours]  step 2's quoting replayed over the saved hours (replay-quotes.js), answered as a table
// Read-only: it reads the engine's own storage and sends messages and files to the owner's chat only.
import { SNAPSHOT_COLS } from './feed.js';
import { TRADE_COLS, tradeLine } from './trades.js';

export const EXPORT_MAX_HOURS = 12;
export const REPLAY_MAX_HOURS = 12;
export const TELEGRAM_FILE_MAX = 49 * 1024 * 1024;   // Telegram bots may send files up to 50 MB
export const SLICE_MS = 10 * 60_000;                  // storage is read 10 minutes at a time

// "/replay 6h", "/replay 6", "/export 90m" -> hours, within [0.1, max]; nothing -> def.
export function parseHours(arg, def, max) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(h|m|min)?\s*$/i.exec(String(arg || ''));
  if (!m) return def;
  const h = /^m/i.test(m[2] || '') ? Number(m[1]) / 60 : Number(m[1]);
  return Math.min(max, Math.max(0.1, h));
}

// The window ending now, on whole minutes (saved minutes are keyed by their start).
export function window(hours, now = Date.now()) {
  const to = now - (now % 60_000) + 60_000;
  return { from: to - Math.round(hours * 60) * 60_000, to };
}

// CSV lines of one saved minute. Rows: mapped onto today's columns (an older minute has fewer: blanks).
export function rowLines(minute, cols = SNAPSHOT_COLS) {
  const idx = cols.map((c) => (minute.cols || []).indexOf(c));
  return (minute.rows || []).map((r) => idx.map((i) => (i < 0 || r[i] == null ? '' : r[i])).join(','));
}
export const tradeLines = (minute) => (minute.rows || []).map(tradeLine);

// One gzip-compressed CSV built a slice at a time, so hours of rows never sit in memory uncompressed.
// readMinutes(kind, from, to) -> saved minutes in [from, to). Returns { bytes, lines, minutes }.
export async function gzipCsv({ kind, readMinutes, from, to, pause = async () => {} }) {
  const enc = new TextEncoder();
  const cs = new CompressionStream('gzip');
  const out = new Response(cs.readable).arrayBuffer();
  const w = cs.writable.getWriter();
  let lines = 0, minutes = 0;
  await w.write(enc.encode(`${kind === 'trades' ? TRADE_COLS.join(',') : SNAPSHOT_COLS.join(',')}\n`));
  for (let a = from; a < to; a += SLICE_MS) {
    const got = await readMinutes(kind, a, Math.min(to, a + SLICE_MS));
    const ls = [];
    for (const m of got) { minutes++; for (const l of kind === 'trades' ? tradeLines(m) : rowLines(m)) ls.push(l); }
    if (ls.length) { lines += ls.length; await w.write(enc.encode(`${ls.join('\n')}\n`)); }
    await pause();
  }
  await w.close();
  return { bytes: new Uint8Array(await out), lines, minutes };
}

// File names like dts-rows_2026-11-30_0500-0700UTC.csv.gz
export function fileName(kind, from, to) {
  const d = (t) => new Date(t).toISOString();
  return `dts-${kind}_${d(from).slice(0, 10)}_${d(from).slice(11, 16).replace(':', '')}-${d(to).slice(11, 16).replace(':', '')}UTC.csv.gz`;
}

export const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
