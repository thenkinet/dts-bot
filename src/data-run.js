// data-run.js: the heavy part of /replay, /flow and /export (and the app's Download buttons), in one place (PR #125).
//
// The same code runs in two places:
//   - in the desk Worker's Recorder (desk/src/recorder.js), when the desk holds the whole window: the engine's
//     thread does none of the computing (design: architecture/dts-worker-split-and-module-review.pdf, step 5);
//   - in the engine, as before, when the desk does not hold the window yet (its copy started on 4 Dec 2026).
// It only reads saved minutes and returns text or files; who sends them (Telegram, the app) stays in the engine.
// Read-only, paper only: no network, no key, no order.
import { gzipCsv } from './data-jobs.js';
import { replayStored, replayVariants, describeReplay, QuoteReplay, rowsToEvents, tradesToEvents } from './replay-quotes.js';
import { flowStored, makerFlowVariants, describeFlow } from './flow.js';
import { runningSlots } from './slots.js';

// Saved-minute prefixes the jobs read (the same as recorder.js H1_SNAP_PREFIX and H1_TRADE_PREFIX; a test checks).
export const ROWS_PREFIX = 'h1s:';
export const TRADES_PREFIX = 'h1t:';
export const DEPTH_PREFIX = 'h1d:';          // depth-rec.js H1_DEPTH_PREFIX (a test checks)
export const DEPTH_RETAIL_PREFIX = 'h1dr:';  // depth-rec.js H1_DEPTH_RETAIL_PREFIX
export const JOB_PREFIXES = [ROWS_PREFIX, TRADES_PREFIX];
export const DESK_FILE_MAX = 30 * 1024 * 1024;   // a file handed back from the desk (Durable Object calls carry at most 32 MB)

// The wrangler.toml settings the replay and the flow study use (never a secret): the desk has none of its own.
const SETTING = /^(QUOTE_|QUOTING$|FLOW_|MAX_POSITION$|ORDER_SIZE$|MARKET$|SLOT_|MAX_DAILY_LOSS$|CRO_PLAN$)/;   // PR #133: SLOT_ = which strategy slots run; PR #163: the CRO's plan and the daily loss
const SECRETISH = /KEY|TOKEN|SECRET|ACCOUNT|PASSWORD|CHAT|USER_ID/;
export function jobSettings(env) {
  const out = {};
  for (const k of Object.keys(env || {}).sort()) if (SETTING.test(k) && !SECRETISH.test(k) && typeof env[k] === 'string') out[k] = env[k];
  return out;
}

// PR #191: /replay and /flow get Paradex's RPI maker fee as the engine last read it (market-spec.js). Charged only when
// not below QUOTE_RPI_FEE_BPS (the floor until a real RPI fill shows our rate); either way the reports show it.
export function withLiveRpiFee(settings, spec) {
  const bps = spec?.rpiFeeBps;
  if (!Number.isFinite(bps)) return settings;
  const floor = Number(settings.QUOTE_RPI_FEE_BPS);
  const out = { ...settings, QUOTE_RPI_FEE_PARADEX: String(bps) };
  if (!Number.isFinite(floor) || bps >= floor) Object.assign(out, { QUOTE_RPI_FEE_BPS: String(bps), QUOTE_RPI_FEE_FROM: 'paradex' });
  return out;
}

const keyAt = (prefix, t) => `${prefix}${String(Math.max(0, Math.floor(t))).padStart(15, '0')}`;
// readMinutes(kind, a, b) on a storage-like list() ({ prefix, start, end } -> Map, or [key, value] pairs).
export function minuteReader(list) {
  return async (kind, a, b) => {
    // PR #150: + Paradex's recorded book (depth-rec.js: h1d: Pro/API, h1dr: Retail), read by /replay.
    const prefix = kind === 'trades' ? TRADES_PREFIX : kind === 'depth' ? DEPTH_PREFIX : kind === 'depthRetail' ? DEPTH_RETAIL_PREFIX : ROWS_PREFIX;
    const got = await list({ prefix, start: keyAt(prefix, a), end: keyAt(prefix, b) });
    return got instanceof Map ? [...got.values()] : got.map(([, v]) => v);
  };
}

// kind: 'replay' | 'flow' -> { text }; 'export' -> { files: [{ kind, bytes, lines, minutes }] } (rows and trades);
// 'file' -> one file of fileKind. settings: jobSettings(env). maxBytes: a bigger file comes back without its bytes
// (tooBig: true, its size only), so the caller can say "ask for fewer hours".
export async function runDataJob({ kind, fileKind = 'rows', from, to, settings = {}, readMinutes, pause = () => new Promise((r) => setTimeout(r, 0)), now = () => Date.now(), maxBytes = Infinity }) {
  const started = now();
  const secs = () => `Computed in ${Math.round((now() - started) / 1000)} s.`;
  if (kind === 'flow') {
    const out = await flowStored({ readMinutes, from, to, env: settings, makerVariants: makerFlowVariants(settings), QuoteReplay, rowsToEvents, tradesToEvents, pause });
    return { text: `${describeFlow(out)}\n${secs()}` };
  }
  if (kind === 'replay') {
    const out = await replayStored({ readMinutes, from, to, variants: replayVariants(settings), slots: runningSlots(settings, { drills: true }), env: settings, pause });   // PR #133: + the strategy slots; step 3: + the drill (/replay ... SLOT_BAD=on)
    return { text: `${describeReplay(out)}\n${secs()}` };
  }
  const kinds = kind === 'file' ? [fileKind === 'trades' ? 'trades' : 'rows'] : ['rows', 'trades'];
  const files = [];
  for (const k of kinds) {
    const f = await gzipCsv({ kind: k, readMinutes, from, to, pause });
    files.push(f.bytes.length > maxBytes ? { kind: k, lines: f.lines, minutes: f.minutes, size: f.bytes.length, tooBig: true } : { kind: k, ...f, size: f.bytes.length });
  }
  return { files };
}

// Does the desk's copy hold [from, to) of every prefix? cov: the Recorder's coverage(). to = null: up to the last
// minute the engine saved (the caller checks that nothing is still waiting to be sent).
export function deskCovers(cov, prefixes, from, to = null) {
  if (!cov || !cov.prefixes) return false;
  for (const p of prefixes) {
    const since = cov.prefixes[p];
    if (since == null || since > from) return false;
  }
  return to == null || (cov.newest != null && cov.newest >= to);
}
