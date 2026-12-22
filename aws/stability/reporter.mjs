// PR #223 (Thierry 18 Dec, "Yes, side-by-side test"): the AWS twin of the Cloudflare container stability test.
// The same read-only stand-in engine (probe/stability/stability.mjs) runs on one small AWS server in Tokyo; this
// reporter, on the same server, looks at it every 30 s and writes down, like the Cloudflare keeper (EngineBox):
//   - every restart of the stand-in process (new bootId), and whether it followed one of our deploys (not counted);
//   - every reboot of the machine (Linux boot id), and every gap in its own looks (machine or reporter down);
//   - where it runs (AWS zone id, e.g. apne1-az4), memory, timer delays, feeds, and the Paradex round trip.
// Result: the stack's private S3 bucket, stability/latest.txt + latest.json (every 5 min and after each event).
// Claude reads it with its read-only AWS login. At END the server stops the test and shuts itself down (terminate),
// so nothing keeps costing. Read-only: public market data only; no key, no account, no order.
import fs from 'node:fs';
import { execFile } from 'node:child_process';

export const END = Date.parse('2026-12-31T00:00:00Z');   // PR #232: one week more (was 24 Dec), to run the Rust engine here too
export const LOOK_MS = 30_000;
export const SAVE_MS = 5 * 60_000;
export const DEPLOY_GRACE_MS = 3 * 60_000;   // a restart this soon after our own deploy is the deploy, not a fault
const MAX_EVENTS = 300;
const STATE = process.env.STATE_FILE || '/var/lib/vexed/state.json';
const DEPLOY_FILE = process.env.DEPLOY_FILE || '/var/lib/vexed/deploy-at';
const RUST_DEPLOY_FILE = process.env.RUST_DEPLOY_FILE || '/var/lib/vexed/rust-deploy-at';

const iso = (t) => (t ? new Date(t).toISOString().slice(0, 19).replace('T', ' ') + ' UTC' : '?');
const mins = (ms) => (ms == null ? '?' : ms < 120_000 ? `${Math.round(ms / 1000)} s` : ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

// Pure: one look folded into the saved state. look = { status?, error?, kernelBoot, zone, deployAt }. Returns [state, events].
export function fold(st, look, now) {
  const s = { events: [], ...st };
  const ev = [];
  if (s.lastLookAt && now - s.lastLookAt > 3 * LOOK_MS) {
    ev.push({ t: now, kind: 'gap', note: `no look for ${mins(now - s.lastLookAt)} (since ${iso(s.lastLookAt)}): the server or the reporter was down` });
    s.gaps = (s.gaps || 0) + 1;
  }
  if (look.kernelBoot && look.kernelBoot !== s.kernelBoot) {
    if (s.kernelBoot) { ev.push({ t: now, kind: 'reboot', note: 'the server itself restarted (new Linux boot)' }); s.reboots = (s.reboots || 0) + 1; }
    s.kernelBoot = look.kernelBoot;
  }
  if (look.zone && s.zone && look.zone !== s.zone) ev.push({ t: now, kind: 'moved', note: `now in zone ${look.zone} (was ${s.zone})` });
  if (look.zone) s.zone = look.zone;
  const r = look.status;
  if (r?.bootId) {
    if (s.bootId && r.bootId !== s.bootId) {
      const deploy = look.deployAt && now - look.deployAt < DEPLOY_GRACE_MS && look.deployAt > (s.lastDeployCounted || 0);
      if (deploy) {
        ev.push({ t: now, kind: 'deploy', note: `new code deployed at ${iso(look.deployAt)}: stand-in restarted on purpose (not counted)` });
        s.deploys = (s.deploys || 0) + 1; s.lastDeployCounted = look.deployAt;
      } else {
        ev.push({ t: now, kind: 'restart', note: `stand-in process restarted: new copy up ${mins(r.upMs)}; previous copy started ${iso(s.bootStartedAt)}, last seen alive ${iso(s.lastOkAt)}` });
        s.restarts = (s.restarts || 0) + 1;
      }
      s.lagOver1sDone = (s.lagOver1sDone || 0) + (s.last?.lagOver1s || 0);
    }
    s.bootId = r.bootId; s.bootStartedAt = r.startedAt; s.lastOkAt = now;
    s.last = r;
    s.lagWorstMs = Math.max(s.lagWorstMs || 0, r.lagMaxMs || 0);
    s.lagOver1s = (s.lagOver1sDone || 0) + (r.lagOver1s || 0);
  } else if (look.error) {
    s.failedLooks = (s.failedLooks || 0) + 1;
    if (!s.lastFailAt || now - s.lastFailAt > 5 * 60_000) ev.push({ t: now, kind: 'nolook', note: `no answer from the stand-in: ${String(look.error).slice(0, 80)}` });
    s.lastFailAt = now;
  }
  s.firstAt = s.firstAt || now;
  s.lastLookAt = now;
  s.looks = (s.looks || 0) + 1;
  s.events = [...s.events, ...ev].slice(-MAX_EVENTS);
  return [s, ev];
}

// PR #233: the read-only Rust engine (engine-rs/) runs next to the stand-in (port 8081, installed by install-rust.sh).
// Pure: one look at it folded into st.rust. look = { status?, error?, deployAt }. Returns [rust state, events].
export function foldRust(rs, look, now) {
  const s = { looks: 0, failedLooks: 0, restarts: 0, deploys: 0, ...rs };
  const ev = [];
  const e = look.status?.engine;
  if (e?.bootId) {
    if (s.bootId && e.bootId !== s.bootId) {
      const deploy = look.deployAt && now - look.deployAt < DEPLOY_GRACE_MS && look.deployAt > (s.lastDeployCounted || 0);
      if (deploy) { ev.push({ t: now, kind: 'rust deploy', note: `new Rust engine installed at ${iso(look.deployAt)} (restart not counted)` }); s.deploys += 1; s.lastDeployCounted = look.deployAt; }
      else { ev.push({ t: now, kind: 'rust restart', note: `Rust engine restarted (previous copy last seen ${iso(s.lastOkAt)})` }); s.restarts += 1; }
      s.over1sDone = (s.over1sDone || 0) + (s.last?.engine?.timerLagMs?.over1s || 0);
    }
    s.bootId = e.bootId; s.lastOkAt = now; s.last = look.status;
    s.firstAt = s.firstAt || now;
    s.lagWorstMs = Math.max(s.lagWorstMs || 0, e.timerLagMs?.worstEver || 0);
    s.over1s = (s.over1sDone || 0) + (e.timerLagMs?.over1s || 0);
  } else if (look.error && s.firstAt) {   // before its first install, silence is expected
    s.failedLooks += 1;
    if (!s.lastFailAt || now - s.lastFailAt > 5 * 60_000) ev.push({ t: now, kind: 'rust nolook', note: `no answer from the Rust engine: ${String(look.error).slice(0, 80)}` });
    s.lastFailAt = now;
  }
  s.looks += 1;
  return [s, ev];
}

export function describeRust(rs, now = Date.now()) {
  if (!rs?.firstAt) return ['Rust engine: not installed yet (it comes with the next deploy).'];
  const r = rs.last || {}, e = r.engine || {}, rt = r.paradexRtt || {}, f = r.feed || {};
  return [`Rust engine (read-only, same program as the Cloudflare container test): running since ${iso(rs.firstAt)} (${mins(now - rs.firstAt)}), code ${e.version ?? '?'}`,
    `  Restarts: ${rs.restarts}   (not counting ${rs.deploys} from our own installs)   unanswered looks: ${rs.failedLooks}`,
    `  Paradex round trip (request on a ready connection, best of 3 every 5 min): median last hour ${rt.httpMs?.medianLastHour ?? '?'} ms, best ${rt.httpMs?.best ?? '?'} ms; network alone (TCP) ${rt.tcpMs?.medianLastHour ?? '?'} ms`,
    `  Worst timer delay ${rs.lagWorstMs ?? '?'} ms, delays over 1 s: ${rs.over1s ?? 0}   CPU ${e.cpu?.pctSinceStart ?? '?'}% of one core (last 10 min ${e.cpu?.pctLast10Min ?? '?'}%)   memory ${e.memMb ?? '?'} MB`,
    `  Paradex feed: ${f.messages ?? '?'} msgs, ${f.reconnects ?? '?'} reconnects, longest silence ${mins(f.longestQuietMs)}   work per message p50 ${r.workPerFrameUs?.p50 ?? '?'} µs, p99 ${r.workPerFrameUs?.p99 ?? '?'} µs`];
}

export function describe(st, now = Date.now()) {
  if (!st?.firstAt) return 'AWS stability test: not started yet.';
  const r = st.last || {}, p = r.paradexRtt || {};
  const L = ['AWS stability test: the same read-only stand-in engine as the Cloudflare container, on one small AWS server in Tokyo (no orders)',
    `Running since ${iso(st.firstAt)} (${mins(now - st.firstAt)}), ends ${iso(END)}. Looked at every 30 s: ${st.looks} looks, ${st.failedLooks || 0} unanswered.`,
    '',
    `Stand-in restarts: ${st.restarts || 0}   (not counting ${st.deploys || 0} restart(s) from our own deploys)`,
    `Server reboots: ${st.reboots || 0}   Gaps in the looks: ${st.gaps || 0}`,
    `Where: AWS Tokyo, zone ${st.zone || '?'}`,
    `Paradex round trip (REST, best of 3 every 5 min): last ${p.lastMs ?? '?'} ms, median last hour ${p.medianHourMs ?? '?'} ms, best ${p.bestEverMs ?? '?'} ms`,
    `This copy: up ${mins(r.upMs)}, memory ${r.mem ?? '?'} MB, worst timer delay ${r.lagMaxMs ?? '?'} ms (whole test ${st.lagWorstMs ?? '?'} ms), delays over 1 s: ${st.lagOver1s || 0}`];
  for (const [k, f] of Object.entries(r.feeds || {})) L.push(`  ${k}: ${f.messages} msgs, ${f.reconnects} reconnects, longest silence ${mins(f.longestQuietMs)}, silences >5 s ${f.quiet5s}, last message ${f.lastMsgAgeMs ?? '?'} ms ago${f.lastError ? ` (last: ${f.lastError})` : ''}`);
  L.push('', ...describeRust(st.rust, now));
  const ev = (st.events || []).slice(-30).reverse();
  L.push('', ev.length ? 'Events, newest first:' : 'No events: nothing restarted or moved.');
  for (const e of ev) L.push(`  ${iso(e.t)}  ${e.kind}: ${e.note}`);
  return L.join('\n');
}

// ---------- on the server ----------
const run = (cmd, args, input) => new Promise((res, rej) => {
  const p = execFile(cmd, args, { timeout: 60_000 }, (e, out) => (e ? rej(e) : res(out)));
  if (input != null) { p.stdin.end(input); }
});
async function zoneId() {
  try {
    // Gemini review: an error answer must not be taken for a zone name (a false "moved").
    const t = await fetch('http://169.254.169.254/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '300' }, signal: AbortSignal.timeout(2000) });
    if (!t.ok) return null;
    const z = await fetch('http://169.254.169.254/latest/meta-data/placement/availability-zone-id', { headers: { 'X-aws-ec2-metadata-token': await t.text() }, signal: AbortSignal.timeout(2000) });
    const id = z.ok ? (await z.text()).trim() : '';
    return /^[a-z0-9-]+$/.test(id) ? id : null;
  } catch { return null; }
}
const readText = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };

export async function lookOnce({ bucket, now = Date.now() }) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { /* first look */ }
  if (now >= END) {
    if (!st.endedAt) { st = { ...st, endedAt: now, events: [...(st.events || []), { t: now, kind: 'end', note: 'test finished: the server shuts itself down' }] }; await save(st, bucket, true); }
    await run('systemctl', ['stop', 'vexed-stability']).catch(() => {});
    await run('systemctl', ['stop', 'vexed-rust']).catch(() => {});
    // Gemini review: "now", not "+1" (a new "+1" every 30 s would keep postponing it). The stack sets "terminate on
    // shutdown", so the server is removed and its costs stop.
    await run('shutdown', ['-h', 'now']).catch(() => {});
    return st;
  }
  const look = { kernelBoot: readText('/proc/sys/kernel/random/boot_id'), zone: await zoneId(), deployAt: Number(readText(DEPLOY_FILE)) || null };
  try { look.status = await (await fetch('http://127.0.0.1:8080/status', { signal: AbortSignal.timeout(5000) })).json(); } catch (e) { look.error = e.message || String(e); }
  const [next, ev] = fold(st, look, now);
  const rl = { deployAt: Number(readText(RUST_DEPLOY_FILE)) || null };
  try { const res = await fetch('http://127.0.0.1:8081/status', { signal: AbortSignal.timeout(5000) }); if (!res.ok) throw new Error(`HTTP ${res.status}`); rl.status = await res.json(); if (!rl.status?.engine?.bootId) throw new Error('no engine in the answer'); } catch (e) { rl.error = e.message || String(e); delete rl.status; }
  const [rust, rev] = foldRust(st.rust, rl, now);
  next.rust = rust;
  if (rev.length) { next.events = [...next.events, ...rev].slice(-MAX_EVENTS); ev.push(...rev); }
  const due = !st.savedAt || now - st.savedAt >= SAVE_MS;
  return save(next, bucket, ev.length > 0 || due);
}
async function save(st, bucket, upload) {
  if (upload && bucket) {
    try {
      const out = { ...st, savedAt: Date.now() };
      await run('aws', ['s3', 'cp', '-', `s3://${bucket}/stability/latest.txt`, '--content-type', 'text/plain; charset=utf-8'], describe(out) + '\n');
      await run('aws', ['s3', 'cp', '-', `s3://${bucket}/stability/latest.json`, '--content-type', 'application/json'], JSON.stringify(out, null, 1));
      st = out;
    } catch { /* tried again at the next event or in 5 min */ }
  }
  fs.mkdirSync(STATE.replace(/\/[^/]+$/, ''), { recursive: true });
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(st));   // Gemini review: write then rename, so a crash never leaves half a file
  fs.renameSync(`${STATE}.tmp`, STATE);
  return st;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bucket = process.env.BUCKET;
  // Gemini review: one look at a time (a slow upload must not let two looks overwrite each other). The first look
  // waits 5 s, so the stand-in (restarted just before) is listening.
  let busy = false;
  const tick = async () => { if (busy) return; busy = true; try { await lookOnce({ bucket }); } catch (e) { console.error('look failed', e); } finally { busy = false; } };
  setTimeout(tick, 5000); setInterval(tick, LOOK_MS);
}
