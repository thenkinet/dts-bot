// blackbox-store.js (PR #153): the desk side of the black box (src/blackbox.js). Lives in the Recorder object named
// "blackbox": its own object and thread, so a busy /replay in the "recorder" object or a stuck engine never holds it.
//
// Keeps 30 days of incident rows (bb:<time>:<n>) and the engine's last heartbeat (bbm:last). Its own alarm, every
// minute, writes "engine silent" when the heartbeat stopped (90 s+), with the last state the engine sent, so a
// freeze is on record even if the engine never comes back. The first heartbeat after that writes "heard again",
// saying how long, and whether the engine had restarted (and with new code) or was stuck and came back by itself.
// No network, no key, no order.
export const BB_PREFIX = 'bb:';
export const BB_KEEP_MS = 30 * 86_400_000;
export const BB_SILENT_MS = 90_000;      // three missed heartbeats
export const BB_CHECK_MS = 60_000;
export const BB_READ_MAX = 2_000;
const LAST = 'bbm:last', ON = 'bbm:on';
const LEVELS = new Set(['critical', 'error', 'warning', 'info']);
let seq = 0;
const key = (t) => `${BB_PREFIX}${String(Math.max(0, Math.floor(t))).padStart(15, '0')}:${String(seq++ % 1_000_000).padStart(6, '0')}`;

// Rows as the engine (or the front door) sends them: [t, level, kind, where, detail]. Anything else is dropped.
export function cleanRow(r) {
  if (!Array.isArray(r) || r.length < 4) return null;
  const t = Number(r[0]);
  if (!Number.isFinite(t) || t <= 0) return null;
  const level = LEVELS.has(r[1]) ? r[1] : 'info';
  let d = r[4] && typeof r[4] === 'object' ? r[4] : {};
  try { if (JSON.stringify(d).length > 4000) d = { cut: JSON.stringify(d).slice(0, 4000) }; } catch { d = {}; }
  return [t, level, String(r[2] || 'event').slice(0, 30), String(r[3] || '?').slice(0, 20), d];
}

async function ensureAlarm(st, now) {
  const at = await st.getAlarm();
  if (at == null || at > now + BB_CHECK_MS) await st.setAlarm(now + BB_CHECK_MS);
}

async function write(st, rows) {
  for (let i = 0; i < rows.length; i += 100) await st.put(Object.fromEntries(rows.slice(i, i + 100).map((r) => [key(r[0]), r])));
}

// Incident rows. A start is compared with the last heartbeat: new code = a deploy, same code = Cloudflare restarted it.
export async function bbIncidents(st, rows, now = Date.now()) {
  const good = (Array.isArray(rows) ? rows : []).slice(0, 1000).map(cleanRow).filter(Boolean);
  if (!good.length) return { written: 0 };
  const last = await st.get(LAST);
  for (const r of good) {
    // The new copy's first heartbeat may arrive before its start row: then compare with the copy before it (prev).
    const was = last && r[4].boot != null && last.boot === r[4].boot ? last.prev : last;
    if (r[2] === 'start' && was?.version) {
      r[4] = { ...r[4], prevVersion: was.version, deploy: r[4].version !== was.version, sinceBeatMs: was.beatAt ? Math.max(0, r[0] - was.beatAt) : null,
        prevUpMs: was.boot ? Math.max(0, r[0] - was.boot) : null };   // PR #216: how long the old copy ran
    }
  }
  await write(st, good);
  await st.put(ON, true);
  await ensureAlarm(st, now);
  return { written: good.length };
}

// The engine's heartbeat (every 30 s). After a silence (or a gap the alarm had not seen yet): one "heard again" row.
export async function bbBeat(st, beat = {}, now = Date.now()) {
  const last = await st.get(LAST);
  const snap = { boot: Number(beat.boot) || null, version: String(beat.version || '').slice(0, 20) || null, busy: beat.busy || null, feeds: beat.feeds || {}, running: (beat.running || []).slice(0, 5), desk: beat.desk ?? null };
  if (last?.beatAt && (last.silentAt || now - last.beatAt >= BB_SILENT_MS)) {
    const restarted = Boolean(snap.boot && last.boot && snap.boot !== last.boot);
    await write(st, [[now, 'warning', 'back', 'desk', { from: last.beatAt, to: now, silentMs: now - last.beatAt, restarted, deploy: restarted && snap.version !== last.version, version: snap.version, before: last.snap }]]);
  }
  // prev: the copy before this one (for the start row, which may come after this heartbeat).
  const prev = last && last.boot !== snap.boot ? { boot: last.boot, version: last.version, beatAt: last.beatAt } : last?.prev || null;
  await st.put({ [LAST]: { beatAt: now, boot: snap.boot, version: snap.version, snap, silentAt: null, prev }, [ON]: true });
  await ensureAlarm(st, now);
  return { ok: true };
}

// Every minute: is the heartbeat still coming? Then the 30-day clean-up. Returns when to run next.
export async function bbAlarm(st, now = Date.now()) {
  const last = await st.get(LAST);
  if (last?.beatAt && !last.silentAt && now - last.beatAt >= BB_SILENT_MS) {
    await write(st, [[now, 'critical', 'silent', 'desk', { since: last.beatAt, before: last.snap }]]);
    await st.put(LAST, { ...last, silentAt: now });
  }
  const old = [...(await st.list({ prefix: BB_PREFIX, end: `${BB_PREFIX}${String(now - BB_KEEP_MS).padStart(15, '0')}`, limit: 128 })).keys()];
  if (old.length) await st.delete(old);
  return now + (old.length === 128 ? 1000 : BB_CHECK_MS);
}

// Rows since a time (oldest first, at most BB_READ_MAX newest), the last heartbeat, and the desk's clock.
export async function bbRead(st, { since = 0, now = Date.now() } = {}) {
  const m = await st.list({ prefix: BB_PREFIX, start: `${BB_PREFIX}${String(Math.max(0, since)).padStart(15, '0')}`, reverse: true, limit: BB_READ_MAX });
  const rows = [...m.values()].reverse();
  const last = (await st.get(LAST)) || null;
  return { rows, last, now };
}

export const bbOn = async (st) => Boolean(await st.get(ON));
