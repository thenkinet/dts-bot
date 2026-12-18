// PR #219 (Thierry 18 Dec, "Let's test a container then!"): the engine stability test, all on Cloudflare.
// A stand-in engine (stability/stability.mjs: the same live connections as the engine, read-only, no order) runs in a
// Cloudflare Container next to Tokyo for 3-5 days. This object starts it, looks at it every 30 s and writes down:
//   - every container restart (a new process = a new bootId), how long it was down, and why if known;
//   - every restart of THIS object (a quiet Durable Object kept awake, next to Tokyo: the comparison for the engine,
//     which is a busy Durable Object restarted ~3 times a night);
//   - every change of city (colo), and the feeds' health (messages, reconnects, longest silence, timer delay).
// Why a keeper of its own: the relay container (small-box.js) is kept awake by the engine's traffic, so when the engine
// dies the relay stops ~20-40 s later too (seen 3 of 4 times, 17-18 Dec). This container does not depend on the engine.
// The result goes to R2 (ARCHIVE) under lookups/stability/ (latest.txt + a JSON copy), hourly and after every event.
// The test stops itself at STAB_UNTIL (container destroyed, no more alarms). Read-only: nothing here can trade.
// PR #221 fix (18 Dec): the first version restarted the container every ~90 s by itself. Between its 30 s looks this
// object went to sleep (hibernated: nothing kept it busy), and Cloudflare stops a container "shortly after its Durable
// Object becomes inactive" (Containers docs, setInactivityTimeout). Now, as the docs advise: the container may run
// KEEP_MS while the object sleeps (setInactivityTimeout, after every start and in the constructor; the 30 s alarm
// wakes it long before). One pending monitor() per container and object copy tells HOW the container stopped (clean
// exit or error), saved with the next start/restart event; it also keeps the object awake for up to 15 min. Counts
// start again. Gemini review: one monitor per container (no pile-up), timeout retried if it failed, failures reported.
import { DurableObject } from 'cloudflare:workers';

export const STAB_UNTIL = Date.parse('2026-12-24T00:00:00Z');   // ~5.5 days after the merge
export const STAB_SIZE = { vcpu: 1, memoryMib: 256, diskMb: 2000 };   // the relay's small size (PR #159/#160)
export const STAB_NAME = 'stability-0';
const LOOK_MS = 30_000;
const KEEP_MS = 10 * 60_000;   // the container keeps running this long if this object sleeps (docs example value)
export const STAB_V = 2;       // state version: 2 = after the PR #221 fix (earlier counts were the test's own doing)
const READY_MS = 45_000;
const PORT = 8080;
const PREFIX = 'lookups/stability/';
const HOME = 'NRT';
const MAX_EVENTS = 300;

const iso = (t) => (t ? new Date(t).toISOString().slice(0, 19).replace('T', ' ') + ' UTC' : '?');
const mins = (ms) => (ms == null ? '?' : ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
export const colo = (where) => /colo=([A-Z]{3})/.exec(where || '')?.[1] ?? null;

// Pure: one look at the container, folded into the saved state. Returns [state, newEvents].
export function fold(st, look, now) {
  const s = { events: [], ...st };
  const ev = [];
  if (look.objectBoot && look.objectBoot !== s.objectBoot) {
    // counted only, not listed: a sleeping keeper wakes at every look, which would bury the real events
    s.objectBoot = look.objectBoot; s.objectBoots = (s.objectBoots || 0) + (st.objectBoot ? 1 : 0);
  }
  const exit = look.exit ? `; how it stopped: ${look.exit.ok ? 'clean exit' : `error (${look.exit.error})`} at ${iso(look.exit.t)}` : '';
  if (look.started) ev.push({ t: now, kind: 'start', note: s.lastOkAt ? `container was not running: started it again (last seen alive ${iso(s.lastOkAt)}, down up to ${mins(now - s.lastOkAt)})${exit}` : 'first start of the test container' });
  const r = look.status;
  if (r?.bootId) {
    if (s.bootId && r.bootId !== s.bootId) {
      ev.push({ t: now, kind: 'restart', note: `container process restarted: new copy up ${mins(r.upMs)}; previous copy started ${iso(s.bootStartedAt)}, last seen alive ${iso(s.lastOkAt)}${look.started ? '' : exit}` });
      s.restarts = (s.restarts || 0) + 1;
      s.lagOver1sDone = (s.lagOver1sDone || 0) + (s.last?.lagOver1s || 0);   // the old copy's count is kept
    }
    s.bootId = r.bootId; s.bootStartedAt = r.startedAt; s.lastOkAt = now;
    const c = colo(r.where);
    if (c && s.colo && c !== s.colo) ev.push({ t: now, kind: 'moved', note: `container now in ${c} (was ${s.colo})` });
    if (c) { s.colo = c; s.colos = { ...(s.colos || {}), [c]: ((s.colos || {})[c] || 0) + 1 }; }
    s.last = r;
    s.lagWorstMs = Math.max(s.lagWorstMs || 0, r.lagMaxMs || 0);
    s.lagOver1s = (s.lagOver1sDone || 0) + (r.lagOver1s || 0);
  }
  if (look.keepError) {   // Gemini review: if the timeout cannot be set, the container may stop again by itself: say so
    if (!s.lastKeepErrAt || now - s.lastKeepErrAt > 60 * 60_000) ev.push({ t: now, kind: 'keep', note: `WARNING: could not set the container's inactivity timeout (${look.keepError}): restarts may again be the test's own` });
    s.lastKeepErrAt = now;
  }
  if (!r?.bootId && look.error) {
    s.failedLooks = (s.failedLooks || 0) + 1;
    if (!s.lastFailAt || now - s.lastFailAt > 5 * 60_000) ev.push({ t: now, kind: 'nolook', note: `no answer from the container: ${String(look.error).slice(0, 80)}` });
    s.lastFailAt = now;
  }
  s.firstAt = s.firstAt || now;
  s.looks = (s.looks || 0) + 1;
  s.events = [...s.events, ...ev].slice(-MAX_EVENTS);
  return [s, ev];
}

export function describe(st, now = Date.now()) {
  if (!st?.firstAt) return 'Engine stability test (container, read-only): not started yet. It starts by itself within 10 minutes of the deploy.';
  const r = st.last || {};
  const L = [`Engine stability test: a read-only stand-in engine in a Cloudflare Container (no orders), next to Tokyo`,
    `Running since ${iso(st.firstAt)} (${mins(now - st.firstAt)}), ends ${iso(STAB_UNTIL)}. Looked at every 30 s: ${st.looks} looks, ${st.failedLooks || 0} unanswered.`,
    '',
    `Container restarts: ${st.restarts || 0}   (a new process; the engine Durable Object has ~3 a night)`,
    `Keeper object wake-ups: ${st.objectBoots || 0}   (it may sleep between looks: a wake-up is not a fault)`,
    `Where: ${Object.entries(st.colos || {}).map(([c, n]) => `${c} ${n} looks`).join(', ') || '?'}${st.colo && st.colo !== HOME ? `   WARNING: not in ${HOME} now` : ''}`,
    `This container copy: up ${mins(r.upMs)}, memory ${r.mem ?? '?'} MB, worst timer delay ${r.lagMaxMs ?? '?'} ms (whole test ${st.lagWorstMs ?? '?'} ms), delays over 1 s: ${st.lagOver1s || 0}`];
  for (const [k, f] of Object.entries(r.feeds || {})) L.push(`  ${k}: ${f.messages} msgs, ${f.reconnects} reconnects, longest silence ${mins(f.longestQuietMs)}, silences >5 s ${f.quiet5s}, last message ${f.lastMsgAgeMs ?? '?'} ms ago${f.lastError ? ` (last: ${f.lastError})` : ''}`);
  const ev = (st.events || []).slice(-30).reverse();
  L.push('', ev.length ? 'Events, newest first:' : 'No events: nothing restarted or moved.');
  for (const e of ev) L.push(`  ${iso(e.t)}  ${e.kind}: ${e.note}`);
  return L.join('\n');
}

export class EngineBox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = Date.now();   // when this copy of the object started: a change = Cloudflare restarted the object
    // PR #221: a restarted object starts without the inactivity timeout: set it again at once if the container runs.
    if (ctx.container?.running && ctx.container.setInactivityTimeout) {
      ctx.blockConcurrencyWhile?.(() => ctx.container.setInactivityTimeout(KEEP_MS).then(() => { this._keepSet = true; }, () => {}));
    }
  }

  // PR #221: one pending monitor() per running container (and per copy of this object) says how the container stopped.
  watch() {
    const c = this.ctx.container;
    if (!c?.monitor || this._monitor) return;
    this._monitor = c.monitor().then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e?.message || e).slice(0, 120) }))
      .then(async (x) => { this._monitor = null; if (!(await this.ctx.storage.get('exit'))) await this.ctx.storage.put('exit', { t: Date.now(), ...x }); })
      .catch(() => {});
    this.ctx.waitUntil?.(this._monitor);
  }

  // Gemini review: the 30 s alarm and the 10 min cron can call this at the same time: one look at a time.
  look(now = Date.now()) {
    if (!this._looking) this._looking = this.lookOnce(now).finally(() => { this._looking = null; });
    return this._looking;
  }

  async lookOnce(now) {
    const c = this.ctx.container;
    if (!c) throw new Error('no container configured for EngineBox');
    let st = (await this.ctx.storage.get('stab')) || {};
    // PR #221: the counts from before the fix were the test's own doing: start again, and say so.
    if (st.firstAt && st.v !== STAB_V) st = { v: STAB_V, events: [{ t: now, kind: 'reset', note: `test restarted with the PR #221 fix: the ${st.restarts || 0} container restarts before it were caused by the test itself (its keeper slept)` }] };
    st.v = STAB_V;
    if (now >= STAB_UNTIL) {
      if (c.running) await c.destroy();
      if (!st.endedAt) { st = { ...st, endedAt: now, events: [...(st.events || []), { t: now, kind: 'end', note: 'test finished: container stopped' }] }; await this.save(st, true); }
      return st;
    }
    const look = { objectBoot: this.boot };
    if (!c.running) {
      c.start({ image: c.images.base, instance: STAB_SIZE, enableInternet: true });
      look.started = true;
      this._keepSet = false; this._monitor = null;   // a new container: set its timeout and watch it again
    }
    if (!this._keepSet && c.setInactivityTimeout) { try { await c.setInactivityTimeout(KEEP_MS); this._keepSet = true; } catch (e) { look.keepError = String(e?.message || e).slice(0, 80); } }
    this.watch();
    try { look.status = await this.status(look.started ? READY_MS : 5000); } catch (e) { look.error = e.message || String(e); }
    const prevBoot = st.bootId;
    if (look.started || (look.status?.bootId && prevBoot && look.status.bootId !== prevBoot)) {
      look.exit = (await this.ctx.storage.get('exit')) || null;
      if (look.exit) await this.ctx.storage.delete?.('exit');
    }
    const [next, ev] = fold(st, look, now);
    const hourly = !st.savedAt || now - st.savedAt >= 3_600_000;
    await this.save(next, ev.length > 0 || hourly);
    await this.ctx.storage.setAlarm(now + LOOK_MS);
    return next;
  }

  async status(waitMs) {
    const port = this.ctx.container.getTcpPort(PORT);
    const until = Date.now() + waitMs;
    for (;;) {
      // Gemini review: a frozen container that keeps the connection open must not hang this look.
      try { const r = await port.fetch('http://container/status', { signal: AbortSignal.timeout(Math.max(1000, until - Date.now())) }); if (r.ok) return await r.json(); } catch (e) { if (Date.now() > until) throw e; }
      if (Date.now() > until) throw new Error(`no status in ${Math.round(waitMs / 1000)} s`);
      await new Promise((res) => setTimeout(res, 500));
    }
  }

  async save(st, toR2) {
    if (toR2 && this.env?.ARCHIVE) {
      // Gemini review: an R2 hiccup must not lose the look or stop the 30 s alarm (tried again next hour or event).
      try {
        const out = { ...st, savedAt: Date.now() };
        await this.env.ARCHIVE.put(`${PREFIX}latest.txt`, describe(out), { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
        await this.env.ARCHIVE.put(`${PREFIX}latest.json`, JSON.stringify(out, null, 1), { httpMetadata: { contentType: 'application/json' } });
        st = out;
      } catch { /* kept in storage below */ }
    }
    await this.ctx.storage.put('stab', st);
  }

  async alarm() { await this.look(); }

  async fetch(request) {
    const q = new URL(request.url).searchParams;
    let st;
    if (q.get('look') === '1') st = await this.look();
    else st = (await this.ctx.storage.get('stab')) || {};
    if (q.get('json') === '1') return Response.json(st);
    return new Response(describe(st), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
}
