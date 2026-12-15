// cro-do.js: the CRO Durable Object, its own object beside the pause flag (Control), in the engine's region.
// It is the referee of cro.js (CroDesk) with its bookkeeping kept in storage, so it survives restarts and deploys,
// and it lives apart from the engine: if the engine freezes, the CRO's state and its record of every level change
// stay readable. The engine reports each scope's equity every 30 s and gets back the tickets (valid 3 min); with no
// fresh ticket the engine's own gate pauses (cro.js CroGate). The CRO never places, changes or cancels an order.
//
// PR #164: it also speaks and acts on its own, independent of the engine:
//   - alerts on the real account's level changes (shrink, pause: WARNING; flatten: CRITICAL; back to allow: INFO),
//     and on a paper scope reaching flatten (INFO); every change goes to the technical log and the black box;
//   - the real account at flatten (90%): the CRO sets the pause flag itself (Control /halt?by=cro). Positions are
//     not closed by it: /flatten does that (the live order path stays locked);
//   - its own minute alarm: when the engine has not reported for TICKET_MS, every ticket has expired (no new risk
//     anywhere) and it says so once (CRITICAL since PR #173), and once more when the reports are back (INFO).
import { DurableObject } from 'cloudflare:workers';
import { CroDesk, TICKET_MS } from './cro.js';
import { slot, controlCall, blackbox, paradex, engineName, timed, refreshLeader, engineId } from './common.js';
import { guardianCancel, guardianText, restartText, GUARD_SILENT_MS, GUARD_CHECK_MS } from './guardian.js';
import { alert } from './telegram.js';
import { cfStatus } from './cf-health.js';
import { captureSilentEngine } from './cpu-capture.js';

const EVENTS_KEEP = 200;
// PR #177: after this long without a report, the standby engine slot (ENGINE_STANDBY_SLOT) takes over, at most once
// per FAILOVER_GAP_MS (no ping-pong if both are down).
export const FAILOVER_MS = 180_000;
export const FAILOVER_GAP_MS = 30 * 60_000;
const GUARD_TRIES = 3;               // PR #209: tries per silence, one per alarm
const ALARM_MS = GUARD_CHECK_MS;   // PR #175: every 20 s (was 60 s), so the guardian acts ~60-80 s after the engine's last report

export const croName = (env) => `cro${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.CONTROL_SLOT)}`;
export const croStub = (env) => (env.CRO ? env.CRO.get(env.CRO.idFromName(croName(env)), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined) : null);

const pct = (x) => `${Math.round(100 * (x || 0))}%`;
const usd = (x) => (Number.isFinite(x) ? `$${x.toFixed(2)}` : '?');

// What is said for one level change (null = nothing sent, the technical log only).
export function croMessage(c, book) {
  const real = c.scope === 'account';
  if (c.start) return null;
  if (!real && c.to !== 'flatten') return null;
  const L = book?.limits || {};
  const used = `${pct(book?.used)} of the ${book?.rule || 'limit'} used (daily loss limit ${usd(L.dailyLossUsd)}, max drawdown ${usd(L.maxDrawdownUsd)}${L.plan ? `, ${L.plan}` : ''}); equity ${usd(c.equity)}`;
  const who = real ? 'real account' : `paper ${c.scope}`;
  if (c.to === 'flatten') {
    return real
      ? { level: 'critical', text: `CRO FLATTEN (real account): ${used}. The CRO has PAUSED the bot. Positions are untouched: /flatten closes them.` }
      : { level: 'info', text: `CRO flatten (${who}): ${used}. Its position is being closed on paper.` };
  }
  if (c.to === 'pause') return { level: 'warning', text: `CRO PAUSE (${who}): ${used}. No new risk: only orders that reduce the position.` };
  if (c.to === 'shrink') return { level: 'warning', text: `CRO SHRINK (${who}): ${used}. Half size, quotes 1.5x wider, q* at most half.` };
  return { level: 'info', text: `CRO back to normal (${who}): ${used}.` };
}

// PR #173: the engine-silent alert and its all-clear, in plain words, with Malta times (UTC+1).
const hm = (t) => new Date(t + 3_600_000).toISOString().slice(11, 16);
export function silentText(last, now) {
  return `ENGINE SILENT: no report to the CRO since ${hm(last)} (${Math.round((now - last) / 60_000)} min). Every ticket has expired, so nothing may add risk (paper and live). `
    + 'Most likely the engine is stuck in its own code (PR #183: 6 times 3-7 Dec, 17-96 min); Cloudflare has reset it by itself each time. '
    + 'A CPU profile is taken automatically if CF_PROFILE_TOKEN is set. Details: /incidents.';
}
export const backText = (since, t) => `CRO: the engine reports again (silent alert raised at ${hm(since)}, back at ${hm(t)}); fresh tickets sent.`;

// PR #216: the CRO's /alive check of the engine (watchEngine below).
export const ALIVE_WAIT_MS = 5000;
export const ALIVE_WHAT = 'engine alive';
// A black-box row when the engine copy was replaced, decided at the first answer after it: was = the boot seen before,
// boot = the boot now, pending = the error the kept stub gave in between (Cloudflare's reason), if any. A stub
// error followed by the SAME copy was only a broken link: no row.
export function resetRow({ was, boot, pending = null, now = Date.now() }) {
  if (!was || !boot || boot === was) return null;
  return [now, 'warning', 'engine_reset', 'cro', { error: pending, prevUpMs: Math.max(0, boot - was), boot }];
}
// A silence that is only a restart: the engine answered recently with a copy born after its last report.
export const isRestartSilence = ({ last, now, aliveAt, boot }) => Boolean(aliveAt && boot && now - aliveAt <= 30_000 && boot > last);

export class Cro extends DurableObject {
  // RPC from the engine. reports: [{ scope, equity, limits | plan, base, capUsd, session, label }].
  // Returns { tickets, changes }: one ticket per scope, and the level changes of this report.
  // meta (PR #205): { boot } = when the reporting engine started; a new value = the engine restarted (restartGuard).
  async report(reports, t = Date.now(), meta = null) {
    const st = this.ctx.storage;
    if (meta?.boot) {
      const prev = await st.get('engineBoot');
      if (prev !== meta.boot) {
        await st.put('engineBoot', meta.boot);
        if (prev) {   // the very first boot this CRO sees is only remembered
          const job = this.restartGuard(t - ((await st.get('lastReportAt')) || t)).catch((e) => console.log(JSON.stringify({ event: 'cro.restart_guard_failed', level: 'error', error: String(e?.message || e).slice(0, 200) })));
          if (this.ctx.waitUntil) this.ctx.waitUntil(job);   // in the background: the engine gets its tickets at once
        }
      }
    }
    const desk = new CroDesk((await st.get('books')) || {}, (await st.get('holds')) || {});
    const out = desk.report(reports, t);
    const events = (await st.get('events')) || [];
    for (const c of out.changes) events.push(c);
    const silent = await st.get('silentSince');
    if (await st.get('guardedAt')) await st.delete('guardedAt');   // PR #175: the guardian may act again next time
    if (await st.get('guardTries')) await st.delete('guardTries');   // PR #209: and gets its tries back
    if (await st.get('profiledAt')) await st.delete('profiledAt');   // PR #183: the next silence gets its own CPU profile
    await st.put({ books: desk.books, events: events.slice(-EVENTS_KEEP), lastReportAt: t });
    if (silent) { await st.delete('silentSince'); await this.say({ level: 'info', text: backText(silent, t) }); }
    if (!(await st.getAlarm())) await st.setAlarm(Date.now() + ALARM_MS);
    for (const c of out.changes) {
      if (c.start) continue;
      console.log(JSON.stringify({ event: 'cro.level', scope: c.scope, from: c.from, to: c.to, used: c.used, rule: c.rule, level: c.to === 'flatten' || c.to === 'pause' ? 'warning' : 'info' }));
      const bb = blackbox(this.env);
      if (bb && c.scope === 'account') bb.incidents([[t, c.to === 'flatten' ? 'critical' : 'warning', `cro_${c.to}`, 'cro', { from: c.from, used: c.used, rule: c.rule }]]).catch(() => {});
      if (c.scope === 'account' && c.to === 'flatten') await controlCall(this.env, '/halt?by=cro').catch((e) => console.log(JSON.stringify({ event: 'cro.halt_failed', error: String(e?.message || e) })));
      const m = croMessage(c, desk.books[c.scope]);
      if (m) await this.say(m);
    }
    return out;
  }

  async say(m) { try { await alert(this.env, m.level, m.text); } catch { /* an alert that fails never stops the CRO */ } }

  // Every minute while it has ever been asked: has the engine gone silent (its tickets all expired)?
  async alarm() {
    const st = this.ctx.storage, now = Date.now();
    const last = await st.get('lastReportAt');
    // PR #175: the guardian, once per silence: after GUARD_SILENT_MS without a report, if the bot is not paused,
    // pause it and take our LIMIT orders off Paradex (stop losses untouched). See guardian.js.
    // PR #209 (audit): a try that fails (Paradex error, or quotes still open, or the pause not confirmed) is tried
    // again at the next alarm (20 s later), up to GUARD_TRIES times per silence. It used to give up after one try.
    if (last && now - last > GUARD_SILENT_MS && !(await st.get('guardedAt'))) {
      const tries = ((await st.get('guardTries')) || 0) + 1;
      await st.put('guardTries', tries);
      const final = tries >= GUARD_TRIES;
      let done = false, threw = false;
      try {
        const r = await this.guard(now - last, { retry: tries > 1, final });
        done = Boolean(r?.skipped || (r?.halted && r?.left === 0));
      } catch (e) { threw = true; console.log(JSON.stringify({ event: 'cro.guardian_failed', level: 'error', tries, error: String(e?.message || e).slice(0, 200) })); }
      // Gemini review of PR #209: if the engine reported while guard() waited on Paradex, that silence is over and
      // report() already cleared the marks; writing guardedAt now would make the guardian skip the NEXT silence.
      if ((await st.get('lastReportAt')) === last) {
        if (done || final) await st.put('guardedAt', now);
        if (final && threw) await this.say({ level: 'critical', text: `GUARDIAN: the engine is silent and ${GUARD_TRIES} tries to take our quotes off Paradex failed. Use /killall in the app, or act on Paradex directly.` }).catch(() => {});
      }
    }
    // PR #183: once per silence, a 20 s CPU profile of the silent engine, kept in R2 (cpu-capture.js). In the
    // background (it takes ~20 s); off unless CF_PROFILE_TOKEN is set; never trades, never alerts.
    // PR #216 (Thierry's 9 Dec ask): no snapshot when the silence is only a restart (a deploy or a Cloudflare reset):
    // the engine answered /alive in the last 30 s with a copy started after its last report.
    if (last && now - last > GUARD_SILENT_MS && !(await st.get('profiledAt'))) {
      await st.put('profiledAt', now);
      if (!isRestartSilence({ last, now, aliveAt: this._aliveAt, boot: this._engBoot })) {
        const job = this.profile(now - last).catch(() => {});
        if (this.ctx.waitUntil) this.ctx.waitUntil(job);
      }
    }
    // PR #216: is the engine still the same copy? Asked on a stub kept between alarms (background, read-only).
    { const job = this.watchEngine(now).catch(() => {}); if (this.ctx.waitUntil) this.ctx.waitUntil(job); }
    // PR #177: the standby engine takes over after FAILOVER_MS of silence (only if ENGINE_STANDBY_SLOT is set).
    if (last && now - last > FAILOVER_MS && this.env.ENGINE_STANDBY_SLOT && now - ((await st.get('lastFailoverAt')) || 0) > FAILOVER_GAP_MS) {
      await st.put('lastFailoverAt', now);
      try { await this.failover(now - last); } catch (e) { console.log(JSON.stringify({ event: 'cro.failover_failed', level: 'error', error: String(e?.message || e).slice(0, 200) })); }
    }
    if (last && now - last > TICKET_MS && !(await st.get('silentSince'))) {
      await st.put('silentSince', now);
      // PR #173: CRITICAL, not WARNING. 7 Dec a freeze lasted 34 min (PR #183: the engine stuck at ~100% CPU in its own code, not Cloudflare); this is the
      // first alert that sees it (~3 min), the watchdog's own CRITICAL waits for the next 10-min check.
      await this.say({ level: 'critical', text: `${silentText(last, now)}\n${(await cfStatus()).line}` });   // PR #174: + Cloudflare's status page
      const bb = blackbox(this.env);
      if (bb) await bb.incidents([[now, 'critical', 'cro_silent', 'cro', { lastReportAt: last }]]).catch(() => {});
    }
    await st.setAlarm(now + ALARM_MS);
  }

  // PR #175: the guardian's action. Skipped when the bot is already paused (no live quotes) or has no Paradex account.
  async guard(silentMs, { retry = false, final = true } = {}) {
    const env = this.env;
    const flag = await controlCall(env, '').catch(() => null);
    const bb = blackbox(env);
    // On a retry the pause flag is usually our own (the first try set it), so it is no reason to stop.
    if ((flag?.halted && !retry) || !env.PARADEX_ACCOUNT) {
      if (bb) await bb.incidents([[Date.now(), 'info', 'guardian_idle', 'cro', { silentMs, why: flag?.halted ? 'bot paused' : 'no Paradex account' }]]).catch(() => {});
      return { skipped: true };
    }
    const r = await guardianCancel({ px: (this.px || paradex)(env, { kill: true }), market: env.MARKET, halt: () => controlCall(env, '/halt?by=guardian'),
      bps: Number(env.DISASTER_STOP_BPS || 0) || undefined });
    if (bb) await bb.incidents([[Date.now(), 'critical', 'guardian', 'cro', { silentMs, ...r }]]).catch(() => {});
    // PR #209 (Gemini review): one CRITICAL alert per silence. A try that did not finish (quotes still open, or the
    // pause not confirmed) is retried in 20 s without an alert; the last try always alerts.
    if (final || (r.halted && r.left === 0)) await this.say({ level: 'critical', text: guardianText(r, silentMs) });
    return r;
  }

  // PR #205: the engine restarted (see guardian.js restartText). The same steps as the guardian, only when the bot is
  // running and has a Paradex account. After a freeze the guardian has usually paused it already: then nothing to do.
  async restartGuard(gapMs) {
    const env = this.env;
    const flag = await controlCall(env, '').catch(() => null);
    const bb = blackbox(env);
    if (flag?.halted || !env.PARADEX_ACCOUNT) {
      if (bb) await bb.incidents([[Date.now(), 'info', 'restart_guard_idle', 'cro', { gapMs, why: flag?.halted ? 'bot paused' : 'no Paradex account' }]]).catch(() => {});
      return { skipped: true };
    }
    const r = await guardianCancel({ px: (this.px || paradex)(env, { kill: true }), market: env.MARKET, halt: () => controlCall(env, '/halt?by=restart'),
      bps: Number(env.DISASTER_STOP_BPS || 0) || undefined });
    if (bb) await bb.incidents([[Date.now(), 'critical', 'restart_guard', 'cro', { gapMs, ...r }]]).catch(() => {});
    await this.say({ level: 'critical', text: restartText(r, gapMs) });
    return r;
  }

  // PR #183: the silent engine's CPU profile (cpu-capture.js), noted in the black box whatever happens.
  async profile(silentMs) {
    const env = this.env;
    if (!env.ENGINE) return { skipped: 'no ENGINE binding' };
    await refreshLeader(env).catch(() => null);
    const actor = engineId(env).toString();
    const r = await (this.capture || captureSilentEngine)({ env, actor, silentMs });
    console.log(JSON.stringify({ event: 'cro.engine_profile', level: r.error ? 'warning' : 'info', ...r }));
    const bb = blackbox(env);
    if (bb) await bb.incidents([[Date.now(), r.key ? 'warning' : 'info', 'engine_profile', 'cro', r]]).catch(() => {});
    return r;
  }

  // PR #216: every 20 s, ask the leading engine when its copy started (/alive), on a stub kept between alarms.
  // When Cloudflare replaces the engine, a kept stub fails with Cloudflare's own reason (memory limit, code update,
  // lost connection...): that text goes to the black box, which is how we learn why the engine restarts. A copy that
  // changed with no error is recorded too. A slow answer (a busy or frozen engine) is not a restart: other alarms cover it.
  async watchEngine(now = Date.now()) {
    const env = this.env;
    if (!env.ENGINE) return null;
    await refreshLeader(env).catch(() => null);
    const id = engineId(env);
    if (!this._eng || this._engId !== id.toString()) {
      this._eng = env.ENGINE.get(id, env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
      if (this._engId && this._engId !== id.toString()) this._engBoot = null;   // another slot leads: a new watch
      this._engId = id.toString();
    }
    const was = this._engBoot;
    let boot = null;
    try { boot = (await (await timed(this._eng.fetch('https://engine/alive'), ALIVE_WAIT_MS, ALIVE_WHAT)).json())?.boot ?? null; }
    catch (e) {
      const error = String(e?.message || e).slice(0, 200);
      if (error.startsWith(ALIVE_WHAT)) return null;   // slow or frozen, not replaced: the silence alarms cover it
      if (!this._engErr) this._engErr = error;   // Cloudflare's reason; the row is written once the new copy answers
      this._eng = null;   // a broken stub is replaced next time (the boot seen before is kept)
      console.log(JSON.stringify({ event: 'cro.engine_stub_error', level: 'warning', error }));
      return null;
    }
    if (!boot) return null;
    const row = resetRow({ was, boot, pending: this._engErr || null, now });
    this._engBoot = boot; this._aliveAt = now; this._engErr = null;
    if (row) {
      console.log(JSON.stringify({ event: 'cro.engine_reset', level: 'warning', ...row[4] }));
      const bb = blackbox(env);
      if (bb) await bb.incidents([row]).catch(() => {});
    }
    return row;
  }

  // PR #177: hand the lead to the other slot (home <-> standby), which also pauses the bot, then wake the new engine.
  async failover(silentMs) {
    const env = this.env;
    const flag = await controlCall(env, '');
    const fromSlot = flag?.leader ?? env.ENGINE_SLOT;
    const toHome = String(fromSlot) === String(env.ENGINE_STANDBY_SLOT);
    const toSlot = toHome ? env.ENGINE_SLOT : env.ENGINE_STANDBY_SLOT;
    const after = await controlCall(env, `/leader?to=${toHome ? 'home' : encodeURIComponent(toSlot)}&by=cro`);
    let woke = 'yes';
    try {
      const stub = env.ENGINE.get(env.ENGINE.idFromName(engineName({ ...env, ENGINE_SLOT: toSlot })), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
      const r = await timed(stub.fetch('https://engine/state'), 15_000, 'new engine');
      if (!r.ok) woke = `HTTP ${r.status}`;
    } catch (e) { woke = String(e?.message || e).slice(0, 80); }
    const bb = blackbox(env);
    if (bb) await bb.incidents([[Date.now(), 'critical', 'failover', 'cro', { from: fromSlot, to: toSlot, silentMs, woke, halted: Boolean(after?.halted) }]]).catch(() => {});
    await this.say({ level: 'critical', text: `FAILOVER: the engine (slot ${fromSlot}) has been silent ${Math.round(silentMs / 60_000)} min, so the standby engine (slot ${toSlot}) now leads. `
      + `New engine started: ${woke}. The bot is PAUSED (${after?.halted ? 'confirmed' : 'NOT confirmed'}); the old engine stands down if it wakes. `
      + 'Check /feed and /status, then /resume. /leader shows or changes which slot leads.' });
    return { from: fromSlot, to: toSlot, woke };
  }

  // Read-only: every scope's bookkeeping and level, the last level changes, when the engine last reported.
  async state() {
    const st = this.ctx.storage;
    return { books: (await st.get('books')) || {}, holds: (await st.get('holds')) || {}, events: ((await st.get('events')) || []).slice(-50),
      lastReportAt: (await st.get('lastReportAt')) || null, silentSince: (await st.get('silentSince')) || null };
  }

  async fetch() { return Response.json(await this.state()); }
}

// The /cro answer (fixed-width text, Telegram and the app). s: state(); gate: the engine's CroGate status or null.
export function describeCro(s, gate = null, now = Date.now()) {
  const n = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '-');
  const ago = (t) => (t ? `${Math.max(0, Math.round((now - t) / 1000))} s ago` : 'never');
  const lines = ['CRO (risk officer): can only reduce risk. 60% of a limit used = shrink, 80% = pause, 90% = flatten.', ''];
  lines.push(`Last report from the engine: ${ago(s?.lastReportAt)}${s?.silentSince ? ' — ENGINE SILENT: every ticket expired, no new risk' : ''}`);
  if (gate) lines.push(`Engine's copy of the tickets: received ${ago(gate.receivedAt)}`);
  const books = Object.entries(s?.books || {}).sort(([a], [b]) => (a === 'account' ? -1 : b === 'account' ? 1 : a < b ? -1 : 1));
  if (!books.length) { lines.push('', 'No scope reported yet.'); return lines.join('\n'); }
  lines.push('', `${'scope'.padEnd(13)}${'level'.padEnd(9)}${'used'.padStart(6)}${'day$'.padStart(9)}${'dd$'.padStart(9)}${'limit/d'.padStart(9)}${'limit dd'.padStart(9)}`);
  for (const [k, b] of books) {
    const L = b.limits || {};
    const lvl = gate?.scopes?.[k]?.level && gate.scopes[k].level !== b.level ? `${gate.scopes[k].level}*` : b.level;
    lines.push(`${k.slice(0, 12).padEnd(13)}${String(lvl).padEnd(9)}${`${Math.round(100 * (b.used || 0))}%`.padStart(6)}${n(b.equity - b.dayStart).padStart(9)}${n(b.equity - b.start).padStart(9)}${n(L.dailyLossUsd).padStart(9)}${n(L.maxDrawdownUsd).padStart(9)}`);
  }
  lines.push('day$ = equity change since 00:00 UTC; dd$ = since the start (paper: since the engine started). * = the engine sees a newer level between reports.');
  const plan = books.find(([, b]) => b.limits?.plan)?.[1]?.limits?.plan;
  if (plan) lines.push(`Plan: ${plan}. Real account: MAX_DAILY_LOSS stays an extra dollar cap (the smaller wins).`);
  const ev = (s?.events || []).filter((e) => !e.start).slice(-8);
  if (ev.length) {
    lines.push('', 'Last level changes (UTC):');
    for (const e of ev) lines.push(`  ${new Date(e.t).toISOString().slice(5, 16).replace('T', ' ')}  ${e.scope}: ${e.from} -> ${e.to}${e.used != null ? ` (${Math.round(100 * e.used)}% of the ${e.rule})` : ''}`);
  }
  return lines.join('\n');
}
