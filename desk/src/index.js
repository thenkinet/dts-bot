// dts-desk (PR #121): the Worker for everything off the trading path. Today: the Recorder only.
//   GET /health   which code runs here (no data, no key)
// The engine reaches the Recorder directly over a Durable Object binding (PR #122), not through this page.
import { VERSION } from '../../src/version.js';
export { Recorder } from './recorder.js';

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return Response.json({ ok: true, worker: 'dts-desk', version: VERSION });
    return new Response('dts-desk: nothing here yet', { status: 404 });
  },
};
