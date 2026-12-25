// desk.js: AppDesk, the DTS app's own small store (PR #109; alerts and Web Push PR #111). A Durable Object
// with no feed: it holds the passkeys' PUBLIC keys, one-time setup links, sign-in challenges, the phones'
// push subscriptions, the alert inbox and the daily-test timer. It never trades. It is kept apart from Control
// (read before every order) and from the Engine (the trading thread): the engine hands an alert over and does
// not wait for Apple. With the planned desk Worker it moves there.
//
// Called by the Worker over Durable Object RPC. Every value may carry an expiry; expired values read as absent.
import { DurableObject } from 'cloudflare:workers';
import { memoryStore } from './store.js';
import { AppAlerts, GUARD_KEY } from './alerts.js';
import { VERSION } from '../version.js';
import { TELEGRAM_BACKUP } from '../notify.js';

export const RESULT_KEEP_MS = 7 * 24 * 3600_000;

export class AppDesk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = memoryStore(ctx.storage);
    // PR #197: Telegram is off; it is only the emergency backup (telegram.js TELEGRAM_BACKUP). In the old mode
    // (TELEGRAM_ON) Telegram already has every alert, so the backup stays quiet there.
    const on = env?.TELEGRAM_ON === 'on';
    this.alerts = new AppAlerts(this.s, {
      telegram: (text) => (on || TELEGRAM_BACKUP ? this.telegram(on ? text : `BACKUP · ${text}`) : false),
      backup: (text) => (!on && TELEGRAM_BACKUP ? this.telegram(`BACKUP · ${text}`) : false),
    });
  }
  get(key) { return this.s.get(key); }
  put(key, value, ttlMs) { return this.s.put(key, value, ttlMs); }
  take(key) { return this.s.take(key); }          // read and delete in one step: a one-time value can be used once
  del(key) { return this.s.del(key); }
  list(prefix) { return this.s.list(prefix); }

  // ---- alerts (PR #111) ----
  // From the engine or the front door: stored and pushed here, so the caller never waits for Apple.
  // wait: answer only once the alert is saved and its reminders are set, and fail when that fails (the guard tries again).
  async appAlert(level, text, wait = false) {
    if (wait) { await this.alerts.alert(level, text); await this.rearm(); return true; }
    const run = this.alerts.alert(level, text).then(() => this.rearm()).catch((e) => console.log(JSON.stringify({ event: 'app.alert_failed', error: String(e?.message || e) })));
    if (this.ctx.waitUntil) this.ctx.waitUntil(run); else await run;
    return true;
  }
  // The guard's "I am alive", once a day just before the daily test, which then mentions it.
  async guardAlive(text) { await this.s.put(GUARD_KEY, { at: Date.now(), text }); return true; }
  pushKey() { return this.alerts.publicKey(); }
  async pushSubscribe(sub, credId, subject) { const id = await this.alerts.subscribe(sub, credId, subject); await this.rearm(); return id; }
  pushUnsubscribe(endpoint) { return this.alerts.unsubscribe(endpoint); }
  pushAck(id) { return this.alerts.ack(id); }
  async pushSeen(id) { return this.alerts.seen(id); }
  pushInbox(limit) { return this.alerts.inbox(limit); }
  pushStatus() { return this.alerts.status(); }
  pushTest() { return this.alerts.test(); }

  // ---- command results (PR #113) ----
  // /replay and /flow asked from the app run for a minute in the engine; their tables land here, kept 7 days.
  cmdStart(id, cmd) { return this.s.put(`res:${id}`, { id, cmd, at: Date.now(), state: 'running' }, RESULT_KEEP_MS); }
  async cmdDone(id, text, ok) {
    const r = await this.s.get(`res:${id}`);
    if (!r) return false;
    await this.s.put(`res:${id}`, { ...r, state: ok ? 'done' : 'failed', doneAt: Date.now(), text: String(text).slice(0, 200_000) }, RESULT_KEEP_MS);
    return true;
  }
  cmdResult(id) { return this.s.get(`res:${id}`); }
  async cmdResults(n = 10) {
    return (await this.s.list('res:')).map(([, v]) => ({ id: v.id, cmd: v.cmd, at: v.at, state: v.state, doneAt: v.doneAt }))
      .sort((a, b) => b.at - a.at).slice(0, n);
  }

  async alarm() { await this.alerts.onAlarm(); await this.rearm(); }
  async rearm() {
    const at = await this.alerts.nextWake();
    const cur = await this.ctx.storage.getAlarm?.();
    if (at == null) { if (cur != null) await this.ctx.storage.deleteAlarm?.(); return; }
    if (cur == null || cur !== at) await this.ctx.storage.setAlarm?.(at);
  }

  async telegram(text) {
    const env = this.env;
    if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) return false;
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: `${text}\nbot ${VERSION}` }),
    });
    return r.ok;
  }
}
