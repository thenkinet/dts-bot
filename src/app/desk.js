// desk.js: AppDesk, the DTS app's own small store (PR #109; alerts and Web Push PR #111). A Durable Object
// with no feed: it holds the passkeys' PUBLIC keys, one-time setup links, sign-in challenges, the phones'
// push subscriptions, the alert inbox and the daily-test timer. It never trades. It is kept apart from Control
// (read before every order) and from the Engine (the trading thread): the engine hands an alert over and does
// not wait for Apple. With the planned desk Worker it moves there.
//
// Called by the Worker over Durable Object RPC. Every value may carry an expiry; expired values read as absent.
import { DurableObject } from 'cloudflare:workers';
import { memoryStore } from './store.js';
import { AppAlerts } from './alerts.js';
import { VERSION } from '../version.js';

export class AppDesk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = memoryStore(ctx.storage);
    this.alerts = new AppAlerts(this.s, { telegram: (text) => this.telegram(text) });
  }
  get(key) { return this.s.get(key); }
  put(key, value, ttlMs) { return this.s.put(key, value, ttlMs); }
  take(key) { return this.s.take(key); }          // read and delete in one step: a one-time value can be used once
  del(key) { return this.s.del(key); }
  list(prefix) { return this.s.list(prefix); }

  // ---- alerts (PR #111) ----
  // From the engine or the front door: stored and pushed here, so the caller never waits for Apple.
  async appAlert(level, text) {
    const run = this.alerts.alert(level, text).then(() => this.rearm()).catch((e) => console.log(JSON.stringify({ event: 'app.alert_failed', error: String(e?.message || e) })));
    if (this.ctx.waitUntil) this.ctx.waitUntil(run); else await run;
    return true;
  }
  pushKey() { return this.alerts.publicKey(); }
  async pushSubscribe(sub, credId, subject) { const id = await this.alerts.subscribe(sub, credId, subject); await this.rearm(); return id; }
  pushUnsubscribe(endpoint) { return this.alerts.unsubscribe(endpoint); }
  pushAck(id) { return this.alerts.ack(id); }
  async pushSeen(id) { return this.alerts.seen(id); }
  pushInbox(limit) { return this.alerts.inbox(limit); }
  pushStatus() { return this.alerts.status(); }
  pushTest() { return this.alerts.test(); }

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
