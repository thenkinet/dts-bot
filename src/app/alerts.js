// alerts.js: what the DTS app does with an alert (PR #111, step 3 of the own-app plan).
//
//   ● CRITICAL  pushed at once (high urgency), then again every 5 min, at most 3 more times, until "Seen"
//               (tapping the notification, or Seen in the app's inbox)
//   ▲ WARNING   pushed once; the same kind again within 10 min goes to the inbox only
//   ■ INFO      inbox only (no buzz), except the daily test and results you asked for
//   Daily test  08:00 UTC+1 (Thierry, 2026-12-04). The phone confirms each push it receives; no confirmation
//               by 08:30 UTC+1 -> Telegram says app alerts are broken (iOS can drop a subscription).
//
// Everything is kept in AppDesk storage (s = memoryStore). The inbox keeps 30 days.
// PR #197 (9 Dec 2026): the app is the ONLY channel; Telegram is a silent emergency backup that speaks only when
// the app shows it cannot reach Thierry: the daily test unconfirmed (above), a CRITICAL that reached no phone,
// or a CRITICAL still not seen 5 min after its last reminder (20 min after it was raised).

import { LEVELS, levelOf, alertText } from '../notify.js';
import { randomId } from './passkey.js';
import { makeVapid, sendPush, okEndpoint } from './webpush.js';

export const REPEAT_MS = 5 * 60_000, REPEATS = 3;
export const GROUP_MS = 10 * 60_000;
export const INBOX_MS = 30 * 86_400_000;
export const HEARTBEAT_UTC_MIN = 7 * 60;          // 07:00 UTC = 08:00 UTC+1
export const HEARTBEAT_CHECK_MS = 30 * 60_000;    // confirmation expected within 30 min
export const GUARD_KEY = 'guard:alive';           // the guard's last "I am alive" (alarms-door.js)
export const GUARD_LATE_MS = 60 * 60_000;         // it says so at 07:55 UTC+1; older than this at the daily test = missing
const pad = (t) => String(t).padStart(15, '0');
const strip = (t) => String(t).replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// The kind of an alert, for grouping: what comes before the first ":" ("FEED STALE", "LIQUIDITY", ...).
export const kindOf = (text) => strip(text).split('\n')[0].split(':')[0].trim().slice(0, 40);

// Next 07:00 UTC strictly after t.
export function nextHeartbeat(t) {
  const d = new Date(t), at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + HEARTBEAT_UTC_MIN * 60_000;
  return at > t ? at : at + 86_400_000;
}
// "08:00" in UTC+1 (Thierry's rule for every time shown).
const hm1 = (t) => new Date(t + 3_600_000).toISOString().slice(11, 16);

export class AppAlerts {
  // s: memoryStore over the Durable Object's storage. telegram(text): sends a Telegram message (fallback).
  // backup(text): the Telegram emergency backup (PR #197), for a CRITICAL the phones did not get or did not see.
  constructor(s, { now = () => Date.now(), fetchFn = (...a) => fetch(...a), telegram = async () => false, backup = async () => false, log = (x) => console.log(x) } = {}) {
    Object.assign(this, { s, now, fetchFn, telegram, backup, log });
  }

  async vapid() {
    let v = await this.s.get('vapid');
    if (!v) { v = await makeVapid(); await this.s.put('vapid', v); }
    return v;
  }
  async publicKey() { return (await this.vapid()).publicKey; }

  async subscribe(sub, credId, subject) {
    if (!sub || !okEndpoint(sub.endpoint) || typeof sub.keys?.p256dh !== 'string' || typeof sub.keys?.auth !== 'string') throw new Error('not a push subscription from a known push service');
    const id = await idOf(sub.endpoint), t = this.now();
    await this.s.put(`sub:${id}`, { id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, credId, createdAt: t, lastOkAt: null, lastAckAt: null });
    await this.s.put('meta:subject', subject);
    await this.ensureHeartbeat();
    return id;
  }
  async unsubscribe(endpoint) { await this.s.del(`sub:${await idOf(endpoint)}`); }
  async subs() { return (await this.s.list('sub:')).map(([, v]) => v); }

  // Push one message to every phone. Dead subscriptions (404/410) are removed.
  async pushAll(msg, { urgency = 'normal', ttl = 3600, title } = {}) {
    const subs = await this.subs();
    if (!subs.length) return { sent: 0, failed: 0, gone: 0 };
    const vapid = await this.vapid(), subject = (await this.s.get('meta:subject')) || 'https://dts.invalid';
    const L = LEVELS[msg.level];
    const payload = { id: msg.id, level: msg.level, title: title || `${L.mark} ${L.word}`, body: strip(msg.text).slice(0, 400), url: '/m#inbox' };
    const out = { sent: 0, failed: 0, gone: 0 };
    await Promise.all(subs.map(async (sub) => {
      try {
        const r = await sendPush(sub, payload, { vapid, subject, urgency, ttl, fetchFn: this.fetchFn, now: this.now() });
        if (r.ok) { out.sent++; await this.s.put(`sub:${sub.id}`, { ...sub, lastOkAt: this.now() }); }
        else if (r.gone) { out.gone++; await this.s.del(`sub:${sub.id}`); }
        else { out.failed++; this.log(JSON.stringify({ event: 'push.refused', status: r.status })); }
      } catch (e) { out.failed++; this.log(JSON.stringify({ event: 'push.failed', error: String(e?.message || e) })); }
    }));
    return out;
  }

  async addInbox(level, text, extra = {}) {
    // A running number after the time keeps the order of alerts raised in the same millisecond.
    const seq = ((await this.s.get('meta:seq')) || 0) + 1;
    await this.s.put('meta:seq', seq);
    const t = this.now(), id = randomId(12), key = `inbox:${pad(t)}:${String(seq).padStart(9, '0')}:${id}`;
    const msg = { id, level, text: String(text).slice(0, 4000), at: t, pushed: false, deliveredAt: null, seenAt: null, ...extra };
    await this.s.put(key, msg, INBOX_MS);
    await this.s.put(`msg:${id}`, key, INBOX_MS);
    return { key, msg };
  }
  async update(id, change) {
    const key = await this.s.get(`msg:${id}`);
    const msg = key ? await this.s.get(key) : null;
    if (!msg) return null;
    const next = { ...msg, ...change(msg) };
    await this.s.put(key, next, Math.max(1, msg.at + INBOX_MS - this.now()));
    return next;
  }

  // One alert from the bot (worker.js alert()).
  async alert(level, text) {
    const lvl = levelOf(level), t = this.now();
    const { msg } = await this.addInbox(lvl, text);
    let push = lvl === 'critical';
    if (lvl === 'warning') {
      const g = `group:${kindOf(text)}`;
      if (!(await this.s.get(g))) { push = true; await this.s.put(g, t, GROUP_MS); }
    }
    if (!push) return { id: msg.id, pushed: false };
    const r = await this.pushAll(msg, { urgency: lvl === 'critical' ? 'high' : 'normal', ttl: lvl === 'critical' ? 3600 : 1800 });
    await this.update(msg.id, () => ({ pushed: r.sent > 0 }));
    if (lvl === 'critical') await this.s.put(`due:${pad(t + REPEAT_MS)}:repeat:${msg.id}`, { id: msg.id, n: 1 });
    // PR #197: a CRITICAL that reached no phone at all goes to the Telegram backup at once.
    if (lvl === 'critical' && r.sent === 0) await this.sendBackup(msg, `no phone received it (${(await this.subs()).length} signed up, ${r.failed} refused, ${r.gone} dropped by Apple)`);
    return { id: msg.id, pushed: r.sent > 0, ...r };
  }

  // The phone's service worker confirms each push it showed. No sign-in needed: the id is random and only
  // marks "delivered".
  async ack(id) {
    const m = await this.update(id, (x) => ({ deliveredAt: x.deliveredAt || this.now() }));
    const hb = await this.s.get('hb:last');
    if (hb && hb.id === id && !hb.ackedAt) await this.s.put('hb:last', { ...hb, ackedAt: this.now() });
    return Boolean(m);
  }
  async seen(id) { return Boolean(await this.update(id, (x) => ({ seenAt: x.seenAt || this.now() }))); }

  async inbox(limit = 60) {
    const rows = await this.s.list('inbox:');
    return rows.slice(-limit).reverse().map(([, m]) => ({ ...m, text: strip(m.text), mark: LEVELS[m.level]?.mark }));
  }
  async status() {
    const subs = await this.subs(), hb = await this.s.get('hb:last');
    return { phones: subs.length, lastOkAt: Math.max(0, ...subs.map((x) => x.lastOkAt || 0)) || null, heartbeat: hb || null, nextHeartbeat: nextHeartbeat(this.now()) };
  }

  async test() {
    const { msg } = await this.addInbox('info', 'Test alert: alerts reach this phone.', { test: true });
    const r = await this.pushAll(msg, { title: `${LEVELS.info.mark} TEST` });
    await this.update(msg.id, () => ({ pushed: r.sent > 0 }));
    return r;
  }

  async ensureHeartbeat() {
    if ((await this.s.list('due:')).some(([k]) => k.endsWith(':heartbeat'))) return;
    await this.s.put(`due:${pad(nextHeartbeat(this.now()))}:heartbeat`, {});
  }

  // Durable Object alarm: run what is due, return when to wake next (or null).
  async onAlarm() {
    const t = this.now();
    for (const [k, v] of await this.s.list('due:')) {
      const at = Number(k.slice(4, 19)), what = k.slice(20);
      if (at > t) break;
      await this.s.del(k);
      try {
        if (what === 'heartbeat') await this.heartbeat(at);
        else if (what === 'hbcheck') await this.heartbeatCheck(v);
        else if (what.startsWith('repeat:')) await this.repeat(v);
        else if (what.startsWith('unseen:')) await this.unseen(v);
      } catch (e) { this.log(JSON.stringify({ event: 'app.alarm_failed', what, error: String(e?.message || e) })); }
    }
    if ((await this.subs()).length) await this.ensureHeartbeat();
    return this.nextWake();
  }
  async nextWake() {
    const first = (await this.s.list('due:'))[0];
    return first ? Number(first[0].slice(4, 19)) : null;
  }

  async repeat({ id, n }) {
    const key = await this.s.get(`msg:${id}`), msg = key ? await this.s.get(key) : null;
    if (!msg || msg.seenAt) return;
    await this.pushAll(msg, { urgency: 'high', title: `${LEVELS.critical.mark} CRITICAL (reminder ${n}/${REPEATS})` });
    if (n < REPEATS) await this.s.put(`due:${pad(this.now() + REPEAT_MS)}:repeat:${id}`, { id, n: n + 1 });
    else await this.s.put(`due:${pad(this.now() + REPEAT_MS)}:unseen:${id}`, { id });   // PR #197: last chance, then Telegram
  }
  // PR #197: still not seen 5 min after the last reminder -> the Telegram backup.
  async unseen({ id }) {
    const key = await this.s.get(`msg:${id}`), msg = key ? await this.s.get(key) : null;
    if (!msg || msg.seenAt) return;
    await this.sendBackup(msg, `not seen in the app after ${REPEATS} reminders`);
  }
  async sendBackup(msg, why) {
    this.log(JSON.stringify({ event: 'app.backup', id: msg.id, why }));
    try { await this.backup(`${alertText(msg.level, strip(msg.text))}\n(The DTS app: ${why}. Open the app and tap Seen.)`); }
    catch (e) { this.log(JSON.stringify({ event: 'app.backup_failed', error: String(e?.message || e) })); }
  }

  async heartbeat(at) {
    if (!(await this.subs()).length) return;
    // Before the guard is installed there is no word of it, and nothing to miss.
    const guard = await this.s.get(GUARD_KEY), late = Boolean(guard) && this.now() - guard.at > GUARD_LATE_MS;
    const { msg } = await this.addInbox('info', `Daily test alert (${hm1(at)} UTC+1): alerts reach this phone.${guard && !late ? ` ${guard.text}` : ''}`, { test: true });
    const r = await this.pushAll(msg, { title: `${LEVELS.info.mark} DTS daily test`, ttl: 6 * 3600 });
    await this.s.put('hb:last', { id: msg.id, at, sent: r.sent, gone: r.gone, ackedAt: null });
    await this.s.put(`due:${pad(at + HEARTBEAT_CHECK_MS)}:hbcheck`, { id: msg.id });
    if (late) await this.alert('warning', `The guard did not say that it is alive. Last heard ${Math.round((this.now() - guard.at) / 3_600_000)} hours ago`);
  }
  async heartbeatCheck({ id }) {
    const hb = await this.s.get('hb:last');
    if (!hb || hb.id !== id || hb.ackedAt) return;
    const text = `App alerts did NOT reach your phone: the daily test at ${hm1(hb.at)} UTC+1 was not confirmed (${hb.sent} sent${hb.gone ? `, ${hb.gone} phone(s) dropped by Apple` : ''}). Open the DTS app from the home screen and tap "Turn on alerts".`;
    await this.addInbox('warning', text);
    await this.telegram(alertText('warning', text));
  }
}

async function idOf(endpoint) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint)));
  return [...d.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
