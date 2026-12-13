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

// PR #203: the Binance perp race test (container/race.mjs): 4 connections per stream for 60 minutes, beside the live
// relay, to measure how much earlier the fastest copy arrives. It starts by itself once after a deploy (the engine's
// relay connection wakes this object), at most RACE_AUTO_TRIES times, until RACE_AUTO_UNTIL. /race?start=1 starts
// another one (at most RACE_MAX_DAY a day, one at a time). The result is saved to R2 (ARCHIVE) under
// lookups/perprace/ once the test ends; /race shows it in plain words. Read-only; it stops itself if the relay is busy.
export const RACE_AUTO_UNTIL = Date.parse('2026-12-19T00:00:00Z');
export const RACE_AUTO_TRIES = 2;
export const RACE_RETRY_MS = 3 * 3600_000;    // an auto test lost to a container restart is tried again 3 h later
export const RACE_MAX_DAY = 3;
export const RACE_MINUTES = 60;
const RACE_PREFIX = 'lookups/perprace/';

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
      c.start({ image: c.images.base, instance: SMALL_SIZE, enableInternet: true, env: { RELAY_VCPU: String(SMALL_SIZE.vcpu), ...(this.env?.RELAY_COPIES ? { RELAY_COPIES: String(this.env.RELAY_COPIES) } : {}) } });   // PR #206: raced Binance connections per stream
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

  // PR #203: start a race test in the container (auto = the one-time start after a deploy).
  async startRace(auto, now = Date.now()) {
    const st = (await this.ctx.storage.get('race')) || { tries: 0, starts: [] };
    const today = (st.starts || []).filter((t) => now - t < 86_400_000);
    if (st.startedAt && !st.savedAt && !st.lostAt) return { started: false, reason: 'a race test is running' };
    if (auto) {
      if (st.savedAt || now >= RACE_AUTO_UNTIL || st.tries >= RACE_AUTO_TRIES) return { started: false, reason: 'no auto start' };
      if (st.startedAt && now - st.startedAt < RACE_RETRY_MS) return { started: false, reason: 'tried recently' };
    }
    if (today.length >= RACE_MAX_DAY) return { started: false, reason: `${today.length} race tests in 24 h (cap ${RACE_MAX_DAY})` };
    const port = await this.ready();
    const r = await port.fetch(`http://container/race/start?min=${RACE_MINUTES}`);
    if (!r.ok) return { started: false, reason: `container answered ${r.status}` };
    await this.ctx.storage.put('race', { tries: (st.tries || 0) + (auto ? 1 : 0), starts: [...today, now], startedAt: now, savedAt: null, lostAt: null, auto, savedKey: st.savedKey ?? null });
    return { started: true };
  }

  // PR #203: called by the alarm: once the container says the test is done, its result goes to R2.
  async checkRace(now = Date.now()) {
    const st = await this.ctx.storage.get('race');
    if (!st?.startedAt || st.savedAt || st.lostAt) return null;
    const port = this.ctx.container.getTcpPort(PORT);
    const j = await (await port.fetch('http://container/race')).json();
    if (j.status === 'none' && now - st.startedAt > 2 * 60_000) { await this.ctx.storage.put('race', { ...st, lostAt: now }); return 'lost'; }
    if (j.status !== 'done') return 'running';
    const text = await (await port.fetch('http://container/race?text=1')).text();
    const stamp = new Date(st.startedAt).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '_');
    if (this.env?.ARCHIVE) {
      await this.env.ARCHIVE.put(`${RACE_PREFIX}${stamp}.json`, JSON.stringify(j, null, 1), { httpMetadata: { contentType: 'application/json' } });
      await this.env.ARCHIVE.put(`${RACE_PREFIX}${stamp}.txt`, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
      await this.env.ARCHIVE.put(`${RACE_PREFIX}latest.txt`, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
    }
    await this.ctx.storage.put('race', { ...st, savedAt: now, savedKey: `${RACE_PREFIX}${stamp}` });
    return 'saved';
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/reroll') return Response.json(await this.reroll());
    if (path === '/race') {
      // PR #203: the race test's state in plain words; ?start=1 starts one (capped). Never starts the container just to look.
      const q = new URL(request.url).searchParams;
      let note = '';
      if (q.get('start') === '1') { try { const r = await this.startRace(false); note = r.started ? 'Race test started (60 min).\n\n' : `Not started: ${r.reason}.\n\n`; } catch (e) { note = `Not started: ${e.message || e}.\n\n`; } }
      const st = await this.ctx.storage.get('race');
      let body = 'No race test yet.';
      if (this.ctx.container?.running) { try { body = await (await this.ctx.container.getTcpPort(PORT).fetch('http://container/race?text=1')).text(); } catch { /* not answering */ } }
      if (st?.savedKey && this.env?.ARCHIVE && !/running/.test(body)) { const o = await this.env.ARCHIVE.get(`${RACE_PREFIX}latest.txt`); if (o) body = await o.text(); }
      return new Response(`${note}${body}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    // PR #210: a signals-room "tap" (?tap=1) only listens to what the engine's relay already reads. It never starts the
    // container, never keeps it awake (no touch) and never starts the race test. No container running = 503, and the
    // room simply tries again later.
    const isTap = new URL(request.url).searchParams.get('tap') === '1';
    if (isTap) {
      if (!this.ctx.container?.running) return new Response('relay not running (a tap never starts it)', { status: 503 });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
      try { return await this.ctx.container.getTcpPort(PORT).fetch(request.url.replace('https:', 'http:'), request); }
      catch (e) { return new Response(`relay starting: ${String(e.message || e).slice(0, 80)}`, { status: 503 }); }   // Gemini review: still booting   // passed straight through (one billed copy, at the signals room)
    }
    this.touch();
    let port;
    try { port = await this.ready(); } catch (e) { return new Response(String(e.message || e), { status: 503 }); }
    // PR #203: the engine's relay connection (after a deploy or restart) may start the one-time race test, off this path.
    if (request.headers.get('Upgrade') === 'websocket') { const p = this.startRace(true).catch(() => null); this.ctx.waitUntil?.(p); }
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
    await this.checkRace().catch(() => null);   // PR #203
    await this.ctx.storage.setAlarm(Date.now() + CHECK_MS);
  }
}
