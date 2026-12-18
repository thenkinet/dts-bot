// place-watch.js (PR #176): are the engine, the pause flag (Control) and the Binance perp relay still in Tokyo, and how
// far is each trading venue from the engine? Thierry (7 Dec 2026): "make sure we have the lowest latency on both, by
// choosing Tokyo, and that this is stable in time"; and the same check for each venue we add.
//
// Where things run = Cloudflare's airport code (colo). Tokyo = NRT. Paradex and Hyperliquid both match in AWS Tokyo.
//   engine, Control  Durable Objects: they normally never move once created. Checked once an hour (one small request
//                    each). Not in Tokyo = WARNING only: moving them is Thierry's decision (/placeprobe shows options).
//   relay            the Binance perp container (dts-probe). It CAN land elsewhere when it restarts (deploy, crash).
//                    Its city arrives in its hello and in its 30 s health note. Not in Tokyo = WARNING, then a
//                    "re-roll": dts-probe restarts it, and the reconnect may land it elsewhere. At most once every
//                    10 min and 3 times in 6 h from here (dts-probe adds its own cap: 6 a day, and never while in Tokyo).
//                    Hyperliquid covers the ~1 s gap of each restart (the backup price).
//   venues           round trip from the engine, best of 3, every 10 minutes (Paradex, Propr) or from Hyperliquid's own
//                    ping/pong every 30 s (free: the ping is sent anyway). A venue slower than its limit 3 checks in a
//                    row = WARNING; back under = INFO. A new venue = one line in VENUES + one way to ping it.
//
// Off the trading path: the checks run from the minute alarm, in the background, never awaited by a quote or an order.
// Cost: ~10 small requests per 10 minutes, on wakeups that happen anyway (no new alarm): well under a cent a month.
export const HOME = 'NRT';
export const COLO_EVERY_MS = 60 * 60_000;      // engine + Control: once an hour (they do not move)
export const VENUE_EVERY_MS = 10 * 60_000;     // Paradex + Propr round trips
export const IN_A_ROW = 3;                     // venue slower than its limit this many checks in a row = WARNING
export const REROLL_GAP_MS = 10 * 60_000;
export const REROLL_MAX = 3;                   // re-rolls asked from here in REROLL_WINDOW_MS
export const REROLL_WINDOW_MS = 6 * 3_600_000;

// Each venue: where its servers are (as far as we know) and the round trip above which we warn (null = shown only).
export const VENUES = {
  paradex: { name: 'Paradex', where: 'AWS Tokyo (ap-northeast-1)', warnMs: 30 },
  // PR #226 (Thierry 18 Dec: "I constantly receive alerts like Hyperliquid but Paradex is fine. Please remove those"):
  // Hyperliquid's 30 s ping/pong jumps by hundreds of ms on HL's side while the engine stays in Tokyo, so it is shown
  // only (/feed, /rtt), never alerted. Paradex keeps its warning: a slow Paradex does mean the engine moved.
  hyperliquid: { name: 'Hyperliquid', where: 'AWS Tokyo (ap-northeast-1)', warnMs: null },
  propr: { name: 'Propr', where: 'behind Cloudflare, likely Europe (unverified; /placeprobe tests Europe and the US)', warnMs: null },
};
export const RELAY_BINANCE_WARN_MS = 20;
// PR #186 (Thierry 8 Dec: "p50, p99 and max over the last hours/days"): every 10-min check also keeps one row of the
// round trips (Paradex, Hyperliquid last and worst ping/pong since the last row, Propr, relay -> Binance perp), 7 days,
// saved in the engine's storage (~40 KB) so a restart keeps them. /rtt turns them into p50 / p99 / max (hourly to R2).
export const RTT_KEY = 'rttHistory';
export const RTT_KEEP_MS = 7 * 86_400_000;
export const RTT_FRESH_MS = 15 * 60_000;        // a value older than this is not this check's: left empty
export const RTT_COLS = ['t', 'paradex', 'hyperliquid', 'hlWorst', 'propr', 'binance'];      // Binance's perp servers are in AWS Tokyo: ~5 ms from an NRT relay

export const coloOf = (s) => /colo=([A-Z]{3})/.exec(String(s || ''))?.[1] ?? (/^[A-Z]{3}$/.test(String(s || '')) ? String(s) : null);

export class PlaceWatch {
  constructor({ alert = null, note = null, reroll = null, now = () => Date.now(), home = HOME } = {}) {
    Object.assign(this, { alert, note, reroll, now, home });
    this.parts = {};      // engine / control / relay: { colo, at, warned, ... }
    this.venues = {};     // id: { ms, best, at, bad, good, warned, err }
    this.rerolls = [];    // times this engine asked for a re-roll
    this.rerollBusy = false;
    this.lastColoAt = 0; this.lastVenueAt = 0;
    this.history = [];    // PR #186: rows [t, paradex, hyperliquid, hlWorst, propr, binance] (ms, null = not measured)
    this.hlWorst = null;  // worst Hyperliquid ping/pong since the last row
  }

  // PR #186: one history row, at the end of each 10-min venue check. Returns the row.
  sample(t = this.now()) {
    const fresh = (v) => (v && v.at != null && t - v.at <= RTT_FRESH_MS ? v : null);
    const num = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x)));
    const relay = this.parts.relay;
    const row = [t, num(fresh(this.venues.paradex)?.best), num(fresh(this.venues.hyperliquid)?.ms), num(this.hlWorst),
      num(fresh(this.venues.propr)?.best), num(relay && relay.rttAt != null && t - relay.rttAt <= RTT_FRESH_MS ? relay.binanceRttMs : null)];
    this.history.push(row);
    this.hlWorst = null;
    this.trimHistory(t);
    return row;
  }
  trimHistory(t = this.now()) {
    const cut = t - RTT_KEEP_MS;
    while (this.history.length && !(this.history[0][0] >= cut)) this.history.shift();
  }
  // Rows saved before a restart go first (older), then those taken since.
  loadHistory(saved, t = this.now()) {
    if (!Array.isArray(saved)) return 0;
    const ok = saved.filter((r) => Array.isArray(r) && Number.isFinite(r[0]));
    const first = this.history[0]?.[0] ?? Infinity;
    this.history = [...ok.filter((r) => r[0] < first), ...this.history];
    this.trimHistory(t);
    return ok.length;
  }

  // Due checks, for the minute alarm: { colo, venues } (true when that check should run now).
  due(t = this.now()) {
    return { colo: t - this.lastColoAt >= COLO_EVERY_MS, venues: t - this.lastVenueAt >= VENUE_EVERY_MS };
  }

  // engine or control: where it runs (Cloudflare trace text or a 3-letter code).
  seeColo(part, where, t = this.now()) {
    const colo = coloOf(where);
    if (part === 'engine' || part === 'control' || part === 'standby') this.lastColoAt = t;
    if (!colo) return;
    const p = (this.parts[part] ||= { warned: false });
    Object.assign(p, { colo, at: t });
    const label = part === 'engine' ? 'The engine' : part === 'standby' ? 'The standby engine' : 'The pause flag (Control)';   // PR #180: + standby
    if (colo !== this.home && !p.warned) {
      p.warned = true;
      this.note?.('place_off', { part, colo });
      this.alert?.('warning', `LOCATION: ${label} runs in ${colo}, not Tokyo (${this.home}). Every Paradex round trip is longer from there. It is not moved automatically: /placeprobe shows where a new one would land, and moving it is your decision.`);
    } else if (colo === this.home && p.warned) {
      p.warned = false;
      this.note?.('place_ok', { part, colo });
      this.alert?.('info', `LOCATION: ${label} is back in Tokyo (${colo}).`);
    }
  }

  // The relay's hello or health note: { slot, where, binanceRttMs? }.
  seeRelay(e, t = this.now()) {
    const colo = coloOf(e.where);
    const p = (this.parts.relay ||= { warned: false });
    if (e.slot) p.slot = e.slot;
    if (e.binanceRttMs != null && Number.isFinite(Number(e.binanceRttMs))) { p.binanceRttMs = Number(e.binanceRttMs); p.rttAt = t; }
    if (!colo) return;
    Object.assign(p, { colo, at: t });
    if (colo === this.home) {
      p.gaveUp = false;
      if (p.warned) {
        p.warned = false;
        this.note?.('place_ok', { part: 'relay', colo, slot: p.slot });
        this.alert?.('info', `LOCATION: the Binance perp relay ${p.slot || ''} is back in Tokyo (${colo})${p.binanceRttMs != null ? `, ${p.binanceRttMs} ms to Binance` : ''}.`);
      }
      return;
    }
    const recent = this.rerolls.filter((x) => t - x < REROLL_WINDOW_MS);
    const canReroll = this.reroll && !this.rerollBusy && recent.length < REROLL_MAX && (!recent.length || t - recent.at(-1) >= REROLL_GAP_MS);
    if (!p.warned) {
      p.warned = true;
      this.note?.('place_off', { part: 'relay', colo, slot: p.slot });
      this.alert?.('warning', `LOCATION: the Binance perp relay ${p.slot || ''} runs in ${colo}, not Tokyo (${this.home}): the perp price arrives later.`
        + (this.reroll ? ` Restarting it to try another place (at most ${REROLL_MAX} tries in ${REROLL_WINDOW_MS / 3_600_000} h, ${REROLL_GAP_MS / 60_000} min apart; Hyperliquid covers the ~1 s gaps).` : ''));
    } else if (!canReroll && this.reroll && recent.length >= REROLL_MAX && !p.gaveUp) {
      p.gaveUp = true;
      this.note?.('relay_stuck', { colo, slot: p.slot, tries: recent.length });
      this.alert?.('warning', `LOCATION: the Binance perp relay is still in ${colo} after ${recent.length} restarts. No more tries for now (next window in under ${REROLL_WINDOW_MS / 3_600_000} h). It still works, a few ms slower.`);
    }
    if (canReroll) this.askReroll(t);
  }

  async askReroll(t = this.now()) {
    this.rerollBusy = true;
    this.rerolls.push(t);
    try {
      const r = await this.reroll(this.parts.relay?.slot);
      this.parts.relay.lastReroll = { at: t, ...r };
      this.note?.('relay_reroll', { slot: this.parts.relay?.slot, ...r });
    } catch (e) {
      this.parts.relay.lastReroll = { at: t, done: false, reason: String(e?.message || e).slice(0, 120) };
    } finally { this.rerollBusy = false; }
  }

  // A venue's round trip: { median|ms, best, err }.
  seeVenue(id, r, t = this.now()) {
    if (id !== 'hyperliquid') this.lastVenueAt = t;
    const v = (this.venues[id] ||= { bad: 0, good: 0, warned: false });
    const ms = r?.median ?? r?.ms ?? null, best = r?.best ?? ms;
    Object.assign(v, { ms, best, at: t, err: r?.err || null });
    if (ms == null) return;
    if (id === 'hyperliquid' && (this.hlWorst == null || ms > this.hlWorst)) this.hlWorst = ms;   // PR #186
    const info = VENUES[id] || { name: id, warnMs: null };
    if (info.warnMs == null) return;
    const slow = best > info.warnMs;
    v.bad = slow ? v.bad + 1 : 0;
    v.good = slow ? 0 : v.good + 1;
    if (!v.warned && v.bad >= IN_A_ROW) {
      v.warned = true;
      this.note?.('venue_slow', { venue: id, ms, best });
      this.alert?.('warning', `LOCATION: ${info.name} is ${best} ms from the engine at best (limit ${info.warnMs} ms, ${IN_A_ROW} checks in a row). Its servers are in ${info.where}. Check where the engine runs (/feed).`);
    } else if (v.warned && v.good >= IN_A_ROW) {
      v.warned = false;
      this.note?.('venue_ok', { venue: id, ms, best });
      this.alert?.('info', `LOCATION: ${info.name} is close again, ${best} ms from the engine.`);
    }
  }

  status() {
    return { home: this.home, parts: this.parts, venues: this.venues, rerolls: this.rerolls.length };
  }
}

// The /feed section, in plain words.
export function describePlaces(s, t = Date.now()) {
  if (!s) return [];
  const ago = (at) => (at == null ? '' : ` (${Math.max(0, Math.round((t - at) / 60_000))} min ago)`);
  const mark = (colo) => (colo == null ? '?' : colo === s.home ? `${colo} ✓ Tokyo` : `${colo} ✗ NOT Tokyo`);
  const ms = (x) => (x == null ? '?' : `${Math.round(x)} ms`);
  const r = s.parts.relay;
  const lines = ['', `Where things run (checked every hour; venues every 10 min; home = Tokyo ${s.home}):`,
    `engine          ${mark(s.parts.engine?.colo)}${ago(s.parts.engine?.at)}`,
    `pause flag      ${mark(s.parts.control?.colo)}${ago(s.parts.control?.at)}`,
    ...(s.parts.standby ? [`standby engine  ${mark(s.parts.standby.colo)}${ago(s.parts.standby.at)}`] : []),
    `perp relay      ${mark(r?.colo)}${r?.slot ? `, slot ${r.slot}` : ''}${r?.binanceRttMs != null ? `, ${ms(r.binanceRttMs)} to Binance` : ''}${s.rerolls ? `, ${s.rerolls} restart(s) asked` : ''}${r?.lastReroll ? ` (last: ${r.lastReroll.done ? 'restarted' : r.lastReroll.reason})` : ''}`,
    'Round trip from the engine (best / typical), and where each venue is:'];
  for (const [id, info] of Object.entries(VENUES)) {
    const v = s.venues[id];
    lines.push(`${info.name.padEnd(16)}${v ? (v.ms == null ? `no answer${v.err ? ` (${v.err})` : ''}` : `${ms(v.best)} / ${ms(v.ms)}${v.warned ? ' ✗ SLOW' : ''}`) : 'not measured yet'}  · ${info.where}`);
  }
  return lines;
}

// PR #186: p50 / p99 / max of the kept round trips, over the last hour, day and week. rows as in PlaceWatch.history.
export const RTT_WINDOWS = [['1 h', 3_600_000], ['24 h', 86_400_000], ['7 d', RTT_KEEP_MS]];
const RTT_NAMES = { paradex: 'Paradex', hyperliquid: 'Hyperliquid', hlWorst: 'HL worst/10min', propr: 'Propr', binance: 'relay->Binance' };
export function rttStats(rows, sinceMs, t = Date.now()) {
  const out = {};
  const recent = (rows || []).filter((r) => r[0] >= t - sinceMs);
  for (let c = 1; c < RTT_COLS.length; c++) {
    const v = recent.map((r) => r[c]).filter((x) => x != null).sort((a, b) => a - b);
    const q = (p) => v[Math.min(v.length - 1, Math.ceil(v.length * p) - 1)];
    out[RTT_COLS[c]] = v.length ? { n: v.length, p50: q(0.5), p99: q(0.99), max: v[v.length - 1] } : { n: 0 };
  }
  return out;
}
export function describeRtt(rows, t = Date.now()) {
  const h = rows || [];
  const fmt = (s) => (s.n ? `${String(s.p50).padStart(5)} ${String(s.p99).padStart(5)} ${String(s.max).padStart(5)} ${String(s.n).padStart(5)}` : '    -     -     -     0');
  const L = ['Round trips from the engine, ms (read-only; one check every 10 min, kept 7 days in the engine).',
    'Paradex and Propr: best of 3 requests. Hyperliquid: its 30 s ping/pong (last, and worst in each 10 min).',
    'relay->Binance: the perp relay container to Binance (its own check, every 5 min).',
    h.length ? `Kept: ${h.length} checks since ${new Date(h[0][0]).toISOString().slice(0, 16).replace('T', ' ')} UTC.` : 'Nothing kept yet: the first row comes at the next 10-min check.'];
  for (const [label, ms] of RTT_WINDOWS) {
    const s = rttStats(h, ms, t);
    L.push('', `Last ${label}        p50   p99   max     n`);
    for (const k of RTT_COLS.slice(1)) L.push(`${RTT_NAMES[k].padEnd(16)}${fmt(s[k])}`);
  }
  L.push('', 'Network round trips only. Data age at arrival (exchange stamp to our clock) is in the archive (trades, bbo: t vs at).');
  return L.join('\n');
}
