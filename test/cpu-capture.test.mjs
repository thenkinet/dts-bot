// PR #183: the CPU profile of a silent engine (cpu-capture.js) and the CRO calling it once per silence.
import assert from 'node:assert/strict';
import { captureProfile, captureSilentEngine, profileKey, profileMissing, profileTarget, PROFILE_PREFIX } from '../src/cpu-capture.js';
import { describeIncident } from '../src/blackbox.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const ACTOR = '63bdaa231167109287cc13acd8c7c5f3a18c2604e96620eae7dd9affa2fabefe';
const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });

// A fake Cloudflare API: one account, the Engine namespace, a profile of 5 bytes.
function fakeApi({ accounts = [{ id: 'acc1' }], profileStatus = 200 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes('/accounts?')) return json({ success: true, result: accounts });
    if (String(url).includes('/durable_objects/namespaces')) return json({ success: true, result: [{ id: 'nsCro', script: 'dts-bot', class: 'Cro' }, { id: 'nsEng', script: 'dts-bot', class: 'Engine' }, { id: 'nsX', script: 'dts-desk', class: 'Engine' }] });
    if (String(url).endsWith('/profile')) return profileStatus === 200 ? new Response(new Uint8Array([31, 139, 8, 0, 1])) : json({ success: false, errors: [{ message: 'Authentication error' }] }, profileStatus);
    return json({ success: false }, 404);
  };
  fn.calls = calls;
  return fn;
}
function fakeR2() { const m = new Map(); return { m, put: async (k, v, o) => { m.set(k, { v, o }); } }; }

await t('off without the optional token: nothing is called, the black box says why', async () => {
  const api = fakeApi();
  assert.deepEqual(profileMissing({ ARCHIVE: {} }), ['CF_PROFILE_TOKEN']);
  const r = await captureSilentEngine({ env: { ARCHIVE: fakeR2() }, actor: ACTOR, silentMs: 61_000, fetchFn: api });
  assert.match(r.skipped, /CF_PROFILE_TOKEN/);
  assert.equal(api.calls.length, 0);
  assert.match(describeIncident([1, 'info', 'engine_profile', 'cro', r]), /No CPU profile of the silent engine: not set up/);
});

await t('account and Engine namespace are looked up with the token (read-only GETs); settings win when set', async () => {
  const api = fakeApi();
  assert.deepEqual(await profileTarget({ env: { CF_PROFILE_TOKEN: 'tok' }, fetchFn: api, ids: null }), { account: 'acc1', namespace: 'nsEng' });
  assert.ok(api.calls.every((c) => c.method === 'GET' && c.auth === 'Bearer tok'));
  const api2 = fakeApi();
  assert.deepEqual(await profileTarget({ env: { CF_PROFILE_TOKEN: 'tok', CF_ACCOUNT_ID: 'a9', CF_ENGINE_NAMESPACE: 'n9' }, fetchFn: api2 }), { account: 'a9', namespace: 'n9' });
  assert.equal(api2.calls.length, 0);
  await assert.rejects(profileTarget({ env: { CF_PROFILE_TOKEN: 'tok' }, fetchFn: fakeApi({ accounts: [{ id: 'a' }, { id: 'b' }] }), ids: null }), /set CF_ACCOUNT_ID/);
});

await t('one 20 s CPU profile of the engine instance, saved to R2 blackbox/profiles/', async () => {
  const api = fakeApi(), r2 = fakeR2(), now = Date.parse('2026-12-07T15:04:13Z');
  const r = await captureSilentEngine({ env: { CF_PROFILE_TOKEN: 'tok', ARCHIVE: r2 }, actor: ACTOR, silentMs: 61_000, now, fetchFn: api, ids: null });
  assert.equal(r.key, 'blackbox/profiles/2026-12-07T15-04-13Z-cpu.pprof.gz');
  assert.equal(r.key, profileKey(now));
  assert.ok(r.key.startsWith(PROFILE_PREFIX));
  assert.equal(r.bytes, 5);
  const p = api.calls.find((c) => c.url.endsWith('/profile'));
  assert.equal(p.method, 'POST');
  assert.equal(p.url, 'https://api.cloudflare.com/client/v4/accounts/acc1/workers/workers/dts-bot/versions/latest-deployed/profile');
  assert.deepEqual(p.body, { duration_ms: 20_000, profile_type: 'cpu', namespace_id: 'nsEng', actor_id: ACTOR });
  assert.equal(r2.m.get(r.key).v.length, 5);
  assert.match(describeIncident([now, 'warning', 'engine_profile', 'cro', r]), /CPU profile of the silent engine saved/);
});

await t('failures never throw: refused token, bad id', async () => {
  const r = await captureSilentEngine({ env: { CF_PROFILE_TOKEN: 'tok', ARCHIVE: fakeR2() }, actor: ACTOR, silentMs: 1, fetchFn: fakeApi({ profileStatus: 403 }) });
  assert.match(r.error, /Authentication error/);
  assert.match((await captureProfile({ token: 't', account: 'a', namespace: 'n', actor: 'nope', fetchFn: fakeApi() })).error, /not a Durable Object id/);
  assert.match(describeIncident([1, 'info', 'engine_profile', 'cro', r]), /FAILED: Authentication error/);
});


// PR #185: PR #184 added two [vars] and dts-bot hit 129 text bindings (vars + secrets), over Cloudflare's 128: the
// deploy failed. dts-bot has 11 secrets (7 Dec); keep [vars] at 116 or fewer, or the next deploy fails the same way.
await t('wrangler.toml [vars] stay under the 128 text-binding limit; profile ids default to constants', async () => {
  const { readFileSync } = await import('node:fs');
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const vars = toml.split(/^\[vars\]$/m)[1].split(/^\[/m)[0].split('\n').filter((l) => /^[A-Z_0-9]+\s*=/.test(l));
  assert.ok(vars.length <= 116, `${vars.length} [vars] + 11 secrets > 128 text bindings`);
  let called = 0;
  const target = await profileTarget({ env: { CF_PROFILE_TOKEN: 'tok' }, fetchFn: async () => { called++; throw new Error('no lookup expected'); } });
  assert.deepEqual(target, { account: 'f0f93887ea8fee7008c7ebafef08aa8f', namespace: '67813b4daff840aea38cde75f29125ae' });
  assert.equal(called, 0);
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\nall passed');
