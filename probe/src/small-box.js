// PR #159 (cost, TEST ONLY): the same relay image in a SMALLER container, 1/4 CPU (as today) with 256 MiB of
// memory instead of 1 GiB and 2 GB of disk instead of 4. Cloudflare allows that size only under its newer
// "durable_object" scheduling policy, which is a separate container application and cannot use the
// @cloudflare/containers Container class, so this object starts and proxies its container itself.
// Under that policy Cloudflare offers no region pin (the old app is pinned to APAC), so the slot "small-0"
// runs BESIDE the relay slots: /slots shows where it lands and whether it keeps up, and the engine only
// uses it if PERP_RELAY_SLOT is set to "small-0" (a one-line change, after a look at /slots).
import { DurableObject } from 'cloudflare:workers';

export const SMALL_SLOTS = ['small-0'];
// PR #160 (reliability): a whole CPU instead of 1/4. The big relay read 1,087 Binance msgs/s at ~80% of its 1/4
// CPU on 6 Dec; busy days could saturate it and delay the perp price. CPU is billed on ACTIVE use only, so
// more CPU costs (almost) nothing more: the same work is billed whatever the size. Memory (billed as reserved)
// stays at the minimum.
export const SMALL_SIZE = { vcpu: 1, memoryMib: 256, diskMb: 2000 };
export const SMALL_IDLE_MS = 3 * 60_000;   // stopped 3 minutes after the last use, unless a relay socket is open
const CHECK_MS = 60_000;                   // the alarm's look while the container runs
const READY_MS = 30_000;                   // how long a cold start may take before giving up
const PORT = 8080;
export const REROLL_HOME = 'NRT';             // PR #176: Tokyo, where Binance's and Paradex's servers are
export const REROLL_GAP_MS = 10 * 60_000;     // at most one re-roll every 10 minutes...
export const REROLL_MAX_DAY = 6;              // ...and 6 a day

export class SmallBox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sockets = 0;
    this.lastUse = Date.now();
  }

  touch() { this.lastUse = Date.now(); }

  async ready(now = Date.now) {
    const c = this.ctx.container;
    if (!c) throw new Error('no container configured for SmallBox');
    if (!c.running) {
      c.start({ image: c.images.base, instance: SMALL_SIZE, enableInternet: true, env: { RELAY_VCPU: String(SMALL_SIZE.vcpu) } });
      await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
    }
    const port = c.getTcpPort(PORT);
    const until = now() + READY_MS;
    for (;;) {
      try { const r = await port.fetch('http://container/ready'); if (r.ok || r.status < 500) return port; } catch { /* not listening yet */ }
      if (now() > until) throw new Error('small container did not start in 30 s');
      await new Promise((res) => setTimeout(res, 250));
    }
  }

  // PR #176: "re-roll". The engine asks this when the relay's container does not run in Tokyo (NRT): the container is
  // stopped, the engine's relay connection drops, and its reconnect starts a fresh container, which Cloudflare may place
  // elsewhere. Safe to leave open on the internet: it does nothing while the container runs in Tokyo, at most once every
  // REROLL_GAP_MS and REROLL_MAX_DAY times a day (counted here, so an engine restart cannot loop).
  // UNVERIFIED: whether a restart under the "durable_object" policy can land in another city.
  async reroll(now = Date.now()) {
    const c = this.ctx.container;
    if (!c?.running) return { done: false, reason: 'not running' };
    let colo = null;
    try { colo = /colo=([A-Z]{3})/.exec((await (await c.getTcpPort(PORT).fetch('http://container/where?quick=1')).json()).where || '')?.[1] ?? null; } catch { /* unknown */ }
    if (colo === REROLL_HOME) return { done: false, reason: `already in ${REROLL_HOME}`, colo };
    const past = ((await this.ctx.storage.get('rerolls')) || []).filter((t) => now - t < 86_400_000);
    if (past.length && now - past.at(-1) < REROLL_GAP_MS) return { done: false, reason: `last re-roll ${Math.round((now - past.at(-1)) / 60_000)} min ago (gap ${REROLL_GAP_MS / 60_000} min)`, colo };
    if (past.length >= REROLL_MAX_DAY) return { done: false, reason: `${past.length} re-rolls in 24 h (cap ${REROLL_MAX_DAY})`, colo };
    await this.ctx.storage.put('rerolls', [...past, now]);
    await c.destroy();
    return { done: true, colo, today: past.length + 1 };
  }

  async fetch(request) {
    if (new URL(request.url).pathname === '/reroll') return Response.json(await this.reroll());
    this.touch();
    let port;
    try { port = await this.ready(); } catch (e) { return new Response(String(e.message || e), { status: 503 }); }
    const url = request.url.replace('https:', 'http:');
    if (request.headers.get('Upgrade') !== 'websocket') { const r = await port.fetch(url, request); this.touch(); return r; }
    const res = await port.fetch(url, request);
    if (!res.webSocket) return res;
    // PR #181 (cost): pass the relay socket straight through. Before, this object accepted both ends and copied every
    // message itself, so Cloudflare billed each relay message twice (here and at the engine; ~110 msgs/s, ~$2 a month
    // here). Returned as is, the runtime joins the two ends without our code in between. The idle check below then asks
    // the container how many relay sockets are open. BOX_PASSTHROUGH = "off" goes back to the old copy (rollback).
    if (this.env?.BOX_PASSTHROUGH !== 'off') { this.touch(); return res; }
    const inner = res.webSocket;
    const [client, server] = Object.values(new WebSocketPair());
    inner.accept(); server.accept();
    this.sockets++;
    let open = true;
    const done = () => { if (open) { open = false; this.sockets = Math.max(0, this.sockets - 1); this.touch(); } };
    server.addEventListener('message', (ev) => { try { inner.send(ev.data); } catch { server.close(1011, 'container gone'); } });
    inner.addEventListener('message', (ev) => { try { server.send(ev.data); } catch { inner.close(1011, 'client gone'); } });
    const closeCode = (c) => (c === 1005 || c === 1006 ? 1000 : c);
    server.addEventListener('close', (ev) => { done(); try { inner.close(closeCode(ev.code), ev.reason); } catch { /* closed */ } });
    inner.addEventListener('close', (ev) => { done(); try { server.close(closeCode(ev.code), ev.reason); } catch { /* closed */ } });
    server.addEventListener('error', () => { done(); try { inner.close(1011, 'client error'); } catch { /* closed */ } });
    inner.addEventListener('error', () => { done(); try { server.close(1011, 'container error'); } catch { /* closed */ } });
    return new Response(null, { status: 101, webSocket: client });
  }

  // PR #181: open relay sockets, as the container counts them (null = no answer).
  async containerClients() {
    try { const j = await (await this.ctx.container.getTcpPort(PORT).fetch('http://container/clients')).json(); return Number.isFinite(j?.clients) ? j.clients : null; } catch { return null; }
  }

  // Every minute while the container runs: a hard stop once idle (no open relay socket, nothing for 3 min).
  // An object woken only by this alarm has no sockets and an old lastUse, so a forgotten container stops too.
  async alarm() {
    const c = this.ctx.container;
    if (!c?.running) return;
    if (this.sockets === 0 && Date.now() - this.lastUse >= SMALL_IDLE_MS) {
      // PR #181: a passed-through relay socket is not counted here, so ask the container before stopping it.
      if (((await this.containerClients()) ?? 0) > 0) this.touch(); else { await c.destroy(); return; }
    }
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }
}
