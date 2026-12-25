// telegram.js: sending to the owner's Telegram chat (text, fixed-width text, files, buttons) and the webhook secret.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { VERSION } from './version.js';
import { chunkText } from './replay-quotes.js';
import { notify, TELEGRAM_BACKUP } from './notify.js';
import { appStore, enc, esc } from './common.js';

// PR #197 (Thierry, 9 Dec 2026: "please not using Telegram anymore"): Telegram is switched OFF. The DTS app (inbox,
// Web Push, Commands tab) is the only channel; the bot neither sends to Telegram nor obeys commands typed there.
// One exception, Thierry's choice the same day: Telegram stays a SILENT EMERGENCY BACKUP. It speaks only when the
// app has shown it cannot reach him: the app could not take an alert, a CRITICAL reached no phone or stayed unseen
// after its reminders, or the 08:00 daily test was not confirmed. On a normal day it sends nothing.
// TELEGRAM_BACKUP (notify.js) = false cuts it completely. The old two-channel behaviour comes back only with TELEGRAM_ON = 'on'
// in env (tests use it; nothing in wrangler.toml sets it).
export { TELEGRAM_BACKUP };
export const telegramOn = (env) => env?.TELEGRAM_ON === 'on';
const off = (what) => { console.log(JSON.stringify({ event: 'telegram.off', what })); return false; };

// Every message ends with the bot's version (the pull request it runs), so it is clear which code sent it.
// A file in the owner's chat (PR #62, /export). bytes: Uint8Array.
export async function telegramFile(env, name, bytes, caption, chatId = env.TELEGRAM_CHAT_ID) {
  if (!telegramOn(env)) return off('file');
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', `${caption}\nbot ${VERSION}`);
  fd.append('document', new Blob([bytes], { type: 'application/gzip' }), name);
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
  return r.ok;
}

// PR #99: a long fixed-width text (/replay, /flow) as one or more <pre> messages, each under Telegram's 4,096 limit.
export async function telegramPre(env, text, chatId = env.TELEGRAM_CHAT_ID) {
  const parts = chunkText(text, 3800, (x) => esc(x).length);
  let ok = true;
  for (let i = 0; i < parts.length; i++) ok = (await telegram(env, `<pre>${esc(parts[i])}</pre>${parts.length > 1 ? `\n(${i + 1}/${parts.length})` : ''}`, chatId, 'HTML')) && ok;
  return ok;
}

// PR #108: every alert the bot raises on its own goes through here (notify.js adds the level: ● CRITICAL,
// ▲ WARNING, ■ INFO). Telegram is the only way out today; the home-screen app's Web Push comes later.
// Answers to commands keep using telegram() directly.
// PR #111: and to the DTS app (inbox + Web Push to the phone). AppDesk stores and pushes on its own, so this
// waits only for the hand-over, never for Apple. Telegram is unchanged.
// PR #197: the app only. Telegram gets the alert only in the old mode (TELEGRAM_ON), or as the emergency backup
// when the app could not take it (no APP binding, or the hand-over failed).
// wait: only for the guard (app/alarms-door.js); see appAlert.
export function alert(env, level, text, { wait = false } = {}) {
  // PR #122: every alert sent is a line of the technical log.
  console.log(JSON.stringify({ event: 'alert.sent', level: level === 'critical' ? 'critical' : level === 'info' ? 'info' : 'warning', text: String(text).replace(/<[^>]+>/g, '').slice(0, 300) }));
  const app = appStore(env);
  if (telegramOn(env)) {
    const toApp = app ? app.appAlert(level, text).catch((e) => console.log(JSON.stringify({ event: 'app.alert_handover_failed', error: String(e?.message || e) }))) : null;
    return Promise.all([notify((t) => telegram(env, t), level, text), toApp]).then(([sent]) => sent);
  }
  const backup = (why) => (level === 'info' ? false : notify((t) => telegramBackup(env, `${t}\n(The DTS app could not take this alert: ${why}.)`), level, text));
  if (!app) return backup('app not deployed');
  return app.appAlert(level, text, wait).then(() => true, (e) => {
    console.log(JSON.stringify({ event: 'app.alert_handover_failed', error: String(e?.message || e) }));
    return backup('app unreachable');
  });
}

// PR #197: the emergency backup (see TELEGRAM_BACKUP above). Sends even though Telegram is off.
export async function telegramBackup(env, text) {
  if (!TELEGRAM_BACKUP && !telegramOn(env)) return off('backup');
  console.log(JSON.stringify({ event: 'telegram.backup', text: String(text).replace(/<[^>]+>/g, '').slice(0, 200) }));
  return send(env, `BACKUP · ${text}`);
}

export async function telegram(env, text, chatId = env.TELEGRAM_CHAT_ID, parseMode) {
  if (!telegramOn(env)) return off('message');
  return send(env, text, chatId, parseMode);
}
async function send(env, text, chatId = env.TELEGRAM_CHAT_ID, parseMode) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `${text}\nbot ${VERSION}`, ...(parseMode ? { parse_mode: parseMode } : {}) }),
  });
  return r.ok;
}

// PR #63: a message with one Mini App button (web_app buttons work in a private chat with the bot only).
export async function telegramButton(env, text, button, chatId = env.TELEGRAM_CHAT_ID) {
  if (!telegramOn(env)) return off('button');
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `${text}\nbot ${VERSION}`, reply_markup: { inline_keyboard: [[button]] } }),
  }).catch(() => null);
  return Boolean(r?.ok);
}
// PR #63: the "Dashboard" button next to the message box in the owner's chat opens the Mini App.
export async function dashboardButton(env, origin, chatId = env.TELEGRAM_CHAT_ID) {
  if (!telegramOn(env)) return off('menu');
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setChatMenuButton`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: `${origin}/app` } } }),
  }).catch(() => null);
  return Boolean(r?.ok);
}

// The Telegram webhook secret is derived from ADMIN_TOKEN, so the user never has to create
// one more password. TELEGRAM_WEBHOOK_SECRET, if set, still takes precedence.
export async function webhookSecret(env) {
  if (env.TELEGRAM_WEBHOOK_SECRET) return env.TELEGRAM_WEBHOOK_SECRET;
  if (!env.ADMIN_TOKEN) return '';
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`dts-telegram-webhook:${env.ADMIN_TOKEN}`));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
