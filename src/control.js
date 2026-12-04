// control.js: the Control Durable Object, the pause (halt) flag read before every order.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { DurableObject } from 'cloudflare:workers';
import { placeProbe } from './common.js';
import { whereAmI } from './probes.js';

// ---------- Durable Objects ----------
// One Control object per account: the persistent HALT flag. Any engine must read
// it before EVERY order, and a halted engine places nothing until /resume.
// It lives next to the engine (same ENGINE_REGION hint), so that read is short. A new Control object
// starts HALTED: moving to a new region never lets the bot trade without a /resume.
export class Control extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    // /placeprobe (read-only): where this object was placed and its round trip to Paradex. It writes one
    // marker so the placement sticks if this name is adopted later; no alarm, no flag, no order.
    if (url.pathname === '/placeprobe') return Response.json(await placeProbe(this.ctx.storage, this.env));
    if (!(await this.ctx.storage.get('createdAt'))) {
      await this.ctx.storage.put({ createdAt: Date.now(), halted: { at: Date.now(), by: 'new pause flag (starts paused)' } });
    }
    // Read-only: which Cloudflare data centre this object lives in (it never moves), for /feed.
    if (url.pathname === '/where') return Response.json({ where: await whereAmI() });
    if (url.pathname === '/halt') {
      if (!(await this.ctx.storage.get('halted'))) await this.ctx.storage.put('halted', { at: Date.now(), by: url.searchParams.get('by') || 'telegram' });
      // Every halt request is counted, even when already paused: a running /latencytest stops on it.
      await this.ctx.storage.put('lastHaltAt', Date.now());
    }
    if (url.pathname === '/resume') await this.ctx.storage.delete('halted');
    return Response.json({ halted: (await this.ctx.storage.get('halted')) || null, lastHaltAt: (await this.ctx.storage.get('lastHaltAt')) || 0 });
  }
}
