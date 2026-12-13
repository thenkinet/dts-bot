// dts-signals (PR #210): the Worker of the signals room. No public address (workers_dev = false); the only way in is
// the cron below. Design: architecture/dts-signals-inside-our-system.pdf. It never trades and holds no key.
//
// PR #211 (Thierry 13 Dec: "we have a tool to optimize the location, why not apply it here?"): the room is placed in
// Tokyo (colo=NRT), where the engine and the feeds are, the same way as the Amsterdam listener's Tokyo twin (PR #188).
// A Durable Object never moves, so the Worker asks up to SLOTS candidate names (hint apac-ne) where they run, keeps the
// first that lands in Tokyo, and remembers it in the archive (lookups/signals/slot.json). A candidate that is only
// asked "where are you?" starts nothing and goes back to sleep (free). The first room ("room", which landed in Osaka)
// is then retired. If none lands in Tokyo, the first candidate is kept and the search says so. Done once.
import { VERSION } from '../../src/version.js';
export { SignalsRoom } from './room.js';

export const FIRST_NAME = 'room';                       // PR #210's room (landed in KIX, Osaka)
export const SLOTS = [1, 2, 3, 4, 5, 6];
export const WANT_COLO = 'NRT';
export const STATE_KEY = 'lookups/signals/slot.json';
export const slotName = (k) => `room~${k}`;
const stub = (env, name) => env.ROOM_DO.getByName(name, { locationHint: 'apac-ne' });
const inTokyo = (w) => new RegExp(`colo=${WANT_COLO}\\b`).test(w || '');

// The room's name: chosen once, then read from the archive. Never throws (falls back to the first room).
export async function pickRoom(env, now = Date.now()) {
  if (!env.ARCHIVE) return { name: FIRST_NAME };
  let state = await env.ARCHIVE.get(STATE_KEY).then((o) => (o ? o.json() : null)).catch(() => null);
  if (!state?.name) {
    const seen = [];
    for (const k of SLOTS) {
      const w = await stub(env, slotName(k)).whereIs().catch(() => ({}));
      seen.push({ name: slotName(k), where: w.where || null });
      if (inTokyo(w.where)) break;
    }
    const pick = seen.find((x) => inTokyo(x.where)) || seen.find((x) => x.where) || { name: FIRST_NAME, where: null };
    state = { name: pick.name, where: pick.where, tokyo: inTokyo(pick.where), seen, at: now };
    await env.ARCHIVE.put(STATE_KEY, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
  }
  // The first room is closed once the new one is chosen (it would otherwise keep its feeds open and bill).
  if (state.name !== FIRST_NAME && !state.retiredFirst) {
    const r = await stub(env, FIRST_NAME).retire().catch(() => null);
    if (r?.retired) {
      state = { ...state, retiredFirst: now };
      await env.ARCHIVE.put(STATE_KEY, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
    }
  }
  return state;
}

export const room = async (env) => stub(env, (await pickRoom(env)).name);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ ok: true, worker: 'dts-signals', version: VERSION, room: await (await room(env)).status() });
    return new Response('dts-signals: nothing here', { status: 404 });
  },
  // Every minute: wake the room if a deploy or a restart stopped it (it keeps itself running in between).
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(room(env).then((r) => r.kick()));
  },
};
