// blackbox.js (PR #153): the engine's "black box", a small incident log that survives a freeze. Off the trading path.
//
// 5 Dec 2026: the engine stopped answering for ~45 min and the cause is unknown: its own log lives in its memory and
// is saved once a minute by the engine itself, so a stuck engine saves nothing, and Cloudflare's logs were gone.
// 3 Dec: the Binance perp relay dropped, and the diagnosis lacked the close code, the reconnect times and whether the
// engine itself was late.
//
// So the engine writes the few things that explain an incident, as they happen, OUTSIDE itself: to a separate desk
// object (dts-desk, Recorder named "blackbox", its own thread), which keeps 30 days:
//   - feed connections: drops (close code, reason), failed connects, reconnects (how long down, how many tries, how
//     old the first message was), long quiet spells on an open connection, stale/back alerts
//   - the engine's own lateness: a timer that ran 250 ms+ late (nothing else could run meanwhile); a jump of a
//     minute or more = the engine was frozen or paused
//   - slow requests (a chart ask, an export...) and starts (deploy or Cloudflare restart)
//   - every 30 s a heartbeat with a short state (busy, feeds, requests running). The desk notices when it stops:
//     "engine silent since ..." is written by the desk itself, with the last state the engine sent.
//
// Cheap: note() is one array push; rows go to the desk in one background call every 2 s at most, never awaited by
// anything. A burst of the same event is kept once a minute with a count. Read with /incidents (Telegram) or the
// app's Commands > Look > Black box, which read the desk directly, so they answer even while the engine is stuck.
export const BB_FLUSH_MS = 2_000;        // rows wait at most this long before going to the desk
export const BB_BEAT_MS = 30_000;        // heartbeat to the desk
export const BB_QUEUE_MAX = 500;         // rows kept while the desk does not answer (oldest dropped first)
export const BB_SAME_MS = 60_000;        // the same event (kind + feed) at most once a minute; the rest are counted
export const BB_STALL_MS = 250;          // a timer this late = the engine was stuck on something
export const BB_FREEZE_MS = 60_000;      // ...this late = frozen or paused
export const BB_SLOW_MS = 1_000;         // a request that takes this long
export const BB_QUIET_MS = 5_000;        // a feed connection open but silent this long
export const BB_COLS = ['t', 'level', 'kind', 'where', 'detail'];

const LEVEL = { start: 'warning', drop: 'warning', retry: 'warning', reconnect: 'info', quiet: 'info', stall: 'warning', freeze: 'critical',
  slow: 'warning', feed_alert: 'warning', no_answer: 'critical', answer_again: 'info', silent: 'critical', back: 'warning', error: 'error', relay_busy: 'warning', relay_ok: 'info',
  place_off: 'warning', place_ok: 'info', relay_reroll: 'info', relay_stuck: 'warning', venue_slow: 'warning', venue_ok: 'info' };   // PR #176

// Only these request settings are kept with a slow request (never a token or an id).
const SAFE_PARAMS = ['range', 'tf', 'hours', 'book', 'kind', 'full', 'part', 'from', 'to'];
export function safePath(url) {
  try {
    const u = new URL(url);
    const q = SAFE_PARAMS.filter((k) => u.searchParams.has(k)).map((k) => `${k}=${String(u.searchParams.get(k)).slice(0, 16)}`);
    return `${u.pathname.slice(0, 40)}${q.length ? `?${q.join('&')}` : ''}`;
  } catch { return '?'; }
}

export class BlackBox {
  // send(rows): one call to the desk (Recorder.incidents). beat(state): the heartbeat (Recorder.beat).
  constructor({ send, beat = null, where = 'engine', now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms) } = {}) {
    Object.assign(this, { send, beatFn: beat, where, now, setTimer });
    this.queue = [];
    this.timer = null; this.flushing = false;
    this.same = new Map();    // kind|feed -> { at, extra }
    this.sent = 0; this.failed = 0; this.dropped = 0; this.lastError = null;
  }

  // One incident. Never throws, never waits.
  note(kind, detail = {}, level = LEVEL[kind] || 'info') {
    try {
      const t = this.now(), key = `${kind}|${detail.feed || detail.path || ''}`;
      const s = this.same.get(key);
      if (s && t - s.at < BB_SAME_MS) { s.extra++; return false; }
      const d = { ...detail };
      if (s?.extra) d.more = s.extra;   // how many like it were left out in the minute before
      this.same.set(key, { at: t, extra: 0 });
      if (this.same.size > 200) this.same.clear();
      this.queue.push([t, level, kind, this.where, d]);
      while (this.queue.length > BB_QUEUE_MAX) { this.queue.shift(); this.dropped++; }
      if (!this.timer) this.timer = this.setTimer(() => { this.timer = null; this.flush(); }, BB_FLUSH_MS);
      return true;
    } catch { return false; }
  }

  async flush() {
    if (this.flushing || !this.queue.length) return;
    this.flushing = true;
    const rows = this.queue.splice(0, this.queue.length);
    try { await this.send(rows); this.sent += rows.length; }
    catch (e) {
      this.failed++; this.lastError = String(e?.message || e).slice(0, 120);
      this.queue.unshift(...rows);   // tried again with the next note or heartbeat
      while (this.queue.length > BB_QUEUE_MAX) { this.queue.shift(); this.dropped++; }
    } finally { this.flushing = false; }
  }

  // The heartbeat: a short state, and any rows still waiting. Never throws.
  async beat(state) {
    if (this.queue.length) this.flush();
    if (!this.beatFn) return;
    try { await this.beatFn({ at: this.now(), ...state }); } catch (e) { this.failed++; this.lastError = String(e?.message || e).slice(0, 120); }
  }

  status() { return { sent: this.sent, failed: this.failed, dropped: this.dropped, waiting: this.queue.length, lastError: this.lastError }; }
}

// ---------- reading it back, in plain words (Telegram /incidents, app Commands > Look > Black box) ----------

const hms = (t) => new Date(t + 3_600_000).toISOString().slice(11, 19);           // UTC+1 (Malta)
const dhm = (t) => { const d = new Date(t + 3_600_000).toISOString(); return `${d.slice(8, 10)}/${d.slice(5, 7)} ${d.slice(11, 16)}`; };
export function dur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '?';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}
const feedName = (f) => String(f || 'feed').replace(/^binance /, 'Binance ').replace(/^paradex/, 'Paradex');

// PR #161: the Binance perp relay's last health report, in a few words.
export function relayLine(r) {
  return `perp relay ${r.slot || '?'}: CPU ${r.busy ?? '?'}% busy (share ${r.vcpu ?? '?'} CPU), timer delay ${r.lagMs ?? '?'} ms, ${r.perS ?? '?'} Binance msgs/s`;
}

// The last state the engine sent before it went quiet, in one line.
export function describeState(s) {
  if (!s) return 'no state received';
  const parts = [];
  if (s.busy) parts.push(`engine busy p99 ${s.busy.p99 ?? '?'} ms, worst ${s.busy.max ?? '?'} ms`);
  const feeds = Object.entries(s.feeds || {}).map(([k, f]) => `${feedName(k)} ${f.state === 'open' ? `last message ${dur(f.ago)} before` : f.state}`);
  if (feeds.length) parts.push(feeds.join(', '));
  const run = (s.running || []).map((r) => `${r.path} (running ${dur(r.ms)})`);
  parts.push(run.length ? `requests running: ${run.join(', ')}` : 'no request running');
  if (s.relay) parts.push(relayLine(s.relay));
  return parts.join('; ');
}

// One incident in a sentence.
export function describeIncident(row) {
  const [, , kind, where, d = {}] = row;
  const more = d.more ? ` (+${d.more} more like it in the minute before)` : '';
  const f = feedName(d.feed);
  switch (kind) {
    case 'start':
      return `Engine started, code ${d.version || '?'}: ${d.deploy ? `NEW CODE (deploy, was ${d.prevVersion})` : d.prevVersion ? 'same code, so Cloudflare restarted it (not a deploy)' : 'first start seen'}`
        + `${d.prevUpMs != null ? `; the old copy ran ${dur(d.prevUpMs)}` : ''}`
        + `${d.sinceBeatMs != null ? `; last heartbeat of the old copy ${dur(d.sinceBeatMs)} before` : ''}.`;
    case 'mem': return `Engine memory stores after ${dur(d.upMs)} up: ${(d.top || []).slice(0, 6).map(([p, n, k]) => `${p} ${n}${k === 'text' ? ' chars' : ''}`).join(', ') || 'none big'}; buffers ${d.bufMB ?? '?'} MB (counted in ${d.ms ?? '?'} ms${d.cut ? ', partial' : ''}).`;
    case 'engine_reset': return `Engine replaced by Cloudflare (seen by the CRO)${d.prevUpMs != null ? ` after ${dur(d.prevUpMs)}` : ''}: ${d.error ? `Cloudflare said "${d.error}"` : 'no reason given (the new copy was found at the next check)'}.`;
    case 'drop': return `${f} connection dropped (${d.why}${d.code ? `, close code ${d.code}${CLOSE_CODES[d.code] ? ` = ${CLOSE_CODES[d.code]}` : ''}` : ''}${d.reason ? `, "${d.reason}"` : ''}) after ${dur(d.upMs)} connected; last message ${dur(d.lastMsgAgoMs)} before.${more}`;
    case 'retry': return `${f} could not connect: ${d.why}. Trying again in ${dur(d.waitMs)}.${more}`;
    case 'reconnect': return `${f} back: data again ${dur(d.downMs)} after the drop (${d.tries} ${d.tries === 1 ? 'try' : 'tries'})${d.ageMs != null ? `; first message ${dur(d.ageMs)} old by the exchange's clock` : ''}.${more}`;
    case 'quiet': return `${f} silent ${dur(d.gapMs)} on an open connection, then data again${d.ageMs != null ? ` (${dur(d.ageMs)} old)` : ''}.${more}`;
    case 'stall': return `Engine stuck ${dur(d.lateMs)}: a 50 ms timer ran that late, so market messages waited too.${more}`;
    case 'freeze': return `ENGINE FROZEN or paused ${dur(d.lateMs)} (from ${hms(d.from)}): its own timer did not run in all that time.`;
    case 'slow': return `Slow request ${d.path}: ${dur(d.ms)}${d.status ? `, answer ${d.status}` : ''}.${more}`;
    case 'relay_busy': return `Binance perp relay ${d.slot} STRUGGLING: CPU ${d.busy ?? '?'}% busy, timer delay ${d.lagMs ?? '?'} ms, ${d.perS ?? '?'} msgs/s (two reports in a row).${more}`;
    // PR #176 (place-watch.js): where things run, venue round trips.
    case 'place_off': return `${d.part === 'relay' ? `Binance perp relay ${d.slot || ''}` : d.part} runs in ${d.colo}, NOT Tokyo.${more}`;
    case 'place_ok': return `${d.part === 'relay' ? `Binance perp relay ${d.slot || ''}` : d.part} back in Tokyo (${d.colo}).${more}`;
    case 'relay_reroll': return `Binance perp relay ${d.slot || ''} restart asked (was in ${d.colo || '?'}): ${d.done ? 'restarted' : `not done, ${d.reason || '?'}`}.${more}`;
    case 'relay_stuck': return `Binance perp relay still in ${d.colo} after ${d.tries} restarts: no more tries for now.${more}`;
    case 'venue_slow': return `${d.venue} slow from the engine: ${d.best} ms at best.${more}`;
    case 'venue_ok': return `${d.venue} close again: ${d.best} ms.${more}`;
    case 'relay_ok': return `Binance perp relay ${d.slot} fine again: CPU ${d.busy ?? '?'}% busy, timer delay ${d.lagMs ?? '?'} ms.${more}`;
    case 'feed_alert': return `Feed alert sent: ${String(d.text || '').replace(/\s+/g, ' ').slice(0, 160)}`;
    case 'no_answer': return `ENGINE NOT ANSWERING (seen by the 10-min check from the front door): ${d.error || ''}, for ${d.minutes ?? '?'} min so far.`;
    case 'engine_profile': return d.key ? `CPU profile of the silent engine saved (${d.key}, ${d.bytes} bytes): it names the code that was running.` : d.skipped ? `No CPU profile of the silent engine: ${d.skipped}.` : `CPU profile of the silent engine FAILED: ${d.error || '?'}.`;
    case 'answer_again': return `Engine answering again (the 10-min check), after about ${d.minutes ?? '?'} min.`;
    case 'silent': return `ENGINE SILENT: no heartbeat since ${hms(d.since)} (seen by the desk). Its last state: ${describeState(d.before)}.`;
    case 'back': return `Engine heard again after ${dur(d.silentMs)} silent (${hms(d.from)} to ${hms(d.to)}). ${d.restarted ? (d.deploy ? `It restarted with new code ${d.version}.` : 'It restarted (same code: a Cloudflare restart).') : 'Same copy, NOT restarted: it was stuck and came back by itself.'}`
      + ` Last state before: ${describeState(d.before)}.`;
    // PR #220 (twin-watch.js): the awake standby slot and the pause flag (Control), for "do two slots die together?".
    case 'twin_start': return 'Standby engine slot now awake (read-only, checked every 30 s): its restarts and the pause flag\'s are noted here.';
    case 'twin_restart': return `Standby engine slot restarted${d.deploy ? ` (deploy: new code ${d.version})` : ' by Cloudflare (same code)'}; the old copy ran ${dur(d.prevUpMs)}; its last beat ${dur(d.sinceBeatMs)} before.`;
    case 'control_restart': return `Pause flag (Control) restarted${d.deploy ? ` (deploy: new code ${d.version})` : ' by Cloudflare (same code)'}; the old copy ran ${dur(d.prevUpMs)}; last seen ${dur(d.sinceSeenMs)} before.`;
    default: return `${kind} (${where}): ${JSON.stringify(d).slice(0, 160)}`;
  }
}

const isFreeze = (k) => k === 'silent' || k === 'freeze' || k === 'no_answer';

// The whole answer. r: { rows (oldest first), last: { beatAt, boot, version, snap }, now }.
export function describeIncidents(r, { hours = 24, show = 30 } = {}) {
  const now = r?.now || Date.now();
  const rows = r?.rows || [];
  const L = r?.last;
  const out = [`Black box, last ${hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} h`} (times UTC+1)`];
  if (!L?.beatAt) out.push('Engine: no heartbeat received yet (the black box starts with this code).');
  else {
    const ago = now - L.beatAt;
    out.push(ago <= 75_000
      ? `Engine: alive, last heartbeat ${dur(ago)} ago, code ${L.version || '?'}, this copy up since ${dhm(L.boot)}.`
      : `Engine: SILENT, last heartbeat ${hms(L.beatAt)} (${dur(ago)} ago). Its last state: ${describeState(L.snap)}.`);
    if (ago <= 75_000 && L.snap?.relay) out.push(`Binance ${relayLine(L.snap.relay)} (PR #161, every 30 s).`);
  }
  const n = (f) => rows.filter(f).reduce((a, x) => a + 1 + (x[4]?.more || 0), 0);
  out.push(`In this window: ${n((x) => isFreeze(x[2]))} freezes or silences, ${n((x) => x[2] === 'start')} starts`
    + ` (${n((x) => x[2] === 'start' && x[4]?.deploy)} deploys), ${n((x) => x[2] === 'drop')} feed drops, ${n((x) => x[2] === 'retry')} failed connects,`
    + ` ${n((x) => x[2] === 'stall')} engine stalls, ${n((x) => x[2] === 'slow')} slow requests, ${n((x) => x[2] === 'relay_busy')} relay struggles.`);
  if (!rows.length) { out.push('', 'Nothing recorded: no incident.'); return out.join('\n'); }
  // PR #217 (Gemini review): the 10-min memory rows would push real incidents out of the list: only the newest one shows.
  const lastMem = rows.findLast((x) => x[2] === 'mem');
  const pick = rows.filter((x) => x[2] !== 'mem' || x === lastMem).slice(-show).reverse();
  out.push('', `Newest first${rows.length > show ? ` (${show} of ${rows.length})` : ''}:`);
  let day = null;
  for (const row of pick) {
    const d = dhm(row[0]).slice(0, 5);
    if (d !== day) { day = d; out.push(`-- ${d}`); }
    const mark = row[1] === 'critical' ? '●' : row[1] === 'warning' || row[1] === 'error' ? '▲' : '■';
    out.push(`${hms(row[0])} ${mark} ${describeIncident(row)}`);
  }
  return out.join('\n');
}

// WebSocket close codes in words (RFC 6455 and Cloudflare's).
export const CLOSE_CODES = { 1000: 'normal close', 1001: 'going away (server restart)', 1002: 'protocol error', 1003: 'unsupported data',
  1005: 'no code given', 1006: 'cut without a close (network)', 1007: 'bad data', 1008: 'policy', 1009: 'message too big', 1011: 'server error (upstream closed)',
  1012: 'service restart', 1013: 'try again later', 1014: 'bad gateway' };
