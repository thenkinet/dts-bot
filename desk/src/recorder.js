// recorder.js (desk): the Recorder Durable Object, a copy of the engine's recording, off the trading path.
//
// The engine saves its recording once a minute (100 ms rows, Paradex trades, Binance trades, the paper books'
// quotes, fills and orders, minute summaries). From PR #122 it also hands the same entries to this object, which
// keeps them under the same keys ("h1s:000001796...") for the same time. Readers (the dashboard, /replay, /flow,
// /export, the archive) then read here instead of inside the engine, so they can never hold up quoting.
//
// Read-only for the market: no network, no key, no order. Methods are called over Durable Object RPC.
import { DurableObject } from 'cloudflare:workers';

export const TS_DIGITS = 15;                        // keys end with the time in ms, padded to 15 digits
export const DEFAULT_KEEP_MS = 7 * 86_400_000;      // as the engine (H1_KEEP_DAYS)
export const CLEAN_EVERY_MS = 10 * 60_000;
export const SHORT_KEEP_PREFIXES = ['h1bs:', 'h1bp:'];   // Binance trades: kept a shorter time (as the engine, PR #116)
const MAX_PUT_KEYS = 128;                           // Durable Object storage writes at most 128 keys at once

export const prefixOf = (key) => (typeof key === 'string' && /^h1[a-z]*:\d{15}$/.test(key) ? key.slice(0, -TS_DIGITS) : null);
export const keyAt = (prefix, t) => `${prefix}${String(Math.max(0, Math.floor(t))).padStart(TS_DIGITS, '0')}`;

export class Recorder extends DurableObject {
  // entries: { key: value } exactly as the engine saved them. keep: { keepMs, shortKeepMs } (the engine's settings).
  // Returns how many keys were written. Keys without a time at the end are refused (they are not recording).
  async put(entries, keep = {}) {
    const st = this.ctx.storage;
    const all = Object.entries(entries || {});
    const good = all.filter(([k]) => prefixOf(k));
    for (let i = 0; i < good.length; i += MAX_PUT_KEYS) await st.put(Object.fromEntries(good.slice(i, i + MAX_PUT_KEYS)));
    const prefixes = new Set((await st.get('meta:prefixes')) || []);
    const before = prefixes.size;
    for (const [k] of good) prefixes.add(prefixOf(k));
    const meta = { 'meta:lastPutAt': Date.now(), 'meta:keep': { keepMs: Number(keep.keepMs) || DEFAULT_KEEP_MS, shortKeepMs: Number(keep.shortKeepMs) || null } };
    if (prefixes.size !== before) meta['meta:prefixes'] = [...prefixes].sort();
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
      out.prefixes[p] = { oldest: first ? Number(first.slice(p.length)) : null, newest: last ? Number(last.slice(p.length)) : null };
    }
    return out;
  }

  // Every 10 minutes: drop what is older than the engine keeps, 128 keys at a time per prefix and round.
  async alarm() {
    const st = this.ctx.storage;
    const keep = (await st.get('meta:keep')) || {};
    const now = Date.now();
    let more = false;
    for (const p of (await st.get('meta:prefixes')) || []) {
      const ms = SHORT_KEEP_PREFIXES.includes(p) && keep.shortKeepMs ? keep.shortKeepMs : (keep.keepMs || DEFAULT_KEEP_MS);
      const old = [...(await st.list({ prefix: p, end: keyAt(p, now - ms), limit: MAX_PUT_KEYS })).keys()];
      if (old.length) await st.delete(old);
      if (old.length === MAX_PUT_KEYS) more = true;
    }
    await st.setAlarm(now + (more ? 1000 : CLEAN_EVERY_MS));
  }
}
