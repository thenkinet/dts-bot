// recorder.js (desk): the Recorder Durable Object, a copy of the engine's recording, off the trading path.
//
// The engine saves its recording once a minute (100 ms rows, Paradex trades, Binance trades, the paper books'
// quotes, fills and orders, minute summaries). From PR #122 it also hands the same entries to this object, which
// keeps them under the same keys ("h1s:000001796...") for the same time. Readers (the dashboard, /replay, /flow,
// /export, the archive) then read here instead of inside the engine, so they can never hold up quoting.
//
// PR #125: /replay, /flow and /export (and the app's Download buttons) run HERE when this copy holds their whole
// window (job(), coverage()); the engine only sends the answer on. Paper only, like in the engine.
//
// Read-only for the market: no network, no key, no order. Methods are called over Durable Object RPC.
import { DurableObject } from 'cloudflare:workers';
import { runDataJob, minuteReader, DESK_FILE_MAX, deskCovers } from '../../src/data-run.js';
import { chartData, chartReads, parseView } from '../../src/dashboard.js';
import { LiveHub, CHECK_MS, hibernationSockets } from './live-hub.js';
import { bbIncidents, bbBeat, bbAlarm, bbRead, bbOn } from './blackbox-store.js';

export const TS_DIGITS = 15;                        // keys end with the time in ms, padded to 15 digits
export const DEFAULT_KEEP_MS = 7 * 86_400_000;      // as the engine (H1_KEEP_DAYS)
export const CLEAN_EVERY_MS = 10 * 60_000;
export const SHORT_KEEP_PREFIXES = ['h1bs:', 'h1bp:', 'h1pb:', 'h1hb:', 'h1ht:', 'h1x:', 'h1k:'];
// Binance trades (PR #116), venue clocks (h1k:, PR #194) + perp best bid/ask (PR #190), Hyperliquid + venue context (PR #167): kept a shorter time, as the engine
export const PERP_BBO_KEEP_MS = 6 * 3_600_000;        // PR #190: the Binance perp best bid/ask (h1pb:), as the engine (src/recorder.js)
export const DEPTH_KEEP_PREFIXES = ['h1d:', 'h1dr:'];    // order book rows: kept H1_DEPTH_KEEP_HOURS (as the engine, PR #124)
const MAX_PUT_KEYS = 128;                           // Durable Object storage writes at most 128 keys at once

// A recording key: prefix + time (15 digits) + an optional ":n" part (a busy minute split over keys, like the Binance
// trades and the log). PR #125: also the per-account records "h1r:paradex:<time>", and the ":n" parts, which the
// first version refused.
const KEY = /^(h1[a-z]*:(?:[a-z][a-z0-9-]*:)?)(\d{15})(?::\d{1,6})?$/;
export const prefixOf = (key) => (typeof key === 'string' ? KEY.exec(key)?.[1] ?? null : null);
export const timeOf = (key) => (typeof key === 'string' && KEY.test(key) ? Number(KEY.exec(key)[2]) : null);
export const keyAt = (prefix, t) => `${prefix}${String(Math.max(0, Math.floor(t))).padStart(TS_DIGITS, '0')}`;
// How long one prefix is kept (keep: the engine's settings, saved as meta:keep).
export function keepFor(prefix, keep = {}) {
  if (prefix === 'h1pb:') return Math.min(keep.shortKeepMs || PERP_BBO_KEEP_MS, PERP_BBO_KEEP_MS);   // PR #190
  if (SHORT_KEEP_PREFIXES.includes(prefix) && keep.shortKeepMs) return keep.shortKeepMs;
  if (DEPTH_KEEP_PREFIXES.includes(prefix) && keep.depthKeepMs) return keep.depthKeepMs;
  return keep.keepMs || DEFAULT_KEEP_MS;
}

export class Recorder extends DurableObject {
  // entries: { key: value } exactly as the engine saved them. keep: { keepMs, shortKeepMs, depthKeepMs } (the engine's
  // settings) and gap: true when the engine had to drop minutes before this one (desk down > 1 h).
  // Returns how many keys were written. Keys without a time at the end are refused (they are not recording).
  // PR #125: "complete since" (meta:coverFrom): the first minute received, moved forward after a gap. From that
  // minute on this copy holds everything the engine saved, so readers may use it instead of the engine.
  async put(entries, keep = {}) {
    const st = this.ctx.storage;
    const all = Object.entries(entries || {});
    const good = all.filter(([k]) => prefixOf(k));
    for (let i = 0; i < good.length; i += MAX_PUT_KEYS) await st.put(Object.fromEntries(good.slice(i, i + MAX_PUT_KEYS)));
    const prefixes = new Set((await st.get('meta:prefixes')) || []);
    const before = prefixes.size;
    for (const [k] of good) prefixes.add(prefixOf(k));
    const meta = { 'meta:lastPutAt': Date.now(), 'meta:keep': { keepMs: Number(keep.keepMs) || DEFAULT_KEEP_MS, shortKeepMs: Number(keep.shortKeepMs) || null, depthKeepMs: Number(keep.depthKeepMs) || null } };
    if (prefixes.size !== before) meta['meta:prefixes'] = [...prefixes].sort();
    if (good.length) {
      let hi = 0;
      for (const [k] of good) hi = Math.max(hi, timeOf(k));
      // The newest minute in this put: everything before it either came earlier (oldest first) or was dropped (gap).
      const cover = await st.get('meta:coverFrom');
      if (cover == null || keep.gap) meta['meta:coverFrom'] = hi;
      meta['meta:newest'] = Math.max(hi, (await st.get('meta:newest')) || 0);
    }
    await st.put(meta);
    if (!(await st.getAlarm())) await st.setAlarm(Date.now() + CLEAN_EVERY_MS);
    return { written: good.length, refused: all.length - good.length };
  }

  // The same options as Durable Object storage list(); returns [key, value] pairs in key order.
  async list({ prefix, start, end, limit, reverse } = {}) {
    if (!prefix || !prefix.startsWith('h1')) throw new Error('list needs a recording prefix (h1…)');
    const m = await this.ctx.storage.list({ prefix, start, end, limit, reverse });
    return [...m.entries()];
  }

  async get(key) { return prefixOf(key) ? (await this.ctx.storage.get(key)) ?? null : null; }

  // Per prefix: number of keys kept, oldest and newest time. For /desk checks and the switch-over (PR #123).
  async status() {
    const st = this.ctx.storage;
    const prefixes = (await st.get('meta:prefixes')) || [];
    const out = { lastPutAt: (await st.get('meta:lastPutAt')) ?? null, keep: (await st.get('meta:keep')) ?? null, prefixes: {} };
    for (const p of prefixes) {
      const first = [...(await st.list({ prefix: p, limit: 1 })).keys()][0];
      const last = [...(await st.list({ prefix: p, limit: 1, reverse: true })).keys()][0];
      out.prefixes[p] = { oldest: first ? timeOf(first) : null, newest: last ? timeOf(last) : null };
    }
    return out;
  }

  // PR #125: what this copy holds. prefixes: { prefix: time from which it is complete }; newest: the latest
  // minute received. Readers check it with deskCovers() (src/data-run.js) before reading here.
  async coverage(now = Date.now()) {
    const st = this.ctx.storage;
    const cover = await st.get('meta:coverFrom');
    const keep = (await st.get('meta:keep')) || {};
    const out = { coverFrom: cover ?? null, newest: (await st.get('meta:newest')) ?? null, lastPutAt: (await st.get('meta:lastPutAt')) ?? null, prefixes: {} };
    if (cover == null) return out;
    for (const p of (await st.get('meta:prefixes')) || []) out.prefixes[p] = Math.max(cover, now - keepFor(p, keep));
    return out;
  }

  // PR #125: /replay, /flow, /export or one Download file over [from, to), read from this copy. One at a time.
  // kind: 'replay' | 'flow' | 'export' | 'file'; settings: the engine's quoting settings (no secret).
  async job({ kind, fileKind, from, to, settings } = {}) {
    if (this._job) throw new Error('a /replay, /flow or /export is already running in dts-desk');
    if (!['replay', 'flow', 'export', 'file'].includes(kind) || !(to > from)) throw new Error('bad job');
    const readMinutes = minuteReader((o) => this.ctx.storage.list(o));
    this._job = runDataJob({ kind, fileKind, from, to, settings, readMinutes, maxBytes: DESK_FILE_MAX });
    try { return { ...(await this._job), where: 'desk' }; } finally { this._job = null; }
  }

  // PR #128: one dashboard view (chart, candles, orders, tuning screen) read from this copy. a: the page's ask q, and
  // from the engine: now, live (the minute not saved yet, small form), cfg, resting, since. Returns { covered: false }
  // when this copy does not hold the window or the engine's last saved minute has not arrived yet; the Worker then
  // asks the engine as before.
  async chart({ q = {}, now = Date.now(), live = null, cfg = null, resting = [], since = null } = {}) {
    const need = chartReads(q, now);
    const lastSaved = live?.minute != null ? live.minute - 60_000 : null;
    if (!deskCovers(await this.coverage(), need.prefixes, need.from, lastSaved)) return { covered: false };
    const out = await chartData({ list: (o) => this.ctx.storage.list(o), q, now, live, cfg, resting, since });
    return { covered: true, out };
  }

  // PR #128: the live hub (only on the object named "live"). The bot Worker hands over a page's WebSocket here
  // (GET /live?book=, after its own sign-in check); the engine calls frame(). No other request is answered.
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/live') return new Response('not found', { status: 404 });
    if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
    const book = parseView(url.searchParams.get('book'));   // PR #157: a paper book or a strategy slot
    const [client, server] = Object.values(new WebSocketPair());
    this.hub().add(book, server);   // PR #131: held by Cloudflare (hibernation): the object sleeps between frames
    await this.wakeForCheck();
    return new Response(null, { status: 101, webSocket: client });
  }

  // PR #131: the hub, its sockets held by Cloudflare's WebSocket Hibernation (in memory where the runtime has none).
  hub() {
    return (this._hub ||= new LiveHub(this.ctx.getWebSockets ? { sockets: hibernationSockets(this.ctx) } : {}));
  }

  // The page sends nothing that matters. A closing page: finish the close (Cloudflare then forgets the socket).
  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, 'bye'); } catch { /* already closed */ } }
  webSocketError() {}

  async frame(book, msg) { return this.hub().frame(book, msg); }

  // PR #153: the black box (only on the object named "blackbox"; blackbox-store.js). incidents(rows) from the engine
  // and the front door, beat(state) every 30 s from the engine, readIncidents() for /incidents and the app.
  async incidents(rows) { return bbIncidents(this.ctx.storage, rows); }
  async beat(state) { return bbBeat(this.ctx.storage, state); }
  async readIncidents({ since = 0 } = {}) { return bbRead(this.ctx.storage, { since: Number(since) || 0 }); }

  // While pages watch, the alarm comes every CHECK_MS for the hub's staleness check (it replaces a timer, which kept
  // the object awake). Brought forward only, never pushed back past the 10-minute clean-up.
  async wakeForCheck(now = Date.now()) {
    const st = this.ctx.storage;
    const at = await st.getAlarm();
    if (at == null || at > now + CHECK_MS) await st.setAlarm(now + CHECK_MS);
  }

  // Every 10 minutes: drop what is older than the engine keeps, 128 keys at a time per prefix and round.
  // PR #131: the same alarm also runs the live hub's check every CHECK_MS while pages watch; the clean-up keeps its
  // own time (meta:cleanAt), so it still runs every 10 minutes.
  async alarm() {
    const st = this.ctx.storage;
    const now = Date.now();
    // PR #153: the "blackbox" object only watches the heartbeat and cleans its own rows.
    if (await bbOn(st)) { await st.setAlarm(await bbAlarm(st, now)); return; }
    let cleanAt = await st.get('meta:cleanAt');
    if (cleanAt == null || now >= cleanAt - 100) {
      const keep = (await st.get('meta:keep')) || {};
      let more = false;
      for (const p of (await st.get('meta:prefixes')) || []) {
        const ms = keepFor(p, keep);
        const old = [...(await st.list({ prefix: p, end: keyAt(p, now - ms), limit: MAX_PUT_KEYS })).keys()];
        if (old.length) await st.delete(old);
        if (old.length === MAX_PUT_KEYS) more = true;
      }
      cleanAt = now + (more ? 1000 : CLEAN_EVERY_MS);
      await st.put('meta:cleanAt', cleanAt);
    }
    const watching = this.hub().check() > 0;
    await st.setAlarm(watching ? Math.min(cleanAt, now + CHECK_MS) : cleanAt);
  }
}
