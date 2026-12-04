// telegram.js: sending to the owner's Telegram chat (text, fixed-width text, files, buttons) and the webhook secret.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { VERSION } from './version.js';
import { chunkText } from './replay-quotes.js';
import { notify } from './notify.js';
import { appStore, enc, esc } from './common.js';

// Every message ends with the bot's version (the pull request it runs), so it is clear which code sent it.
// A file in the owner's chat (PR #62, /export). bytes: Uint8Array.
export async function telegramFile(env, name, bytes, caption, chatId = env.TELEGRAM_CHAT_ID) {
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
export function alert(env, level, text) {
  // PR #122: every alert sent is a line of the technical log.
  console.log(JSON.stringify({ event: 'alert.sent', level: level === 'critical' ? 'critical' : level === 'info' ? 'info' : 'warning', text: String(text).replace(/<[^>]+>/g, '').slice(0, 300) }));
  const app = appStore(env);
  const toApp = app ? app.appAlert(level, text).catch((e) => console.log(JSON.stringify({ event: 'app.alert_handover_failed', error: String(e?.message || e) }))) : null;
  return Promise.all([notify((t) => telegram(env, t), level, text), toApp]).then(([sent]) => sent);
}

export async function telegram(env, text, chatId = env.TELEGRAM_CHAT_ID, parseMode) {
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
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `${text}\nbot ${VERSION}`, reply_markup: { inline_keyboard: [[button]] } }),
  }).catch(() => null);
  return Boolean(r?.ok);
}
// PR #63: the "Dashboard" button next to the message box in the owner's chat opens the Mini App.
export async function dashboardButton(env, origin, chatId = env.TELEGRAM_CHAT_ID) {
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
