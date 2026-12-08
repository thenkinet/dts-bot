// lookups.js (PR #179): the answers of the read-only look-ups saved to the private R2 archive, so Claude can read them
// through Thierry's own Cloudflare connector instead of asking him to run a command and copy the answer (7 Dec 2026,
// Thierry: the app exists so he is not a copy/paste tool).
//   - every time a read-only look-up runs (Telegram or app), its answer is saved: lookups/<name>/latest.txt and
//     lookups/<name>/<YYYY-MM-DD>/<HHMMSS>.txt (UTC), kept like the rest of the archive;
//   - the 10-min cron also runs a small set by itself, so the latest state is there even when nobody asked.
// Nothing on the trading path: the cron runs in the front door, each look-up has a time limit, and the engine's own
// work for /feed or /status is the same as when Thierry asks. Risk actions (/killall, /flatten, /resume, /leader with
// a slot) and background jobs (/replay, /flow, /export) are never run or saved here.
export const LOOKUP_PREFIX = 'lookups/';
export const READ_ONLY = new Set(['/logs', '/incidents', '/leader', '/cro', '/propr', '/spread', '/latency', '/binance', '/oi', '/egress',
  '/version', '/archive', '/depthsize', '/feed', '/strategies', '/quotes', '/status', '/placeprobe', '/rtt']);
// What the cron refreshes: every run (10 min), on the first run of each hour, once a day (first run after 00:00 UTC).
// /binance and /egress listen for seconds on purpose: only when someone asks.
export const CRON_EVERY = ['/status', '/feed', '/cro', '/leader', '/incidents 6', '/version'];
// PR #180: /placeprobe (the slot search) hourly, so a day holds 24 runs per slot and per venue.
export const CRON_HOURLY = ['/archive', '/spread', '/latency', '/quotes', '/strategies', '/oi', '/logs 1', '/propr', '/placeprobe', '/rtt'];   // PR #186: + /rtt
export const CRON_DAILY = ['/depthsize'];
export const LOOKUP_WAIT_MS = 20_000;

// Is this line a read-only look-up we save? (/leader only without a slot: with one it hands the lead over.)
export function lookupName(line) {
  const parts = String(line || '').trim().split(/\s+/);
  const cmd = (parts[0] || '').replace(/@\w+$/, '').toLowerCase();
  if (!READ_ONLY.has(cmd)) return null;
  if (cmd === '/leader' && parts.length > 1) return null;
  return cmd.slice(1);
}

// One saved answer. parts: [{ kind: 'text'|'pre', text }].
export function lookupFile(line, parts, { at = Date.now(), via = '?' } = {}) {
  const head = `${line.trim()} · ${new Date(at).toISOString().replace('T', ' ').slice(0, 19)} UTC (${new Date(at + 3_600_000).toISOString().slice(11, 16)} UTC+1) · via ${via}`;
  return `${head}\n${'-'.repeat(Math.min(80, head.length))}\n${parts.map((p) => p.text).join('\n\n')}\n`;
}

export async function saveLookup(bucket, line, parts, opts = {}) {
  const name = lookupName(line);
  if (!bucket || !name || !parts.length) return null;
  const at = opts.at ?? Date.now(), iso = new Date(at).toISOString();
  const body = lookupFile(line, parts, { ...opts, at });
  const meta = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } };
  const day = `${LOOKUP_PREFIX}${name}/${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}.txt`;
  await Promise.all([bucket.put(`${LOOKUP_PREFIX}${name}/latest.txt`, body, meta), bucket.put(day, body, meta)]);
  return day;
}

// The cron's own look-ups. run(line) -> parts (the command run with a capturing output). Never throws.
export async function cronLookups({ run, save, at = Date.now() }) {
  const d = new Date(at), first = d.getUTCMinutes() < 10;
  const lines = [...CRON_EVERY, ...(first ? CRON_HOURLY : []), ...(first && d.getUTCHours() === 0 ? CRON_DAILY : [])];
  const done = [], failed = [];
  for (const line of lines) {
    try {
      const parts = await Promise.race([run(line), new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer in ${LOOKUP_WAIT_MS / 1000} s`)), LOOKUP_WAIT_MS))]);
      await save(line, parts.length ? parts : [{ kind: 'text', text: '(no answer)' }]);
      done.push(line);
    } catch (e) {
      failed.push(`${line}: ${String(e?.message || e).slice(0, 60)}`);
      try { await save(line, [{ kind: 'text', text: `FAILED: ${String(e?.message || e).slice(0, 200)}` }]); } catch { /* the archive itself failed */ }
    }
  }
  return { done: done.length, failed };
}
