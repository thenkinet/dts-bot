// logbook.js: the technical log, kept for the archive (PR #122, Thierry: "all the technical logs").
//
// Every line the code already writes with console.log / warn / error (errors, feed drops and reconnects, the
// engine-busy gauge each minute, latency samples, alerts sent, commands run, risk actions, deploys and restarts)
// is also kept here, a minute at a time, and saved with the engine's minute (h1e:<minute>), then copied to the
// archive every hour (dataset "logs"). Cloudflare's own Workers Logs keeps the same lines for 7 days only.
//
// Cheap: one array push per line, no I/O. In the Worker (front door), the lines of one request are handed to the
// engine at the end of the request (shipLogs), never awaited by the answer.
export const LOG_PREFIX = 'h1e:';
export const LOG_COLS = ['t', 'level', 'where', 'event', 'detail'];
const MAX_LINES = 20_000;    // per minute; beyond, counted
const DETAIL_MAX = 2000;     // characters kept per line
const LEVELS = new Set(['critical', 'error', 'warning', 'info']);

// The level of one line: the line's own "level" when it has one, else from the console method and the event name.
export function levelOf(method, fields) {
  const own = String(fields?.level || '').toLowerCase();
  if (LEVELS.has(own)) return own;
  if (method === 'error') return 'error';
  const ev = String(fields?.event || '');
  if (/fail|error|refus|crash|exception|mismatch/i.test(ev)) return 'error';
  if (method === 'warn' || /stale|drop|reconnect|disconnect|clos|halt|breach|retir|kill|flatten|resume|timeout|slow/i.test(ev)) return 'warning';
  return 'info';
}

export class LogBook {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.lines = []; this.dropped = 0;
    this.where = 'worker';
    this.engineHere = false;   // true once the engine runs in this isolate: it saves the lines itself
  }
  add(method, args) {
    if (this.lines.length >= MAX_LINES) { this.dropped++; return; }
    let fields = null, text;
    if (args.length === 1 && typeof args[0] === 'string' && args[0].startsWith('{')) { try { fields = JSON.parse(args[0]); } catch { /* plain text */ } }
    if (!fields && args.length === 1 && args[0] && typeof args[0] === 'object' && !(args[0] instanceof Error)) fields = args[0];
    if (fields) {
      const { event, ...rest } = fields;
      text = JSON.stringify(rest);
      this.lines.push([this.now(), levelOf(method, fields), this.where, String(event ?? 'log').slice(0, 80), text.slice(0, DETAIL_MAX)]);
    } else {
      text = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : safeJson(a))).join(' ');
      this.lines.push([this.now(), levelOf(method, null), this.where, 'text', text.slice(0, DETAIL_MAX)]);
    }
  }
  // Rows handed over by the Worker (already shaped).
  addRows(rows) {
    for (const r of rows || []) {
      if (this.lines.length >= MAX_LINES) { this.dropped++; continue; }
      if (Array.isArray(r) && r.length === LOG_COLS.length) this.lines.push(r.map((v, i) => (i === 0 ? Number(v) : String(v ?? '').slice(0, DETAIL_MAX))));
    }
  }
  drain() {
    const out = { rows: this.lines, dropped: this.dropped };
    this.lines = []; this.dropped = 0;
    return out;
  }
}

const safeJson = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };

// One LogBook per isolate (the engine and the Worker may share one).
export const LOGS = new LogBook();
let captured = false;

// Keep every console line in LOGS as well as printing it. Called once per isolate; later calls only set "where".
export function captureConsole(where) {
  if (where === 'engine') { LOGS.engineHere = true; LOGS.where = 'engine'; }
  if (captured) return;
  captured = true;
  for (const method of ['log', 'warn', 'error']) {
    const orig = console[method].bind(console);
    console[method] = (...args) => {
      orig(...args);
      try { LOGS.add(method, args); } catch { /* the log never breaks the caller */ }
    };
  }
}

// Worker side: hand this request's lines to the engine (it saves them with its minute). Never throws.
export async function shipLogs(send) {
  if (LOGS.engineHere || !LOGS.lines.length) return;
  const { rows } = LOGS.drain();
  try { await send(rows); } catch { /* lost lines stay in Workers Logs (7 days) */ }
}

// One line's detail in words (PR #125): an alert shows its own text; other lines drop the "level" already shown.
export function readable(detail, max = 220) {
  let d = null;
  try { d = JSON.parse(detail); } catch { /* plain text */ }
  if (!d || typeof d !== 'object') return String(detail ?? '').slice(0, max);
  if (typeof d.text === 'string') return d.text.replace(/\s+/g, ' ').slice(0, max);
  const { level, ...rest } = d;
  return Object.entries(rest).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : safeJson(v)}`).join(', ').slice(0, max);
}

// The /logs answer: counts by level over the window, then the latest warnings and errors (newest first).
export function describeLogs(rows, { hours = 1, show = 25 } = {}) {
  const count = { critical: 0, error: 0, warning: 0, info: 0 };
  for (const r of rows) count[r[1]] = (count[r[1]] || 0) + 1;
  const bad = rows.filter((r) => r[1] !== 'info').slice(-show).reverse();
  const hhmm = (t) => new Date(t + 3_600_000).toISOString().slice(11, 19);   // UTC+1
  const lines = [`Technical log, last ${hours} h (times UTC+1)`,
    `${rows.length} lines: ${count.critical} critical, ${count.error} errors, ${count.warning} warnings, ${count.info} info.`];
  if (!bad.length) lines.push('No warning or error.');
  else {
    lines.push('', `Latest ${bad.length} warnings and errors:`);
    for (const r of bad) lines.push(`${hhmm(r[0])} ${r[1] === 'warning' ? '▲' : '●'} ${r[3]}: ${readable(r[4])}`);
  }
  const ev = new Map();
  for (const r of rows) ev.set(r[3], (ev.get(r[3]) || 0) + 1);
  lines.push('', 'Most frequent events:', ...[...ev].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `  ${String(n).padStart(6)}  ${k}`));
  return lines.join('\n');
}
