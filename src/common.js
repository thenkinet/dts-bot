// common.js: small helpers shared by the Worker's front door, the commands and the Durable Objects:
// secret checks, where the engine and the pause flag live, versions, the Paradex clients, page helpers.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { Paradex, BASES } from './paradex-client.js';
import { pingParadex } from './market-watch.js';
import { VERSION } from './version.js';
import { placeLabel } from './reports/feed.js';
import { whereAmI } from './probes.js';
import { venuePings, proprPings } from './slot-search.js';

// ---------- small helpers ----------
export const enc = new TextEncoder();
// Constant-time comparison; false when either side is missing or empty.
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
// Accepts seconds, milliseconds or an ISO string; returns milliseconds or NaN.
export function toMs(ts) {
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === 'string' && /^\d+$/.test(ts)) return toMs(Number(ts));
  return Date.parse(ts);
}
export const MAX_ALERT_AGE_MS = 30_000;

// The engine lives where ENGINE_REGION says (a Cloudflare location hint, e.g. "apac" for Asia,
// close to Paradex). A Durable Object never moves: a new region means a new engine, created empty,
// and the old one retires itself at its next alarm (see Engine.alarm). Change it only when flat.
// ENGINE_SLOT / CONTROL_SLOT (optional) pick one of several objects with the same hint: a location hint
// lands each new object in one of a few data centres, so /placeprobe tries slots and we adopt the best.
export const slot = (v) => (v && /^[0-9]{1,2}$/.test(String(v)) ? `~${v}` : '');
export const engineName = (env) => `${env.MARKET || 'BTC-USD-PERP'}${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.ENGINE_SLOT)}`;
// PR #177 (standby engine): which engine slot leads is kept by the pause flag (Control), so a standby copy in
// another slot can take over when the engine goes silent (cro-do.js), and only ONE engine may ever trade: an
// engine that is not the leader stands down (engine.js) and its order guard refuses. Here, the leader seen last by
// this isolate (null = never read = env.ENGINE_SLOT, the home slot). refreshLeader() reads it at most every 30 s.
export const LEADER_TTL_MS = 30_000;
const LEADER = { slot: null, at: 0 };
export const leaderSlot = (env) => (LEADER.slot != null ? LEADER.slot : env.ENGINE_SLOT);
export const setLeaderCache = (slotValue, at = Date.now()) => { LEADER.slot = slotValue == null ? null : String(slotValue); LEADER.at = at; };
export async function refreshLeader(env, { force = false, now = Date.now() } = {}) {
  if (!env.CONTROL || (!force && LEADER.at && now - LEADER.at < LEADER_TTL_MS)) return leaderSlot(env);
  try {
    const c = await timed(control(env).fetch('https://control/leader').then((r) => r.json()), 5_000, 'pause flag');
    setLeaderCache(c?.leader ?? null, now);
  } catch { /* keep the last known leader; an unreadable flag never moves the engine */ }
  return leaderSlot(env);
}
// The name of the leading engine (the one commands, the dashboard and the watchdog talk to).
export const leaderName = (env) => engineName({ ...env, ENGINE_SLOT: leaderSlot(env) });
export const engineId = (env) => env.ENGINE.idFromName(leaderName(env));
// PR #137: a promise with a time limit. A call to a stuck object would otherwise wait forever (no error, no answer).
export function timed(p, ms, what) {
  let id;
  const limit = new Promise((_, reject) => { id = setTimeout(() => reject(new Error(`${what}: no answer in ${Math.round(ms / 1000)} s`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(id));
}
export const ENGINE_WAIT_MS = 10_000;   // /status, /feed: the engine answers in well under a second when it is fine
// PR #153: the black box's desk object (dts-desk Recorder named "blackbox"), or null when BLACKBOX is off or unbound.
export const blackbox = (env) => (env.BLACKBOX === 'on' && env.DESK_RECORDER ? env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName('blackbox'), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined) : null);
export const engine = (env) => env.ENGINE.get(engineId(env), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);

// The pause flag sits in the engine's region: one per account and region, created there by the hint.
// The first one (before PR #40) was named "account", with no hint, and sat in London.
export const controlName = (env) => `account${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.CONTROL_SLOT)}`;

// One probe answer, from inside a Durable Object.
// PR #180: an engine probe (venues = true) also measures Hyperliquid, Propr, Binance spot and the hop to the perp relay
// (slot-search.js); quick = where only (the Tokyo check of the standby engine).
export async function placeProbe(storage, env, { venues = false, quick = false, far = false } = {}) {
  if (!(await storage.get('probedAt'))) await storage.put('probedAt', Date.now());
  const where = placeLabel(await whereAmI());
  if (quick) return { where };
  if (far) return { where, venues: await proprPings(env).catch(() => ({})) };   // PR #186: Propr only
  const p = await pingParadex(BASES[env.PARADEX_ENV] || BASES.prod, { n: 5, fetchFn: (u, i) => fetch(u, i) }).catch(() => null);
  const v = venues ? await venuePings(env).catch(() => null) : null;
  return { where, rttMin: p?.rttMin ?? null, rttMedian: p?.rttMedian ?? null, ...(v ? { venues: v } : {}) };
}
export const PROBE_HINTS = ['apac-ne', 'apac'];
export const PROBE_SLOTS = [1, 2, 3, 4, 5, 6];   // PR #177: 5 and 6 too, to find a Tokyo slot for the standby engine
// PR #186 (Thierry 8 Dec: "find the best location of Propr", "refine it like we did for Asia"): probes outside Asia
// measure where they land and Propr's round trip only. Europe gets 6 slots per hint (to find the city and the best
// slot, as for Tokyo); the US one each (to confirm Propr is not there). Shown apart, never ranked for the engine.
export const FAR_PROBES = [['weur', [1, 2, 3, 4, 5, 6]], ['eeur', [1, 2, 3, 4, 5, 6]], ['enam', [1]], ['wnam', [1]]];
// Asks probe objects of both kinds (engine, pause flag), for each hint and slot, where they landed.
// The names are the ones the bot would use with ENGINE_REGION = hint and ENGINE_SLOT / CONTROL_SLOT = slot.
export async function placeProbeAll(env) {
  const jobs = [];
  for (const hint of PROBE_HINTS) {
    for (const k of PROBE_SLOTS) {
      const e = { ...env, ENGINE_REGION: hint, ENGINE_SLOT: String(k), CONTROL_SLOT: String(k) };
      jobs.push(env.ENGINE.get(env.ENGINE.idFromName(engineName(e)), { locationHint: hint }).fetch('https://engine/placeprobe')
        .then((r) => r.json()).then((j) => ({ kind: 'engine', hint, slot: k, ...j })).catch((x) => ({ kind: 'engine', hint, slot: k, error: String(x.message || x) })));
      jobs.push(env.CONTROL.get(env.CONTROL.idFromName(controlName(e)), { locationHint: hint }).fetch('https://control/placeprobe')
        .then((r) => r.json()).then((j) => ({ kind: 'pause flag', hint, slot: k, ...j })).catch((x) => ({ kind: 'pause flag', hint, slot: k, error: String(x.message || x) })));
    }
  }
  if (env.PLACE_PROPR !== 'off') {
    for (const [hint, slots] of FAR_PROBES) {
      for (const k of slots) {
        const e = { ...env, ENGINE_REGION: hint, ENGINE_SLOT: String(k) };
        jobs.push(env.ENGINE.get(env.ENGINE.idFromName(engineName(e)), { locationHint: hint }).fetch('https://engine/placeprobe?far=1')
          .then((r) => r.json()).then((j) => ({ kind: 'far', hint, slot: k, ...j })).catch((x) => ({ kind: 'far', hint, slot: k, error: String(x.message || x) })));
      }
    }
  }
  return Promise.all(jobs);
}
export const control = (env) => env.CONTROL.get(env.CONTROL.idFromName(controlName(env)), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
export const controlCall = async (env, path) => (await control(env).fetch(`https://control${path}`)).json();

// ---------- versions ----------
// Which code is running here. CF_VERSION_METADATA (a wrangler binding) is Cloudflare's own version id
// and upload time for the code this copy runs; it is missing in tests and older deploys.
export const versionInfo = (env, extra = {}) => ({
  version: VERSION, cfId: env.CF_VERSION_METADATA?.id || null, cfAt: env.CF_VERSION_METADATA?.timestamp || null, ...extra,
});

// The /version answer. The Worker (routes, Telegram) takes new code at once; the engine, always busy,
// can keep its old code for up to 5 minutes after a deploy (Cloudflare's deferred code updates).
export function describeVersions(worker, eng, now = Date.now()) {
  const id = (v) => (v?.cfId ? ` · Cloudflare ${String(v.cfId).slice(0, 8)}` : '');
  const at = (v) => (v?.cfAt ? `, uploaded ${String(v.cfAt).slice(11, 16)} UTC` : '');
  const mins = (ms) => (ms == null ? '?' : ms < 60_000 ? 'under 1 min' : `${Math.floor(ms / 60_000)} min`);
  const lines = ['Live versions', `Front end (Telegram, routes): ${worker.version}${id(worker)}${at(worker)}`];
  if (!eng || eng.error) {
    lines.push(`Engine: no answer (${eng?.error || 'unknown'})`);
    return lines.join('\n');
  }
  lines.push(`Engine (orders, /feed): ${eng.version}${id(eng)}, running ${mins(now - eng.bornAt)}`
    + (eng.feedUpMs != null ? `, live feed up ${mins(eng.feedUpMs)}` : ''));
  const same = worker.cfId && eng.cfId ? worker.cfId === eng.cfId : worker.version === eng.version;
  lines.push(same ? 'Both run the same code.' : 'The engine still runs the older code: it switches by itself within 5 minutes of a deploy.');
  return lines.join('\n');
}
export const versionsNow = async (env) => describeVersions(versionInfo(env),
  await engine(env).fetch('https://engine/version').then((r) => r.json()).catch((e) => ({ error: String(e.message || e).slice(0, 100) })));

// ---------- Paradex and Telegram ----------
// The kill switch uses its own subkey, so it still works if the engine's key is revoked.
// On prod the Engine refuses to trade without it (missingSettings); here it falls back to the
// engine key rather than refuse to act in an emergency.
export const paradex = (env, { kill = false } = {}) => new Paradex({
  env: env.PARADEX_ENV,
  account: env.PARADEX_ACCOUNT,
  privateKey: (kill && env.PARADEX_KILL_PRIVATE_KEY) || env.PARADEX_PRIVATE_KEY,
  interactive: env.PARADEX_INTERACTIVE === 'true',
});

// PR #68: a Retail (interactive-token) client for "/latencytest retail go". sub: the Retail subaccount's own
// keys (secrets PARADEX_RETAIL_ACCOUNT, PARADEX_RETAIL_PRIVATE_KEY, a trade-only subkey); else the main ones.
// Paradex classes each order by its login token, so the same account can send Retail and Pro orders.
export const retailParadex = (env, sub) => new Paradex({
  env: env.PARADEX_ENV,
  account: sub ? env.PARADEX_RETAIL_ACCOUNT : env.PARADEX_ACCOUNT,
  privateKey: sub ? env.PARADEX_RETAIL_PRIVATE_KEY : env.PARADEX_PRIVATE_KEY,
  interactive: true,
});

export const allowedUsers = (env) => String(env.TELEGRAM_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
// PR #109: the DTS app's store (AppDesk). One object, named 'app'.
export const appStore = (env) => (env.APP ? env.APP.get(env.APP.idFromName('app')) : null);
export const APP_TICKET_KEY = (env) => `app:${env.ADMIN_TOKEN}`;   // live-push tickets for app sign-ins (not Telegram's)
export const telegramLinked = (env) => Boolean(env.TELEGRAM_CHAT_ID) && allowedUsers(env).length > 0;

// Secrets the bot needs, by name. /health reports which are set, never their values.
export const SECRET_NAMES = ['PARADEX_ACCOUNT', 'PARADEX_PRIVATE_KEY', 'TELEGRAM_BOT_TOKEN', 'SIGNAL_SECRET', 'ADMIN_TOKEN'];
export const OPTIONAL_SECRETS = ['PARADEX_KILL_PRIVATE_KEY', 'ALERT_SECRET', 'TICK_SECRET', 'CF_ANALYTICS_TOKEN', 'CF_PROFILE_TOKEN'];   // PR #174: CF_ANALYTICS_TOKEN = read-only analytics; PR #183: CF_PROFILE_TOKEN = read-only Workers Scripts Read (CPU profile of a frozen engine); both optional
export const looksSet = (v) => typeof v === 'string' && v.trim().length > 0 && !/^(later|todo|x|-)$/i.test(v.trim());

export const page = (title, body) => new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#222}input,button{font:inherit;padding:10px;width:100%;box-sizing:border-box;margin:8px 0}button{background:#222;color:#fff;border:0;border-radius:6px}.ok{color:#176b2c}.bad{color:#a61b1b}</style>
</head><body><h1>${title}</h1>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
export const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export const list = (r) => (Array.isArray(r) ? r : r?.results || []);
