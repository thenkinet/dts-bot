// watchdog.js (PR #137): is the engine answering? Asked by the Worker's cron every 10 minutes, off the trading path.
//
// 5 Dec 2026: the engine stopped answering for ~45 min (12:10-12:55 UTC+1) and nobody was told: commands just hung.
// Now each cron run asks the engine for its state with a time limit. No answer = one CRITICAL alert (phone + Telegram),
// repeated every hour while it lasts; the first answer after that = one INFO "answering again". The state of the
// watch is one small file in the archive bucket (written only when it changes).
import { timed } from './common.js';

export const WATCH_KEY = 'v1/_index/engine-watch.json';   // next to the archive's last-run.json
export const WATCH_WAIT_MS = 15_000;
export const WATCH_REPEAT_MS = 3_600_000;

// ping(): resolves when the engine answered. load()/save(state): the watch file. alert(level, text). now(): ms.
// note(kind, detail) (PR #153): the same events also go to the black box (blackbox.js), outside the engine.
export async function engineWatch({ ping, load, save, alert, note = null, now = () => Date.now() }) {
  const t = now();
  const prev = (await load().catch(() => null)) || {};
  let error = null;
  try { await timed(ping(), WATCH_WAIT_MS, 'engine'); } catch (e) { error = String(e?.message || e); }
  if (!error) {
    if (prev.downSince) {
      await save({ downSince: null, okAt: t });
      await Promise.resolve(note?.('answer_again', { minutes: Math.max(1, Math.round((t - prev.downSince) / 60_000)) })).catch(() => {});
      await alert('info', `Engine answering again (it did not answer for about ${Math.max(1, Math.round((t - prev.downSince) / 60_000))} min).`);
      return { ok: true, recovered: true };
    }
    return { ok: true };
  }
  const downSince = prev.downSince || t;
  const due = !prev.alertedAt || t - prev.alertedAt >= WATCH_REPEAT_MS;
  if (due) {
    await Promise.resolve(note?.('no_answer', { error: error.slice(0, 120), minutes: Math.max(0, Math.round((t - downSince) / 60_000)) })).catch(() => {});
    await alert('critical', `ENGINE NOT ANSWERING (${error}), since ${Math.max(0, Math.round((t - downSince) / 60_000))} min. Commands (/status, /feed) and the recording wait on it. A redeploy restarts it: in the Cloudflare dashboard, dts-bot > Deployments > roll back to the version before the newest, or merge any PR.`);
  }
  await save({ downSince, alertedAt: due ? t : prev.alertedAt, error });
  return { ok: false, alerted: due };
}
