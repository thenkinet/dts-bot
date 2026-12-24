// index.js: the emergency brake's door. It has no public address: only our own Workers in the same Cloudflare account can
// call it, through a service binding to `Door`. `Door` can start a job and read its state, nothing else.
import { WorkerEntrypoint } from 'cloudflare:workers';

export { Brake } from './brake.js';

const brake = (env) => env.BRAKE_DO.getByName('brake', { locationHint: 'apac-ne' });

export class Door extends WorkerEntrypoint {
  status() { return brake(this.env).status(); }
  look(by) { return brake(this.env).look(by); }
  cancel(by) { return brake(this.env).cancel(by); }
  close(by) { return brake(this.env).close(by); }
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(brake(env).look()); },
  async fetch() { return new Response('not found', { status: 404 }); },
};
