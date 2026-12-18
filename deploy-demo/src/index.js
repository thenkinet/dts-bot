// Deploy-button demo (harmless, read-only). It proves that ONE click can put these three pieces into a
// client's own Cloudflare account, with no Terminal:
//   1. a Worker (this file: the front door),
//   2. a Durable Object (Visits: a tiny counter with its own storage),
//   3. a Container running a Rust program (DemoBox -> engine/, a health page only),
// plus one secret typed in by the client during the deploy (DEMO_TRADE_KEY). The secret stays in the
// client's account: this code only ever says "set: yes/no", never the value. No trading code, no
// exchange connection, no order, no key of ours.
import { DurableObject } from 'cloudflare:workers';

const IDLE_MS = 5 * 60_000;
const SIZE = { vcpu: 1, memoryMib: 256, diskMb: 2000 };   // the smallest size, same as our relay's
const NEAR_TOKYO = { locationHint: 'apac-ne' };          // ask Cloudflare to place the object (and so the container) near Tokyo   // the container is stopped 5 min after the last visit (cost: a few cents at most)

// Where a piece of code runs: Cloudflare's own trace page names the city (colo).
async function whereAmI() {
  try {
    const t = await (await fetch('https://cloudflare.com/cdn-cgi/trace')).text();
    return /colo=([A-Z]{3})/.exec(t)?.[1] ?? '?';
  } catch { return '?'; }
}

export class Visits extends DurableObject {
  async fetch() {
    const n = ((await this.ctx.storage.get('n')) || 0) + 1;
    await this.ctx.storage.put('n', n);
    return Response.json({ visits: n, city: await whereAmI() });
  }
}

export class DemoBox extends DurableObject {
  async fetch() {
    const c = this.ctx.container;
    if (!c) return Response.json({ ok: false, why: 'no container attached to this object' }, { status: 500 });
    let started = false;
    if (!c.running) {
      c.start({ image: c.images.base, instance: SIZE, env: { DEMO_KEY_SET: this.env.DEMO_TRADE_KEY ? 'yes' : 'no' }, enableInternet: false });
      started = true;
    }
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    const t0 = Date.now();
    for (let i = 0; i < 60; i++) {
      try {
        const r = await c.getTcpPort(8080).fetch('http://container/health');
        const health = await r.json();
        return Response.json({ ...health, startedNow: started, readyAfterMs: Date.now() - t0, keeperCity: await whereAmI() });
      } catch { await new Promise((ok) => setTimeout(ok, 500)); }
    }
    return Response.json({ ok: false, why: 'container did not answer within 30 s (first start can take longer: try again)' }, { status: 503 });
  }

  async alarm() {
    if (this.ctx.container?.running) await this.ctx.container.destroy();
  }
}

const page = (s) => `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>Deploy demo</title><body style="font:16px system-ui;max-width:640px;margin:2em auto;padding:0 1em">
<h2>One-click deploy demo</h2>
<table cellpadding=6>
<tr><td>Worker (front door)</td><td>running, city ${s.workerCity}</td></tr>
<tr><td>Durable Object</td><td>${s.visits.visits ? `${s.visits.visits} visit(s), city ${s.visits.city}` : 'error'}</td></tr>
<tr><td>Rust container</td><td>${s.box.ok ? `alive (up ${Math.round(s.box.up_ms / 1000)} s${s.box.startedNow ? `, just started, ready in ${s.box.readyAfterMs} ms` : ''}), keeper city ${s.box.keeperCity}` : `not ready: ${s.box.why}`}</td></tr>
<tr><td>Your secret</td><td>Worker: ${s.secretSet ? 'set' : 'not set'} · container: ${s.box.secret_received ?? '?'} (the value is never shown)</td></tr>
<tr><td>Trading</td><td>none: this demo cannot place orders</td></tr>
</table><p style="color:#666">JSON: <a href="/status">/status</a></p>`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== '/' && url.pathname !== '/status') return new Response('not found', { status: 404 });
    const [visits, box] = await Promise.all([
      env.VISITS.getByName('demo', NEAR_TOKYO).fetch('http://do/').then((r) => r.json()).catch((e) => ({ error: String(e) })),
      env.BOX.getByName('demo', NEAR_TOKYO).fetch('http://do/').then((r) => r.json()).catch((e) => ({ ok: false, why: String(e) })),
    ]);
    const s = { workerCity: req.cf?.colo ?? '?', visits, box, secretSet: Boolean(env.DEMO_TRADE_KEY) };
    if (url.pathname === '/status') return Response.json(s);
    return new Response(page(s), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },
};
