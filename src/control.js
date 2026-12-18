// control.js: the Control Durable Object, the pause (halt) flag read before every order.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { DurableObject } from 'cloudflare:workers';
import { placeProbe } from './common.js';
import { whereAmI } from './probes.js';
import { VERSION } from './version.js';

// ---------- Durable Objects ----------
// One Control object per account: the persistent HALT flag. Any engine must read
// it before EVERY order, and a halted engine places nothing until /resume.
// It lives next to the engine (same ENGINE_REGION hint), so that read is short. A new Control object
// starts HALTED: moving to a new region never lets the bot trade without a /resume.
export class Control extends DurableObject {
  // PR #220: when this copy of the pause flag started (a change = Cloudflare restarted it), read by the awake standby.
  boot = Date.now();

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
    // PR #177: which engine slot leads (null = the home slot, ENGINE_SLOT). A change of leader always pauses the
    // bot too, so a standby never starts trading by itself: Thierry checks and sends /resume.
    if (url.pathname === '/leader' && url.searchParams.has('to')) {
      const to = url.searchParams.get('to');
      if (!/^(home|[0-9]{1,2})$/.test(to)) return Response.json({ error: 'to = home or a slot number' }, { status: 400 });
      const prev = (await this.ctx.storage.get('leader')) || null;
      const next = to === 'home' ? null : to;
      const epoch = ((await this.ctx.storage.get('leaderEpoch')) || 0) + 1;
      await this.ctx.storage.put({ leaderEpoch: epoch, leaderSince: Date.now(), leaderBy: url.searchParams.get('by') || 'telegram', lastHaltAt: Date.now() });
      if (next == null) await this.ctx.storage.delete('leader'); else await this.ctx.storage.put('leader', next);
      if (!(await this.ctx.storage.get('halted'))) await this.ctx.storage.put('halted', { at: Date.now(), by: `leader change ${prev ?? 'home'} -> ${next ?? 'home'}` });
    }
    const s = this.ctx.storage;
    return Response.json({ boot: this.boot, version: VERSION, halted: (await s.get('halted')) || null, lastHaltAt: (await s.get('lastHaltAt')) || 0,
      leader: (await s.get('leader')) ?? null, leaderEpoch: (await s.get('leaderEpoch')) || 0, leaderSince: (await s.get('leaderSince')) || null, leaderBy: (await s.get('leaderBy')) || null });
  }
}
