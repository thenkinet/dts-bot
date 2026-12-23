// PR #231 (Thierry 22 Dec: "continue with other tests, like a Rust engine"): the REAL Rust engine (engine-rs/, PR #224,
// read-only: no key, no order) in a Cloudflare Container, for ~4 days. Same keeper idea as the stability test
// (engine-box.js), plus a TOKYO PICK: Cloudflare cannot pin a container to a city, and the stability container sat in
// Osaka (+8 ms to Paradex) for its whole run. So the test starts 3 copies (each kept by its own object), keeps one that
// lands in Tokyo (NRT) and stops the others. If the kept copy later restarts somewhere else, 3 new copies are tried
// while the old one keeps running (make before break). At most 6 such rounds a day; if none lands in Tokyo, the copy
// closest to Paradex is kept and the page says so.
// What it measures (from the engine's own /status): restarts, city, timer delays (a frozen host), Paradex round trip
// (every 5 min, best of 3), CPU share (what Cloudflare bills), memory, feed health, how old Paradex's messages are on
// arrival, and the engine's work per message. Result: R2 lookups/rusttest/latest.txt (+ pick.json), every 10 minutes.
// Read-only: nothing here can trade. The test stops itself at RUST_UNTIL (containers stopped, no more alarms).
import { DurableObject } from 'cloudflare:workers';

export const RUST_UNTIL = Date.parse('2026-12-27T00:00:00Z');   // ~4 days after the merge
// PR #234 (Thierry 23 Dec: finish early): the first round after the deploy restarts the kept copy ON PURPOSE and times how
// long it takes to have Paradex prices again (pass mark 30 s). The test then ends END_AFTER_TEST_MS later (all stopped).
export const END_AFTER_TEST_MS = 30 * 60_000;
export const PASS_MS = 30_000;
export const endOf = (pick) => (pick?.restartTest?.at ? Math.min(RUST_UNTIL, pick.restartTest.at + END_AFTER_TEST_MS) : RUST_UNTIL);
export const RUST_SIZE = { vcpu: 1, memoryMib: 256, diskMb: 2000 };   // the stability test's size: a fair comparison
export const CANDIDATES = 3;
export const MAX_ROLLS_DAY = 6;
export const SETTLE_MS = 20 * 60_000;   // a round of copies that has not found Tokyo after this long is replaced
export const HOME = 'NRT';
export const PREFIX = 'lookups/rusttest/';
const LOOK_MS = 30_000;
const KEEP_MS = 10 * 60_000;            // the container keeps running this long if its object sleeps (PR #221 lesson)
const READY_MS = 45_000;
const PORT = 8080;
const MAX_EVENTS = 200;

export const boxName = (gen, i) => `rust-g${gen}-${i}`;
export const genNames = (gen) => Array.from({ length: CANDIDATES }, (_, i) => boxName(gen, i));
export const colo = (where) => /colo=([A-Z]{3})/.exec(where || '')?.[1] ?? null;
const iso = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '?');
const dur = (ms) => (ms == null ? '?' : ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

// ---- one copy: fold one look at its container into the copy's saved state (pure) ----
export function fold(st, look, now) {
  const s = { events: [], restarts: 0, looks: 0, failedLooks: 0, ...st };
  const ev = [];
  const r = look.status;
  const e = r?.engine;
  if (look.started) ev.push({ t: now, kind: 'start', note: s.lastOkAt ? `container was not running: started again (last seen alive ${iso(s.lastOkAt)})` : 'first start' });
  if (e?.bootId) {
    if (s.bootId && e.bootId !== s.bootId && look.deliberate) {
      ev.push({ t: now, kind: 'restart test', note: `restarted on purpose: prices back after ${(look.deliberate.pricesMs / 1000).toFixed(1)} s (not counted)` });
      s.over1sDone = (s.over1sDone || 0) + (s.last?.engine?.timerLagMs?.over1s || 0);
    } else if (s.bootId && e.bootId !== s.bootId) {
      ev.push({ t: now, kind: 'restart', note: `engine process restarted (previous copy last seen ${iso(s.lastOkAt)})` });
      s.restarts += 1;
      s.over1sDone = (s.over1sDone || 0) + (s.last?.engine?.timerLagMs?.over1s || 0);
    }
    s.bootId = e.bootId; s.lastOkAt = now;
    const c = colo(e.where);
    if (c && s.colo && c !== s.colo) ev.push({ t: now, kind: 'moved', note: `now in ${c} (was ${s.colo})` });
    if (c) { s.colo = c; s.colos = { ...(s.colos || {}), [c]: ((s.colos || {})[c] || 0) + 1 }; }
    s.last = r;
    s.lagWorstMs = Math.max(s.lagWorstMs || 0, e.timerLagMs?.worstEver || 0);
    s.over1s = (s.over1sDone || 0) + (e.timerLagMs?.over1s || 0);
  } else if (look.error) {
    s.failedLooks += 1;
    if (!s.lastFailAt || now - s.lastFailAt > 5 * 60_000) ev.push({ t: now, kind: 'nolook', note: `no answer: ${String(look.error).slice(0, 80)}` });
    s.lastFailAt = now;
  }
  if (look.keepError && (!s.lastKeepErrAt || now - s.lastKeepErrAt > 3_600_000)) {
    ev.push({ t: now, kind: 'keep', note: `WARNING: could not set the inactivity timeout (${look.keepError})` });
    s.lastKeepErrAt = now;
  }
  s.firstAt = s.firstAt || now;
  s.looks += 1;
  s.events = [...s.events, ...ev].slice(-MAX_EVENTS);
  return [s, ev];
}

// What the picker needs to know about one copy.
export const viewOf = (st) => ({ running: !!st?.running, colo: st?.colo ?? null, httpMs: st?.last?.paradexRtt?.httpMs?.medianLastHour ?? st?.last?.paradexRtt?.httpMs?.last ?? null, upSince: st?.firstAt ?? null });

// ---- the Tokyo pick (pure): which copies run, which stop ----
// pick = { gen, genAt, chosen, accepted (a city other than Tokyo, accepted after the daily cap), prev, rolls: [t], events }
export function plan(pick, views, now) {
  const p = { gen: 0, genAt: now, chosen: null, accepted: null, prev: null, rolls: [], events: [], done: [], ...pick };
  const ev = [];
  const rolls24 = p.rolls.filter((t) => now - t < 86_400_000);
  const newGen = (why) => {
    p.gen += 1; p.genAt = now; p.rolls = [...rolls24, now];
    ev.push({ t: now, kind: 'roll', note: `${why}: trying ${CANDIDATES} new copies (round ${p.gen}, ${p.rolls.length} today)` });
  };
  // After the restart test, the copy is kept wherever it came back: no more rounds before the end.
  const ok = (v) => v && v.colo && (v.colo === HOME || v.colo === p.accepted || !!p.restartTest);
  if (now >= endOf(p)) {
    if (!p.endedAt) { p.endedAt = now; ev.push({ t: now, kind: 'end', note: 'test finished: all copies stopped' }); }
    return finish(p, ev, [], [...new Set([...genNames(p.gen), p.chosen, p.prev].filter(Boolean))]);
  }
  if (p.chosen) {
    const v = views[p.chosen];
    if (ok(v)) return finish(p, ev, [p.chosen], [...genNames(p.gen), p.prev].filter((n) => n && n !== p.chosen));
    if (v?.colo && !ok(v) && !p.searching) {
      ev.push({ t: now, kind: 'left', note: `the kept copy ${p.chosen} is now in ${v.colo}, not ${HOME}` });
      if (rolls24.length < MAX_ROLLS_DAY) { p.prev = p.chosen; p.chosen = null; p.accepted = null; p.searching = true; newGen('kept copy left Tokyo'); }
      else { p.accepted = v.colo; ev.push({ t: now, kind: 'accept', note: `WARNING: ${MAX_ROLLS_DAY} tries today already: keeping it in ${v.colo}` }); return finish(p, ev, [p.chosen], []); }
    } else if (!v?.colo) return finish(p, ev, [p.chosen], []);   // starting or not answering: leave it, look again
  }
  // Searching: run this round's copies (and the previous kept copy, until a new one is found).
  const names = genNames(p.gen);
  const home = names.filter((n) => views[n]?.colo === HOME);
  if (home.length) {
    const best = home.sort((a, b) => (views[a].httpMs ?? 1e9) - (views[b].httpMs ?? 1e9))[0];
    ev.push({ t: now, kind: 'chosen', note: `kept ${best} in ${HOME}${p.prev ? ` (replaces ${p.prev})` : ''}; others stopped` });
    const stop = [...names, p.prev].filter((n) => n && n !== best);
    Object.assign(p, { chosen: best, chosenAt: now, prev: null, searching: false, accepted: null });
    return finish(p, ev, [best], stop);
  }
  const known = names.filter((n) => views[n]?.colo);
  if (now - p.genAt >= SETTLE_MS && known.length) {
    if (rolls24.length < MAX_ROLLS_DAY) {
      const old = names;
      newGen(`no copy in ${HOME} (${known.map((n) => views[n].colo).join(', ')})`);
      return finish(p, ev, [...genNames(p.gen), p.prev].filter(Boolean), old);
    }
    if (p.prev) {   // daily cap while the old kept copy still runs: keep it where it is, stop this round
      const keep = p.prev;
      ev.push({ t: now, kind: 'accept', note: `WARNING: no ${HOME} after ${MAX_ROLLS_DAY} tries today: keeping ${keep} in ${views[keep]?.colo ?? '?'}` });
      Object.assign(p, { chosen: keep, prev: null, accepted: views[keep]?.colo ?? null, searching: false });
      return finish(p, ev, [keep], names);
    }
    // daily cap and nothing kept: keep the copy closest to Paradex
    const best = known.sort((a, b) => (views[a].httpMs ?? 1e9) - (views[b].httpMs ?? 1e9))[0];
    ev.push({ t: now, kind: 'accept', note: `WARNING: no ${HOME} after ${MAX_ROLLS_DAY} tries today: keeping ${best} in ${views[best].colo}` });
    Object.assign(p, { chosen: best, chosenAt: now, accepted: views[best].colo, searching: false });
    return finish(p, ev, [best], names.filter((n) => n !== best));
  }
  return finish(p, ev, [...names, p.prev].filter(Boolean), []);
}

function finish(p, ev, run, stop) {
  p.events = [...p.events, ...ev].slice(-MAX_EVENTS);
  const done = p.done || [];   // copies confirmed stopped (rustRound adds them): never asked (or woken) again
  const halt = [...new Set(stop)].filter((n) => !run.includes(n) && !done.includes(n));
  return { pick: p, run: [...new Set(run)], stop: halt, events: ev };
}

// ---- the page (plain words) ----
export function describe(pick, st, now = Date.now()) {
  const L = ['Rust engine test: the real Rust engine (read-only, no orders) in a Cloudflare Container, kept in Tokyo if possible'];
  if (!pick?.chosen) {
    L.push(pick?.gen != null ? `Looking for a copy in ${HOME}: round ${pick.gen}, started ${iso(pick.genAt)}.` : 'Not started yet: it starts by itself within 10 minutes of the deploy.');
  } else {
    const r = st?.last || {}, e = r.engine || {}, rt = r.paradexRtt || {}, f = r.feed || {};
    L.push(`Kept copy: ${pick.chosen}, since ${iso(pick.chosenAt)}${pick.accepted ? `   WARNING: in ${pick.accepted}, not ${HOME}` : ''}. Ends ${iso(endOf(pick))}.`,
      `Tries to land in ${HOME}: ${pick.gen + 1} round(s) of ${CANDIDATES} copies so far.`,
      restartLine(pick.restartTest), '',
      `Engine restarts (kept copy): ${st?.restarts ?? 0}   Looks every 30 s: ${st?.looks ?? 0}, unanswered ${st?.failedLooks ?? 0}`,
      `City: ${Object.entries(st?.colos || {}).map(([c, n]) => `${c} ${n} looks`).join(', ') || '?'}`,
      `Paradex round trip (request on a ready connection, best of 3 every 5 min): median last hour ${rt.httpMs?.medianLastHour ?? '?'} ms, best ${rt.httpMs?.best ?? '?'} ms; network alone (TCP) ${rt.tcpMs?.medianLastHour ?? '?'} ms`,
      `Worst timer delay: ${st?.lagWorstMs ?? '?'} ms, delays over 1 s: ${st?.over1s ?? 0}   CPU: ${e.cpu?.pctSinceStart ?? '?'}% of one core (last 10 min ${e.cpu?.pctLast10Min ?? '?'}%)   memory ${e.memMb ?? '?'} MB`,
      `Paradex feed: ${f.messages ?? '?'} msgs, ${f.reconnects ?? '?'} reconnects, longest silence ${dur(f.longestQuietMs)}, decode errors ${f.decodeErrors ?? '?'}`,
      `Message age on arrival (our clock minus Paradex's, last minute): ${Object.entries(r.arrivalMinusParadexMs || {}).map(([k, a]) => `${k} p50 ${a.p50} / p99 ${a.p99} ms`).join('; ') || '?'}`,
      `Engine work per message: p50 ${r.workPerFrameUs?.p50 ?? '?'} µs, p99 ${r.workPerFrameUs?.p99 ?? '?'} µs   Engine up ${dur(e.upMs)}, code ${e.version ?? '?'}`);
  }
  const ev = [...(pick?.events || []), ...(st?.events || []).map((x) => ({ ...x, note: `${pick?.chosen}: ${x.note}` }))].sort((a, b) => b.t - a.t).slice(0, 30);
  L.push('', ev.length ? 'Events, newest first:' : 'No events yet.');
  for (const x of ev) L.push(`  ${iso(x.t)}  ${x.kind}: ${x.note}`);
  return L.join('\n');
}

const restartLine = (t) => {
  if (!t) return 'Restart test (on purpose, pass mark 30 s): not done yet (first round after the deploy).';
  if (t.error) return `Restart test (on purpose, pass mark 30 s): FAIL: ${t.error}`;
  return `Restart test (on purpose, pass mark ${PASS_MS / 1000} s): prices back ${(t.pricesMs / 1000).toFixed(1)} s after the stop (old copy gone after ${(t.stoppedMs / 1000).toFixed(1)} s, new copy answering after ${(t.answerMs / 1000).toFixed(1)} s), back in ${t.colo ?? '?'}: ${t.pricesMs <= PASS_MS ? 'PASS' : 'FAIL'}   (${iso(t.at)})`;
};

// ---- one copy's keeper object ----
export class RustBox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container?.running && ctx.container.setInactivityTimeout) {
      ctx.blockConcurrencyWhile?.(() => ctx.container.setInactivityTimeout(KEEP_MS).then(() => { this._keepSet = true; }, () => {}));
    }
  }

  look(now = Date.now()) {   // one look at a time (the 30 s alarm and the 10 min cron can meet)
    if (!this._looking) {
      const p = this.lookOnce(now).finally(() => { if (this._looking === p) this._looking = null; });
      this._looking = p;
    }
    return this._looking;
  }

  async lookOnce(now) {
    const c = this.ctx.container;
    if (!c) throw new Error('no container configured for RustBox');
    let st = (await this.ctx.storage.get('rt')) || {};
    if (this._stopped || st.stopped || now >= RUST_UNTIL) return this.stop(st);
    const look = {};
    if (!c.running) {
      c.start({ image: c.images.rust, instance: RUST_SIZE, enableInternet: true, env: { HOST_KIND: 'cloudflare' } });
      look.started = true; this._keepSet = false;
    }
    if (!this._keepSet && c.setInactivityTimeout) { try { await c.setInactivityTimeout(KEEP_MS); this._keepSet = true; } catch (e) { look.keepError = String(e?.message || e).slice(0, 80); } }
    try { look.status = await this.status(look.started ? READY_MS : 5000); } catch (e) { look.error = e.message || String(e); }
    // A stop that arrived while we waited wins (Gemini, PR #231): never save over it or set a new alarm.
    st = (await this.ctx.storage.get('rt')) || st;
    if (this._stopped || st.stopped) return this.stop(st);
    [st] = fold(st, look, now);
    st.running = true;
    await this.ctx.storage.put('rt', st);
    await this.ctx.storage.setAlarm(now + LOOK_MS);
    return st;
  }

  // PR #234: stop the container and start it again on purpose, then time how long until the engine has Paradex prices
  // (feed messages counted). Runs instead of a look (one at a time); the restart is noted, not counted as a fault.
  restartTest(now = Date.now()) {
    // Gemini (PR #234): wait for a look in progress (even a failed one), and only the last job clears the marker.
    const run = this._looking ? this._looking.catch(() => {}).then(() => this.restartOnce(now)) : this.restartOnce(now);
    const p = run.finally(() => { if (this._looking === p) this._looking = null; });
    this._looking = p;
    return p;
  }

  async restartOnce(now) {
    const c = this.ctx.container;
    let st = (await this.ctx.storage.get('rt')) || {};
    if (this._stopped || st.stopped) return { error: 'this copy is stopped' };
    const t0 = Date.now();
    if (c.running) await c.destroy();
    const stoppedMs = Date.now() - t0;
    let started = false;
    for (let i = 0; i < 20 && !started; i++) {   // a container being torn down may refuse a start for a moment
      if (this._stopped) return { error: 'stopped during the test' };
      try { c.start({ image: c.images.rust, instance: RUST_SIZE, enableInternet: true, env: { HOST_KIND: 'cloudflare' } }); started = true; } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
    if (!started) return { error: 'the container did not start again within 10 s' };
    this._keepSet = false;
    try { await c.setInactivityTimeout?.(KEEP_MS); this._keepSet = true; } catch { /* tried again at the next look */ }
    const port = c.getTcpPort(PORT);
    let answerMs = null, status = null;
    while (Date.now() - t0 < 120_000) {
      try {
        const r = await port.fetch('http://container/status', { signal: AbortSignal.timeout(2000) });
        if (r.ok) { const j = await r.json(); answerMs ??= Date.now() - t0; if ((j?.feed?.messages || 0) > 0) { status = j; break; } }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    const result = { at: now, stoppedMs, answerMs, pricesMs: status ? Date.now() - t0 : null, colo: colo(status?.engine?.where) };
    if (!status) return { ...result, error: 'no Paradex prices within 120 s' };
    st = (await this.ctx.storage.get('rt')) || st;
    if (this._stopped || st.stopped) { await this.stop(st); return result; }   // a stop during the test wins
    [st] = fold(st, { status, deliberate: result }, Date.now());
    st.running = true; st.restartTest = result;
    await this.ctx.storage.put('rt', st);
    await this.ctx.storage.setAlarm(Date.now() + LOOK_MS);
    return result;
  }

  async stop(st) {
    this._stopped = true;   // before any wait: a look in progress sees it
    try { if (this.ctx.container?.running) await this.ctx.container.destroy(); } catch { /* already gone */ }
    await this.ctx.storage.deleteAlarm?.();
    st = { ...st, stopped: true, running: false };
    await this.ctx.storage.put('rt', st);
    return st;
  }

  async status(waitMs) {
    const port = this.ctx.container.getTcpPort(PORT);
    const until = Date.now() + waitMs;
    for (;;) {
      try { const r = await port.fetch('http://container/status', { signal: AbortSignal.timeout(Math.max(1000, until - Date.now())) }); if (r.ok) return await r.json(); } catch (e) { if (Date.now() > until) throw e; }
      if (Date.now() > until) throw new Error(`no status in ${Math.round(waitMs / 1000)} s`);
      await new Promise((res) => setTimeout(res, 500));
    }
  }

  async alarm() { const st = (await this.ctx.storage.get('rt')) || {}; if (!st.stopped && !this._stopped) await this.look(); }

  async fetch(request) {
    const q = new URL(request.url).searchParams;
    let st;
    if (q.get('stop') === '1') st = await this.stop((await this.ctx.storage.get('rt')) || {});
    else if (q.get('look') === '1') st = await this.look();
    else if (q.get('restart') === '1') st = await this.restartTest();
    else st = (await this.ctx.storage.get('rt')) || {};
    return Response.json(st);
  }
}

// ---- the 10-minute round (called from the probe's cron): look at the copies, apply the pick, write the page ----
export async function rustRound(env, now = Date.now()) {
  if (!env.RUSTBOX || !env.ARCHIVE) return null;
  const box = (n) => env.RUSTBOX.getByName(n, { locationHint: 'apac-ne' });
  const call = async (n, q) => { try { return await (await box(n).fetch(`http://rust/?${q}`)).json(); } catch (e) { return { error: String(e?.message || e) }; } };
  let pick = null;
  try { const o = await env.ARCHIVE.get(`${PREFIX}pick.json`); if (o) pick = await o.json(); } catch { /* first round */ }
  const p0 = pick || { gen: 0, genAt: now };
  if (p0.endedAt && p0.allStopped) return null;   // test over and every copy confirmed stopped: nothing more to do
  // PR #234: once, the first round with a copy kept: the restart test (before the looks, so they see the new copy).
  if (p0.chosen && !p0.searching && !p0.restartTest && now < RUST_UNTIL) {
    const r = await call(p0.chosen, 'restart=1');
    p0.restartTest = r?.at ? r : { at: now, error: r?.error || 'no answer' };
    p0.events = [...(p0.events || []), { t: now, kind: 'restart test', note: restartLine(p0.restartTest) }];
  }
  // Look at (and start) every copy that should run now; the plan then says which ones stop.
  const want = now >= endOf(p0) ? [] : [...new Set([...(p0.chosen ? [p0.chosen] : []), ...(p0.chosen && !p0.searching ? [] : genNames(p0.gen)), p0.prev].filter(Boolean))];
  const states = Object.fromEntries(await Promise.all(want.map(async (n) => [n, await call(n, 'look=1')])));
  const views = Object.fromEntries(Object.entries(states).map(([n, s]) => [n, viewOf(s)]));
  const out = plan(p0, views, now);
  // Stop the others; a copy counts as stopped only once it says so (a failed stop is tried again next round).
  const stopped = await Promise.all(out.stop.map(async (n) => [n, await call(n, 'stop=1')]));
  for (const [n, s] of stopped) if (s?.stopped) { out.pick.done = [...(out.pick.done || []), n].slice(-300); if (!states[n]) states[n] = s; }
  if (out.pick.endedAt) out.pick.allStopped = stopped.every(([, s]) => s?.stopped);
  // A new round's copies start now, together (each may wait up to 45 s for its first answer).
  await Promise.all(out.run.filter((n) => !states[n]).map(async (n) => { states[n] = await call(n, 'look=1'); }));
  const keptName = out.pick.chosen;
  const keptState = keptName ? states[keptName] : null;
  await env.ARCHIVE.put(`${PREFIX}pick.json`, JSON.stringify(out.pick), { httpMetadata: { contentType: 'application/json' } });
  await env.ARCHIVE.put(`${PREFIX}latest.txt`, describe(out.pick, keptState, now), { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
  if (keptState) await env.ARCHIVE.put(`${PREFIX}latest.json`, JSON.stringify({ pick: out.pick, kept: keptState }), { httpMetadata: { contentType: 'application/json' } });
  return out;
}
