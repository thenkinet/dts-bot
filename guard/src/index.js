// index.js: the guard's door. It has no public address: only our own Workers in the same Cloudflare account can call it,
// through a service binding to `Door`.
import { WorkerEntrypoint } from 'cloudflare:workers';

export { Guard } from './guard.js';

const guard = (env) => env.GUARD_DO.getByName('guard', { locationHint: 'apac-ne' });

export class Door extends WorkerEntrypoint {
  ask(question) { return guard(this.env).ask(question); }
  status() { return guard(this.env).status(); }
  pause(by) { return guard(this.env).pause(by); }
  resume(by) { return guard(this.env).resume(by); }
  settle(what, by) { return guard(this.env).settle(what, by); }
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(guard(env).round()); },
  async fetch() { return new Response('not found', { status: 404 }); },
};
