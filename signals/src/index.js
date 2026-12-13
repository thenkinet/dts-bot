// dts-signals (PR #210): the Worker of the signals room. No public address (workers_dev = false); the only way in is
// the cron below. Design: architecture/dts-signals-inside-our-system.pdf. It never trades and holds no key.
import { VERSION } from '../../src/version.js';
export { SignalsRoom } from './room.js';

export const ROOM_NAME = 'room';
export const room = (env) => env.ROOM_DO.getByName(ROOM_NAME, { locationHint: 'apac-ne' });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ ok: true, worker: 'dts-signals', version: VERSION, room: await room(env).status() });
    return new Response('dts-signals: nothing here', { status: 404 });
  },
  // Every minute: wake the room if a deploy or a restart stopped it (it keeps itself running in between).
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(room(env).kick());
  },
};
