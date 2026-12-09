// app.test.mjs: PR #109, the DTS app (home-screen web app) with passkey sign-in. A fake iPhone (WebCrypto P-256
// key, as Apple's passkeys) answers the Worker exactly as Safari would; network and Durable Objects are faked.
import assert from 'node:assert/strict';
const { default: worker } = await import('../src/worker.js');
import { decode } from '../src/app/cbor.js';
import { derToRaw, b64u, unb64u } from '../src/app/passkey.js';
import { makeSession, checkSession, COOKIE } from '../src/app/session.js';
import { memoryStore } from '../src/app/store.js';
import { MAX_PASSKEYS } from '../src/app/routes.js';
import { APP_HTML, MANIFEST, ICON_PNG } from '../src/app/page.js';
import { DASHBOARD_HTML } from '../src/dashboard-page.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// ---------- fakes ----------
const HOST = 'dts-bot.example.workers.dev', ORIGIN = `https://${HOST}`;
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true, result: true }), { headers: { 'content-type': 'application/json' } });
};
function fakeStorage() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '' } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()) };
}
const engineCalls = [];
const stub = (answer) => ({ idFromName: (n) => n, get: () => ({ fetch: async (u) => { engineCalls.push(String(u)); return Response.json(answer(String(u))); } }) });
const newEnv = () => {
  const store = memoryStore(fakeStorage());
  return { TELEGRAM_BOT_TOKEN: 'bot123', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222', ADMIN_TOKEN: 'a'.repeat(24), MARKET: 'BTC-USD-PERP', PARADEX_ENV: 'prod',
    ENGINE: stub(() => ({ t: [1], live: { at: 1 } })), CONTROL: stub(() => ({ halted: true })), APP: { idFromName: (n) => n, get: () => store }, _store: store };
};
const req = (path, init = {}) => new Request(`${ORIGIN}${path}`, init);
const post = (env, path, body, { cookie, origin = ORIGIN } = {}) => worker.fetch(req(path, { method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) } }), env);
const get = (env, path, cookie) => worker.fetch(req(path, { headers: cookie ? { cookie } : {} }), env);
const cookieOf = (r) => (r.headers.get('set-cookie') || '').split(';')[0];
const secretFor = async (admin) => { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${admin}`)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''); };
const tg = async (env, text) => worker.fetch(req('/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': await secretFor(env.ADMIN_TOKEN) },
  body: JSON.stringify({ message: { text, chat: { id: 111 }, from: { id: 222 } } }) }), env);

// Minimal CBOR encoder (the authenticator's side).
function cbor(v) {
  const head = (major, n) => (n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : [major << 5 | 25, n >> 8, n & 255]);
  if (typeof v === 'number') return Uint8Array.from(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === 'string') { const b = new TextEncoder().encode(v); return Uint8Array.from([...head(3, b.length), ...b]); }
  if (v instanceof Uint8Array) return Uint8Array.from([...head(2, v.length), ...v]);
  if (v instanceof Map) { const parts = [...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)]); return Uint8Array.from([...head(5, v.size), ...parts]); }
  throw new Error('cbor test encoder: type');
}
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };
function rawToDer(raw) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.slice(i); if (b[0] & 0x80) b = cat(Uint8Array.of(0), b); return cat(Uint8Array.of(2, b.length), b); };
  const body = cat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return cat(Uint8Array.of(0x30, body.length), body);
}

// A fake iPhone holding passkeys. flags: UP 1 | UV 4 | AT 0x40.
async function phone({ rpId = HOST, origin = ORIGIN } = {}) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const credId = crypto.getRandomValues(new Uint8Array(20));
  const cd = (type, challenge, o = origin) => new TextEncoder().encode(JSON.stringify({ type, challenge, origin: o, crossOrigin: false }));
  return {
    id: b64u(credId),
    async create(options, { flags = 0x45, o, rp = rpId } = {}) {
      const cose = new Map([[1, 2], [3, -7], [-1, 1], [-2, unb64u(jwk.x)], [-3, unb64u(jwk.y)]]);
      const authData = cat(await sha(new TextEncoder().encode(rp)), Uint8Array.of(flags, 0, 0, 0, 0), new Uint8Array(16), Uint8Array.of(0, credId.length), credId, cbor(cose));
      return { id: b64u(credId), clientDataJSON: b64u(cd('webauthn.create', options.challenge, o)), attestationObject: b64u(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]))) };
    },
    async get(options, { flags = 0x05, o, rp = rpId, key = kp.privateKey, count = 0 } = {}) {
      const authData = cat(await sha(new TextEncoder().encode(rp)), Uint8Array.of(flags, count >>> 24, (count >> 16) & 255, (count >> 8) & 255, count & 255));
      const clientData = cd('webauthn.get', options.challenge, o);
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, cat(authData, await sha(clientData))));
      return { id: b64u(credId), clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(rawToDer(raw)) };
    },
  };
}
async function enrolVia(env, cred, p, opts) {
  const s = await (await post(env, '/m/api/enrol/start', cred)).json();
  const r = await post(env, '/m/api/enrol/finish', { challengeId: s.challengeId, ...(await p.create(s.options, opts)) });
  return r;
}
async function linkToken(env) {
  calls.length = 0;
  await tg(env, '/app');
  const m = calls.find((c) => c.url.endsWith('/sendMessage'));
  const tok = /\/m#setup=([A-Za-z0-9_-]+)/.exec(m.body.text);
  assert.ok(tok, m.body.text);
  return tok[1];
}
async function login(env, p, opts) {
  const s = await (await post(env, '/m/api/login/start', {})).json();
  return post(env, '/m/api/login/finish', { challengeId: s.challengeId, ...(await p.get(s.options, opts)) });
}

// ---------- pieces ----------
await t('CBOR: integers, bytes, text, maps; unsupported types refused', () => {
  assert.deepEqual(decode(Uint8Array.of(0x18, 100)).value, 100);
  assert.deepEqual(decode(Uint8Array.of(0x26)).value, -7);
  assert.deepEqual(decode(cbor(new Map([['a', Uint8Array.of(1, 2)]]))).value.get('a'), Uint8Array.of(1, 2));
  assert.throws(() => decode(Uint8Array.of(0xf5)), /unsupported/);   // true (simple value)
  assert.throws(() => decode(Uint8Array.of(0x42, 1)), /truncated/);
});

await t('Signature DER -> raw r||s, including short and zero-padded integers', () => {
  const raw = new Uint8Array(64); raw[0] = 0; raw[1] = 0x80; raw[31] = 7; raw[32] = 0x01; raw[63] = 9;
  assert.deepEqual(derToRaw(rawToDer(raw)), raw);
  assert.throws(() => derToRaw(Uint8Array.of(0x30, 2, 2, 0)), /bad signature/);
});

await t('Session cookie: signed with a key from ADMIN_TOKEN, 30 days, tamper / expiry / new token refused', async () => {
  const v = await makeSession('x'.repeat(24), 'A'.repeat(27), 1_000);
  assert.equal((await checkSession('x'.repeat(24), v, 2_000)).ok, true);
  assert.equal((await checkSession('x'.repeat(24), v, 1_000 + 30 * 86_400_000 + 1)).ok, false, 'expired');
  assert.equal((await checkSession('y'.repeat(24), v, 2_000)).ok, false, 'ADMIN_TOKEN changed: everyone signed out');
  assert.equal((await checkSession('x'.repeat(24), v.replace('A'.repeat(27), 'B'.repeat(27)), 2_000)).ok, false, 'tampered');
});

await t('Page, manifest and icon: own Worker only, no outside script, blue/red only', async () => {
  const env = newEnv();
  const r = await get(env, '/m');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.equal(html, APP_HTML);
  assert.ok(!/<script src=|https?:\/\//.test(html), 'no outside script or link');
  assert.ok(!/green|#0[0-9a-f]{1}[89a-f][0-9a-f]{3}\b/i.test(html.match(/<style>[\s\S]*<\/style>/)[0]), 'no green');
  const man = JSON.parse(await (await get(env, '/m/manifest.webmanifest')).text());
  assert.equal(man.start_url, '/app'); assert.equal(man.display, 'standalone'); assert.equal(JSON.parse(MANIFEST).name, 'DTS');
  const ic = await get(env, '/m/icon.png');
  assert.equal(ic.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await ic.arrayBuffer()).slice(0, 4), Uint8Array.of(0x89, 0x50, 0x4e, 0x47));
  assert.ok(ICON_PNG.length < 10_000);
});

await t('Dashboard page: the home-screen app links; Telegram script only outside the app', () => {
  assert.ok(DASHBOARD_HTML.includes('<link rel="manifest" href="/m/manifest.webmanifest">'));
  assert.match(DASHBOARD_HTML, /display-mode: standalone[\s\S]*telegram-web-app\.js/);
  assert.match(DASHBOARD_HTML, /location\.replace\('\/m\?from=app'\)/);
});

await t('PR #110: Face ID starts straight from the tap (iOS refuses it after a network call)', () => {
  const body = APP_HTML.slice(APP_HTML.indexOf('function faceId'), APP_HTML.indexOf('navigator.credentials.create', APP_HTML.indexOf('function faceId')));
  assert.ok(body.length > 0 && body.length < 1500);
  assert.ok(!/post\(|fetch\(|\.then\(/.test(body), 'nothing asynchronous between the tap and the passkey request');
  for (const b of ['b-enrol', 'b-login', 'b-confirm']) assert.match(APP_HTML, new RegExp(`\\$\\('${b}'\\)\\.onclick = function \\(\\) \\{\\n    var r = faceId\\(`));
  assert.match(APP_HTML, /4 \* 60000/, 'a prepared request is renewed before the bot forgets it (5 min)');
});

// ---------- the whole path ----------
await t('Telegram /app sends a one-time link; Face ID set-up stores only the public key and signs in', async () => {
  const env = newEnv(), p = await phone();
  assert.deepEqual(await (await get(env, '/m/api/me')).json(), { signedIn: false, enrolled: false });
  const tok = await linkToken(env);
  assert.equal([...env._store ? (await env._store.list('enrol:')) : []].length, 1);
  assert.ok(!JSON.stringify(await env._store.list('enrol:')).includes(tok), 'only the hash of the link is stored');
  const r = await enrolVia(env, { t: tok }, p);
  assert.equal(r.status, 200, await r.clone().text());
  const sc = r.headers.get('set-cookie');
  assert.match(sc, new RegExp(`^${COOKIE}=.+; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000$`));
  const stored = await env._store.get(`pk:${p.id}`);
  assert.deepEqual(Object.keys(stored.jwk).sort(), ['crv', 'kty', 'x', 'y'], 'public key only, no "d"');
  const me = await (await get(env, '/m/api/me', cookieOf(r))).json();
  assert.equal(me.signedIn, true); assert.equal(me.fresh, true); assert.equal(me.passkeys.length, 1); assert.equal(me.passkeys[0].me, true);
  // The link works once.
  const again = await post(env, '/m/api/enrol/start', { t: tok });
  assert.equal(again.status, 403);
  assert.match((await again.json()).error, /used or expired/);
});

await t('Signed in: the dashboard data and the live push work without Telegram; signed out: asked to sign in', async () => {
  const env = newEnv(), p = await phone();
  const c = cookieOf(await enrolVia(env, { t: await linkToken(env) }, p));
  engineCalls.length = 0;
  const r = await get(env, '/app/data?from=1&to=2', c);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.live.paused, true);
  assert.ok(j.ws, 'a live-push ticket');
  const ws = await worker.fetch(req(`/app/ws?ticket=${encodeURIComponent(j.ws)}`, { headers: { upgrade: 'websocket' } }), env);
  assert.equal(ws.status, 200);
  assert.ok(engineCalls.includes('https://engine/live'));
  // A Telegram-style ticket made for "app" with the bot token is NOT accepted.
  const { makeTicket } = await import('../src/live-push.js');
  const fake = await makeTicket(env.TELEGRAM_BOT_TOKEN, 'app');
  assert.equal((await worker.fetch(req(`/app/ws?ticket=${encodeURIComponent(fake)}`, { headers: { upgrade: 'websocket' } }), env)).status, 403);
  // No cookie, a wrong one, or after sign-out: 401 asking to sign in, the engine is not asked.
  engineCalls.length = 0;
  for (const bad of [undefined, `${COOKIE}=x.y.z.w`]) {
    const n = await get(env, '/app/data', bad);
    assert.equal(n.status, 401); assert.equal((await n.json()).signin, true);
  }
  const out = await post(env, '/m/api/logout', {}, { cookie: c });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(engineCalls.length, 0);
});

await t('Face ID sign-in on the home-screen app: a new 30-day session', async () => {
  const env = newEnv(), p = await phone();
  await enrolVia(env, { t: await linkToken(env) }, p);
  assert.deepEqual(await (await get(env, '/m/api/me')).json(), { signedIn: false, enrolled: true });
  const r = await login(env, p);
  assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await get(env, '/app/data', cookieOf(r))).status, 200);
});

await t('Refused: another site, another origin, no Face ID, another key, a reused challenge, an unknown passkey', async () => {
  const env = newEnv(), p = await phone(), other = await phone();
  await enrolVia(env, { t: await linkToken(env) }, p);
  const tries = [
    ['passkey made for another site', { rp: 'evil.example' }],
    ['wrong origin', { o: 'https://evil.example' }],
    ['Face ID', { flags: 0x01 }],
    ['signature does not match', { key: (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])).privateKey }],
  ];
  for (const [why, opts] of tries) {
    const r = await login(env, p, opts);
    assert.equal(r.status, 403, why);
    assert.match((await r.json()).error, new RegExp(why.replace(/[()]/g, '\\$&')));
    assert.equal(r.headers.get('set-cookie'), null);
  }
  const s = await (await post(env, '/m/api/login/start', {})).json();
  const answer = await p.get(s.options);
  assert.equal((await post(env, '/m/api/login/finish', { challengeId: s.challengeId, ...answer })).status, 200);
  assert.equal((await post(env, '/m/api/login/finish', { challengeId: s.challengeId, ...answer })).status, 403, 'a challenge works once');
  assert.match((await (await login(env, other)).json()).error, /not \(or no longer\) allowed/);
  // A POST from another web site is refused before anything is read.
  assert.equal((await post(env, '/m/api/login/start', {}, { origin: 'https://evil.example' })).status, 403);
  // Set-up with no Face ID (user verification) is refused too.
  const r2 = await enrolVia(env, { t: await linkToken(env) }, other, { flags: 0x41 });
  assert.equal(r2.status, 400);
});

await t('Backup set-up with the Admin token; a wrong one is refused', async () => {
  const env = newEnv(), p = await phone();
  const bad = await post(env, '/m/api/enrol/start', { admin: 'nope' });
  assert.equal(bad.status, 403); assert.match((await bad.json()).error, /not the Admin token/);
  const r = await enrolVia(env, { admin: env.ADMIN_TOKEN }, p);
  assert.equal(r.status, 200);
  assert.equal((await env._store.get(`pk:${p.id}`)).via, 'admin token');
});

await t('Removing a passkey needs Face ID in the last 5 min; a removed passkey no longer opens the dashboard', async () => {
  const env = newEnv(), a = await phone(), b = await phone();
  const ca = cookieOf(await enrolVia(env, { t: await linkToken(env) }, a));
  await enrolVia(env, { t: await linkToken(env) }, b);
  const old = `${COOKIE}=${await makeSession(env.ADMIN_TOKEN, a.id, Date.now() - 10 * 60_000)}`;
  const stale = await post(env, '/m/api/devices/remove', { id: b.id }, { cookie: old });
  assert.equal(stale.status, 403); assert.equal((await stale.json()).fresh, false);
  const cb = `${COOKIE}=${await makeSession(env.ADMIN_TOKEN, b.id, Date.now())}`;
  assert.equal((await get(env, '/app/data', cb)).status, 200);
  assert.equal((await post(env, '/m/api/devices/remove', { id: b.id }, { cookie: ca })).status, 200);
  assert.equal((await get(env, '/app/data', cb)).status, 401, 'full ask: the removed passkey is caught');
  assert.equal((await (await get(env, '/m/api/me', ca)).json()).passkeys.length, 1);
});

await t(`At most ${MAX_PASSKEYS} passkeys`, async () => {
  const env = newEnv();
  for (let i = 0; i < MAX_PASSKEYS; i++) assert.equal((await enrolVia(env, { admin: env.ADMIN_TOKEN }, await phone())).status, 200);
  assert.equal((await post(env, '/m/api/enrol/start', { admin: env.ADMIN_TOKEN })).status, 409);
});

await t('Telegram still works as before: /app/data with Telegram sign-in is untouched (no cookie needed)', async () => {
  const env = newEnv();
  const r = await worker.fetch(req('/app/data', { headers: { 'x-telegram-init-data': 'bad' } }), env);
  assert.equal(r.status, 403, 'Telegram path keeps its own check and message');
});

await t('PR #162: Add a device from the signed-in app (Face ID < 5 min), no Telegram; the new device is announced', async () => {
  const env = newEnv(), iphone = await phone(), mac = await phone();
  const alerts = [];
  env._store.appAlert = async (level, text) => { alerts.push({ level, text }); return true; };
  const ci = cookieOf(await enrolVia(env, { admin: env.ADMIN_TOKEN }, iphone));
  assert.equal((await post(env, '/m/api/devices/link', {})).status, 401, 'signed out: refused');
  const old = `${COOKIE}=${await makeSession(env.ADMIN_TOKEN, iphone.id, Date.now() - 10 * 60_000)}`;
  const stale = await post(env, '/m/api/devices/link', {}, { cookie: old });
  assert.equal(stale.status, 403); assert.equal((await stale.json()).fresh, false, 'Face ID older than 5 min: asked again');
  assert.equal((await post(env, '/m/api/devices/link', {}, { cookie: ci, origin: 'https://evil.example' })).status, 403, 'other sites refused');
  calls.length = 0;
  const r = await post(env, '/m/api/devices/link', {}, { cookie: ci });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.expiresAt > Date.now());
  assert.equal(calls.length, 0, 'nothing sent to Telegram');
  const tok = /^https:\/\/[^/]+\/m#setup=([A-Za-z0-9_-]{20,64})$/.exec(j.link);
  assert.ok(tok, j.link);
  const done = await (async () => {
    const s = await (await post(env, '/m/api/enrol/start', { t: tok[1] })).json();
    return post(env, '/m/api/enrol/finish', { challengeId: s.challengeId, name: 'Mac (Chrome)', ...(await mac.create(s.options)) });
  })();
  assert.equal(done.status, 200);
  const pk = await env._store.get(`pk:${mac.id}`);
  assert.equal(pk.via, 'app link'); assert.equal(pk.name, 'Mac (Chrome)');
  assert.equal((await post(env, '/m/api/enrol/start', { t: tok[1] })).status, 403, 'the link works once');
  assert.equal(alerts.length, 2, 'both new devices announced'); assert.equal(alerts[1].level, 'warning'); assert.match(alerts[1].text, /New device added to the DTS app: Mac \(Chrome\)/);
  assert.equal((await login(env, mac)).status, 200, 'the Mac signs in with its own passkey');
});

await t('PR #162: page offers Add a device, desktop wording, no Telegram needed to set up', () => {
  assert.match(APP_HTML, /id="b-link"/);
  assert.match(APP_HTML, /\$\('b-link'\)\.onclick = function \(\) \{ faceThen\(makeLink\); \};/, 'Face ID starts straight from the tap');
  assert.match(APP_HTML, /Use a phone or tablet/);
  const newCard = APP_HTML.slice(APP_HTML.indexOf('id="v-new"'), APP_HTML.indexOf('id="v-home"'));
  assert.match(newCard, /Add a device/); assert.match(newCard, /Admin token/); assert.doesNotMatch(newCard, /Telegram/);   // PR #197
});

if (fails) { console.log(`${fails} app test(s) failed`); process.exit(1); }
console.log('app tests passed');
