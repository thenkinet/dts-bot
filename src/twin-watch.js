// twin-watch.js (PR #220, Thierry 18 Dec: "do two slots die together?"). Step 2 before any hot standby.
// The standby engine slot normally sleeps, so its restarts say nothing. For TWIN_UNTIL it stays awake instead: its own
// alarm wakes it every TWIN_MS (independent of the leading engine, so the engine's death cannot stop it), it reads the
// pause flag (Control), and it notes in the black box every time Cloudflare gave it, or Control, a new copy. Compared
// with the engine's own "Engine started" lines, this shows whether two Tokyo objects restart at the same moment.
// Read-only: the standby stays stood down (no feed, no order: its order guard refuses anyway), nothing else changes.
export const TWIN_MS = 30_000;                               // under Cloudflare's idle limit (70-140 s): it never sleeps
export const TWIN_UNTIL = Date.parse('2026-12-26T00:00:00Z');   // ~8 days, then back to the old 60 s sleepy loop
export const TWIN_KEY = 'twinWatch';
export const twinActive = (now) => now < TWIN_UNTIL;

// Pure. saved = what the last beat stored; seen = this beat. Returns { next, notes: [[kind, details], ...] }.
// A deploy also restarts every copy: told apart by the code version, so it is never counted as a Cloudflare restart.
export function twinBeat(saved = {}, { boot, version, controlBoot = null, controlVersion = null, now }) {
  const notes = [];
  const next = { ...saved, boot, version, beatAt: now, beats: (saved.beats || 0) + 1, since: saved.since || now };
  if (!saved.boot) notes.push(['twin_start', { boot }]);
  else if (saved.boot !== boot) {
    const deploy = saved.version != null && saved.version !== version;
    notes.push(['twin_restart', { deploy, version, prevVersion: saved.version, prevUpMs: saved.beatAt - saved.boot, sinceBeatMs: now - saved.beatAt }]);
    if (!deploy) next.restarts = (saved.restarts || 0) + 1;
  }
  if (controlBoot != null) {
    if (saved.controlBoot != null && saved.controlBoot !== controlBoot) {
      // Gemini review: a deploy restarts Control too; told apart by Control's own code version.
      const deploy = saved.controlVersion != null && controlVersion != null && saved.controlVersion !== controlVersion;
      notes.push(['control_restart', { deploy, version: controlVersion, prevUpMs: (saved.controlSeenAt ?? now) - saved.controlBoot, sinceSeenMs: now - (saved.controlSeenAt ?? now) }]);
      if (!deploy) next.controlRestarts = (saved.controlRestarts || 0) + 1;
    }
    next.controlBoot = controlBoot; next.controlSeenAt = now; next.controlVersion = controlVersion;
  }
  return { next, notes };
}
