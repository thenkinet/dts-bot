// cpu-capture.js (PR #183): catch the engine in the act when it freezes. NOTHING HERE TRADES OR CHANGES ANYTHING.
//
// What Cloudflare's own logs showed on 7 Dec 2026 (read through Thierry's Cloudflare connector): the "freezes" are not
// a Cloudflare host hang. The engine's Durable Object runs at ~100% CPU for 30-100 min inside one of its own events
// (7 Dec: 2,028 s of CPU in 2,069 s; six times between 3 and 7 Dec, on several code versions). Some code of ours
// never finishes, and Cloudflare's CPU limit does not stop it because every incoming WebSocket message resets the
// limit (Durable Objects limits page) and the engine receives ~140 a second. Which code it is could not be found by
// reading: no loop of ours can spin forever on its own, and the freezing moment is not in the archive.
//
// Cloudflare can take a CPU profile of a running Durable Object (Workers "profiling in production" API): a list of
// the functions that are using the CPU, with their files. One profile taken WHILE the engine is frozen names the
// guilty function. So, once per silence, ~60 s after the engine's last report (the guardian's moment, cro-do.js),
// the CRO asks Cloudflare for a 20 s CPU profile of the silent engine and keeps it in the private R2 archive
// (blackbox/profiles/), where Claude reads it with Thierry's Cloudflare connector.
//
// OFF unless the OPTIONAL secret CF_PROFILE_TOKEN exists: a Cloudflare API token with ONLY "Workers Scripts: Read"
// (it can read, never change, deploy or trade). PR #184: or a key scoped to dts-bot only, role "Content Read-only"
// (Cloudflare's documented role for profiles). PR #185: the account and Engine namespace ids are constants below
// (not secrets), NOT wrangler.toml vars: PR #184's two vars took dts-bot to 129 text bindings, over Cloudflare's
// limit of 128, and its deploy failed. CF_ACCOUNT_ID / CF_ENGINE_NAMESPACE, if ever set, still win. Off the
// trading path: it runs in the CRO object, in the background, and any failure is only written to the black box.
export const PROFILE_API = 'https://api.cloudflare.com/client/v4';
export const PROFILE_MS = 20_000;                 // Cloudflare accepts 1,000 to 50,000 ms
export const PROFILE_PREFIX = 'blackbox/profiles/';

// The R2 key of one profile: blackbox/profiles/2026-12-07T15-04-13Z-cpu.pprof.gz (UTC, sorts by time).
export const profileKey = (t, type = 'cpu') => `${PROFILE_PREFIX}${new Date(t).toISOString().slice(0, 19).replace(/:/g, '-')}Z-${type}.pprof.gz`;

// Is the capture set up? Returns null when it is, or what is missing (said once in the black box).
export function profileMissing(env) {
  const miss = ['CF_PROFILE_TOKEN'].filter((k) => !String(env?.[k] || '').trim());
  if (!env?.ARCHIVE) miss.push('ARCHIVE (R2 binding)');
  return miss.length ? miss : null;
}

// One CPU (or heap) profile of one Durable Object instance. actor = its 64-hex id. Returns { bytes } (gzip pprof) or
// { error }; never throws. The request takes about durationMs.
export async function captureProfile({ token, account, script = 'dts-bot', namespace, actor, type = 'cpu', durationMs = PROFILE_MS, fetchFn = fetch }) {
  try {
    if (!/^[0-9a-f]{64}$/.test(String(actor))) throw new Error('not a Durable Object id');
    const url = `${PROFILE_API}/accounts/${encodeURIComponent(account)}/workers/workers/${encodeURIComponent(script)}/versions/latest-deployed/profile`;
    const r = await fetchFn(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ duration_ms: durationMs, profile_type: type, namespace_id: namespace, actor_id: actor }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => null);
      throw new Error(String(j?.errors?.[0]?.message || `HTTP ${r.status}`).slice(0, 160));
    }
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (!bytes.length) throw new Error('empty profile');
    return { bytes };
  } catch (e) { return { error: String(e?.message || e).slice(0, 200) }; }
}

// dts-bot's account and the Engine class's Durable Object namespace (read 7 Dec via the Cloudflare API).
export const PROFILE_IDS = { account: 'f0f93887ea8fee7008c7ebafef08aa8f', namespace: '67813b4daff840aea38cde75f29125ae' };

// The account and the Engine namespace ids: settings, else PROFILE_IDS, else looked up with the token (read-only GETs).
export async function profileTarget({ env, script = 'dts-bot', className = 'Engine', fetchFn = fetch, ids = PROFILE_IDS }) {
  const get = async (path) => {
    const r = await fetchFn(`${PROFILE_API}${path}`, { headers: { authorization: `Bearer ${env.CF_PROFILE_TOKEN}` } });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.success) throw new Error(`${path.split('?')[0]}: ${String(j?.errors?.[0]?.message || `HTTP ${r.status}`).slice(0, 120)}`);
    return j.result;
  };
  let account = String(env.CF_ACCOUNT_ID || ids?.account || '').trim();
  if (!account) {
    const list = await get('/accounts?per_page=5');
    if (list?.length !== 1) throw new Error(`the token sees ${list?.length || 0} accounts: set CF_ACCOUNT_ID`);
    account = list[0].id;
  }
  let namespace = String(env.CF_ENGINE_NAMESPACE || ids?.namespace || '').trim();
  if (!namespace) {
    const ns = (await get(`/accounts/${encodeURIComponent(account)}/workers/durable_objects/namespaces?per_page=100`)) || [];
    namespace = ns.find((n) => n.script === script && n.class === className)?.id;
    if (!namespace) throw new Error(`no ${className} namespace for ${script}`);
  }
  return { account, namespace };
}

// The CRO's call: capture the silent engine and keep the profile in R2. Returns what the black box notes.
export async function captureSilentEngine({ env, actor, silentMs, now = Date.now(), fetchFn = fetch, ids = PROFILE_IDS }) {
  const miss = profileMissing(env);
  if (miss) return { skipped: `not set up: ${miss.join(', ')}` };
  let target;
  try { target = await profileTarget({ env, fetchFn, ids }); } catch (e) { return { error: String(e?.message || e).slice(0, 200), silentMs }; }
  const r = await captureProfile({ token: env.CF_PROFILE_TOKEN, account: target.account, namespace: target.namespace, actor, fetchFn });
  if (r.error) return { error: r.error, silentMs };
  const key = profileKey(now);
  try {
    await env.ARCHIVE.put(key, r.bytes, { httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: { actor, silentMs: String(silentMs) } });
  } catch (e) { return { error: `R2: ${String(e?.message || e).slice(0, 160)}`, silentMs }; }
  return { key, bytes: r.bytes.length, silentMs };
}
