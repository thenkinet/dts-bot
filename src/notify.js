// notify.js: one door for every alert the bot sends on its own (PR #108, step 1 of the own-app plan,
// /mnt/project-files/pwa/dts-pwa-design.pdf).
//
// Each alert has a level. Today the only way out is Telegram; the home-screen app's Web Push will be a
// second way out later (it lives in the desk Worker, see the Worker split design), so the level is decided
// here, once, where the alert is raised. Answers to commands (/status, /replay ...) are not alerts and do
// not come through here.
//
// Colour-blind safe: a level is shown by its shape and its word, never by colour alone.
//   ● CRITICAL  the position, money or the engine needs you now (repeats until seen, later in the app)
//   ▲ WARNING   something is off; the bot handles it but you should know
//   ■ INFO      back to normal, done, a result you asked for

// PR #197 (Thierry, 9 Dec 2026): Telegram is switched off and kept only as a silent emergency backup, used when the
// DTS app shows it cannot reach him (telegram.js, app/alerts.js). false = no Telegram at all.
export const TELEGRAM_BACKUP = true;

export const LEVELS = {
  critical: { mark: '●', word: 'CRITICAL' },
  warning:  { mark: '▲', word: 'WARNING' },
  info:     { mark: '■', word: 'INFO' },
};

// An unknown or missing level counts as a warning: an alert is never dropped for a wrong label.
export const levelOf = (level) => (Object.hasOwn(LEVELS, level) ? level : 'warning');

// "● CRITICAL · MAX_DAILY_LOSS: ...". The text itself is unchanged (it may be HTML, e.g. <pre>...</pre>:
// the prefix holds no character that HTML would read).
export function alertText(level, text) {
  const l = LEVELS[levelOf(level)];
  return `${l.mark} ${l.word} · ${text}`;
}

// send(text): one way out (Telegram today). Returns what send returns; a failing send is logged, never
// thrown, so an alert that cannot be delivered never breaks the code that raised it.
export async function notify(send, level, text, log = (x) => console.log(x)) {
  const lvl = levelOf(level);
  try {
    return await send(alertText(lvl, text), lvl);
  } catch (e) {
    log(JSON.stringify({ event: 'notify.failed', level: lvl, error: String(e?.message || e) }));
    return false;
  }
}
