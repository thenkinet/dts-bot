// routes.js: the DTS app's routes under /m (PR #109, step 2 of the own-app plan). READ-ONLY for trading:
// nothing here places, changes or cancels an order, or touches the pause flag.
//
//   GET  /m                       the app page (set up, sign in, this phone's passkeys)
//   GET  /m/manifest.webmanifest  home-screen app description; GET /m/icon.png its icon
//   POST /m/api/enrol/start       {t} one-time setup link from Telegram /app, or {admin} the Admin token
//   POST /m/api/enrol/finish      the new passkey -> stored (public key only) + signed in
//   POST /m/api/login/start       a challenge for Face ID
//   POST /m/api/login/finish      the signed challenge -> signed in (30-day cookie)
//   GET  /m/api/me                signed in? passkeys list
//   POST /m/api/devices/remove    {id} remove a passkey (needs Face ID in the last 5 min)
//   POST /m/api/devices/link      PR #161: a one-time setup link for another device (signed in + Face ID in the last
//                                 5 min), so a computer (Chrome on the Mac) is added from the app, without Telegram
//   POST /m/api/logout
//   PR #111, alerts on the phone (Web Push from our own Worker):
//   GET  /m/sw.js                 the service worker: shows each push, confirms it, opens the inbox on tap
//   GET  /m/api/push/key          our public push key;  POST /m/api/push/subscribe {subscription}  (signed in)
//   GET  /m/api/push/inbox        the last alerts + push status (signed in);  POST /m/api/push/test (signed in)
//   POST /m/api/push/ack {id}     "shown on the phone" (from the service worker);  POST /m/api/push/seen {id}
//
// store: AppDesk over RPC (desk.js) or a fake with the same methods (tests).

import { registrationOptions, loginOptions, verifyRegistration, verifyAssertion, randomId } from './passkey.js';
import { makeSession, checkSession, readCookie, sessionCookie, clearCookie } from './session.js';
import { APP_HTML, MANIFEST, ICON_PNG, SW_JS } from './page.js';

export const ENROL_TTL_MS = 10 * 60_000;     // a setup link works once, for 10 minutes
export const CHALLENGE_TTL_MS = 5 * 60_000;  // a Face ID request must be answered within 5 minutes
export const FRESH_MS = 5 * 60_000;          // "Face ID just now" = within 5 minutes
export const MAX_PASSKEYS = 5;

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
const te = new TextEncoder();
const hashHex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// A one-time setup link (Telegram /app, or PR #161 "Add a device" in the app). Only the token's hash is stored.
export async function createEnrolLink(store, origin, by = 'telegram') {
  const t = randomId(24);
  await store.put(`enrol:${await hashHex(t)}`, { at: Date.now(), by }, ENROL_TTL_MS);
  return `${origin}/m#setup=${t}`;   // after "#": never sent to any server, so never in a log
}

// Who is signed in, from the cookie: { ok, credId, authAt, passkey } or { ok: false }. checkStore = false skips
// the store read (cheap check for frequent polls); a removed passkey is then caught on the next full check.
export async function appUser(request, env, store, { checkStore = true } = {}) {
  const s = await checkSession(env.ADMIN_TOKEN, readCookie(request));
  if (!s.ok) return { ok: false };
  if (!checkStore) return s;
  const pk = await store.get(`pk:${s.credId}`);
  return pk ? { ...s, passkey: pk } : { ok: false };
}

export async function handleApp(request, env, store, url = new URL(request.url)) {
  const p = url.pathname;
  if (p !== '/m' && !p.startsWith('/m/')) return null;
  if (request.method === 'GET') {
    if (p === '/m' || p === '/m/') return new Response(APP_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' } });
    if (p === '/m/manifest.webmanifest') return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'max-age=3600' } });
    if (p === '/m/icon.png') return new Response(ICON_PNG, { headers: { 'content-type': 'image/png', 'cache-control': 'max-age=86400' } });
    // Scope "/" so it serves the dashboard (/app) and this page; no-cache so a new version is picked up.
    if (p === '/m/sw.js') return new Response(SW_JS, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' } });
    if (p === '/m/api/push/key') return json({ key: await store.pushKey() });
    if (p === '/m/api/push/inbox') {
      const u = await appUser(request, env, store);
      if (!u.ok) return json({ error: 'Not signed in.' }, 401);
      const [items, status] = await Promise.all([store.pushInbox(60), store.pushStatus()]);
      return json({ items, status });
    }
    if (p === '/m/api/me') {
      const u = await appUser(request, env, store);
      if (!u.ok) return json({ signedIn: false, enrolled: (await store.list('pk:')).length > 0 });
      const keys = (await store.list('pk:')).map(([, v]) => ({ id: v.id, name: v.name, createdAt: v.createdAt, lastUsed: v.lastUsed, me: v.id === u.credId }));
      return json({ signedIn: true, name: u.passkey.name, authAt: u.authAt, fresh: Date.now() - u.authAt < FRESH_MS, passkeys: keys });
    }
    return new Response('not found', { status: 404 });
  }
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  // Our own page only: a POST from any other site is refused (with SameSite cookies, a second lock).
  // PR #111: the service worker's "shown" / "seen" may come without an Origin header; nothing else may.
  const origin0 = request.headers.get('origin');
  const swCall = p === '/m/api/push/ack' || p === '/m/api/push/seen';
  if (origin0 !== url.origin && !(swCall && origin0 == null)) return json({ error: 'wrong origin' }, 403);
  if (!env.ADMIN_TOKEN) return json({ error: 'ADMIN_TOKEN is not set in Cloudflare' }, 503);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'bad request' }, 400);
  const rpId = url.hostname, origin = url.origin;

  if (p === '/m/api/enrol/start') {
    let enrol = null;
    if (typeof body.t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(body.t)) {
      const k = `enrol:${await hashHex(body.t)}`;
      const rec = await store.get(k);
      if (rec) enrol = { key: k, by: rec.by || 'telegram' };
    } else if (safeEqual(body.admin, env.ADMIN_TOKEN)) enrol = { admin: true };
    if (!enrol) return json({ error: body.admin != null ? 'That is not the Admin token set in Cloudflare.' : 'This setup link is used or expired (10 min). Make a new one: DTS app on your iPhone, Alerts & settings, Add a device.' }, 403);
    const existing = (await store.list('pk:')).map(([, v]) => v.id);
    if (existing.length >= MAX_PASSKEYS) return json({ error: `Already ${MAX_PASSKEYS} passkeys: remove one first.` }, 409);
    const challengeId = randomId(16), challenge = randomId(32);
    await store.put(`chal:${challengeId}`, { challenge, purpose: 'enrol', enrol }, CHALLENGE_TTL_MS);
    return json({ challengeId, options: registrationOptions({ rpId, challenge, userId: randomId(16), existing }) });
  }

  if (p === '/m/api/enrol/finish') {
    const ch = typeof body.challengeId === 'string' ? await store.take(`chal:${body.challengeId}`) : null;
    if (!ch || ch.purpose !== 'enrol') return json({ error: 'Setup timed out: start again.' }, 403);
    // The setup link is used up only now, so a cancelled Face ID does not waste it.
    if (ch.enrol.key && !(await store.take(ch.enrol.key))) return json({ error: 'This setup link was already used.' }, 403);
    let cred;
    try { cred = await verifyRegistration(body, { challenge: ch.challenge, origin, rpId }); } catch (e) { return json({ error: `Passkey refused: ${e.message}` }, 400); }
    if (await store.get(`pk:${cred.id}`)) return json({ error: 'This passkey is already set up.' }, 409);
    const name = String(body.name || 'iPhone').replace(/[^\p{L}\p{N} '._()-]/gu, '').slice(0, 40) || 'iPhone';
    const now = Date.now();
    const via = ch.enrol.admin ? 'admin token' : ch.enrol.by === 'app' ? 'app link' : 'telegram link';
    await store.put(`pk:${cred.id}`, { id: cred.id, jwk: cred.jwk, signCount: cred.signCount, name, createdAt: now, lastUsed: now, via });
    // PR #161: every new passkey is announced as an app alert on the phone: one not made by you is
    // seen at once and removed under Alerts & settings.
    if (typeof store.appAlert === 'function') {
      try { await store.appAlert('warning', `New device added to the DTS app: ${name} (via ${via}). Not you? Remove it in the app: Alerts & settings, Passkeys.`); } catch { /* the sign-up itself is done */ }
    }
    return json({ ok: true, name }, 200, { 'set-cookie': sessionCookie(await makeSession(env.ADMIN_TOKEN, cred.id, now)) });
  }

  if (p === '/m/api/login/start') {
    const challengeId = randomId(16), challenge = randomId(32);
    await store.put(`chal:${challengeId}`, { challenge, purpose: 'login' }, CHALLENGE_TTL_MS);
    return json({ challengeId, options: loginOptions({ rpId, challenge }) });
  }

  if (p === '/m/api/login/finish') {
    const ch = typeof body.challengeId === 'string' ? await store.take(`chal:${body.challengeId}`) : null;
    if (!ch || ch.purpose !== 'login') return json({ error: 'Sign-in timed out: try again.' }, 403);
    const pk = typeof body.id === 'string' && body.id.length < 300 ? await store.get(`pk:${body.id}`) : null;
    if (!pk) return json({ error: 'This passkey is not (or no longer) allowed. Add this device again from the DTS app on your iPhone (Alerts & settings, Add a device).' }, 403);
    let r;
    try { r = await verifyAssertion(body, pk, { challenge: ch.challenge, origin, rpId }); } catch (e) { return json({ error: `Sign-in refused: ${e.message}` }, 403); }
    const now = Date.now();
    await store.put(`pk:${pk.id}`, { ...pk, signCount: r.signCount, lastUsed: now });
    return json({ ok: true, name: pk.name }, 200, { 'set-cookie': sessionCookie(await makeSession(env.ADMIN_TOKEN, pk.id, now)) });
  }

  if (p === '/m/api/logout') return json({ ok: true }, 200, { 'set-cookie': clearCookie() });

  // ---- PR #111: alerts on the phone ----
  const okId = (x) => typeof x === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(x);
  if (p === '/m/api/push/ack') return json({ ok: okId(body.id) ? await store.pushAck(body.id) : false });
  if (p === '/m/api/push/seen') return json({ ok: okId(body.id) ? await store.pushSeen(body.id) : false });
  if (p.startsWith('/m/api/push/')) {
    const u = await appUser(request, env, store);
    if (!u.ok) return json({ error: 'Not signed in.' }, 401);
    if (p === '/m/api/push/subscribe') {
      try { await store.pushSubscribe(body.subscription, u.credId, origin); } catch (e) { return json({ error: String(e?.message || e) }, 400); }
      return json({ ok: true });
    }
    if (p === '/m/api/push/unsubscribe') { if (typeof body.endpoint === 'string') await store.pushUnsubscribe(body.endpoint); return json({ ok: true }); }
    if (p === '/m/api/push/test') return json({ ok: true, ...(await store.pushTest()) });
  }

  // PR #161: "Add a device" from the signed-in app: a one-time link (10 min) to open on the new device. Fresh Face ID
  // required, as for removing one, so a phone left unlocked and signed in cannot quietly add a stranger's device.
  if (p === '/m/api/devices/link') {
    const u = await appUser(request, env, store);
    if (!u.ok) return json({ error: 'Not signed in.' }, 401);
    if (Date.now() - u.authAt >= FRESH_MS) return json({ error: 'Confirm with Face ID first.', fresh: false }, 403);
    if ((await store.list('pk:')).length >= MAX_PASSKEYS) return json({ error: `Already ${MAX_PASSKEYS} passkeys: remove one first.` }, 409);
    return json({ ok: true, link: await createEnrolLink(store, origin, 'app'), expiresAt: Date.now() + ENROL_TTL_MS });
  }

  if (p === '/m/api/devices/remove') {
    const u = await appUser(request, env, store);
    if (!u.ok) return json({ error: 'Not signed in.' }, 401);
    if (Date.now() - u.authAt >= FRESH_MS) return json({ error: 'Confirm with Face ID first.', fresh: false }, 403);
    if (typeof body.id !== 'string' || !(await store.get(`pk:${body.id}`))) return json({ error: 'No such passkey.' }, 404);
    await store.del(`pk:${body.id}`);
    return json({ ok: true }, 200, body.id === u.credId ? { 'set-cookie': clearCookie() } : {});
  }

  return new Response('not found', { status: 404 });
}
