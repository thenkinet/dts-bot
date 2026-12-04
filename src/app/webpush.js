// webpush.js: Web Push sent by our own Worker (PR #111, step 3 of the own-app plan). No library, no third
// party: WebCrypto only. The only outside piece is Apple's push service (web.push.apple.com), which every
// iPhone app uses.
//
//   VAPID (RFC 8292): our key pair, made once by the bot itself and kept in AppDesk storage, signs a short
//   token in each request so Apple knows the push comes from us. No secret for Thierry to create.
//   Encryption (RFC 8291, aes128gcm): each message is encrypted for the phone's own key; Apple cannot read it.

import { b64u, unb64u } from './passkey.js';

const te = new TextEncoder();
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };

// A new VAPID key pair as JWKs (stored) plus the public key raw (65 bytes, base64url) for the phone.
export async function makeVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { privateJwk: priv, publicKey: b64u(pub) };
}

// "vapid t=<JWT>, k=<public key>" for one push service (aud = its origin). Valid 12 h (the limit is 24 h).
// sub: who to contact about our pushes; our own site URL (no e-mail address is shared).
export async function vapidHeader(vapid, endpoint, subject, now = Date.now()) {
  const aud = new URL(endpoint).origin;
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', vapid.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${head}.${body}`)));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}

// RFC 8291 + RFC 8188: one record. p256dh, auth: the phone's subscription keys (base64url).
// opts.serverKeys / opts.salt only for tests (fixed values); normally fresh random each message.
export async function encrypt(payload, { p256dh, auth }, opts = {}) {
  const uaPub = unb64u(p256dh), authSecret = unb64u(auth);
  if (uaPub.length !== 65 || authSecret.length !== 16) throw new Error('bad subscription keys');
  const as = opts.serverKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = opts.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const plain = cat(typeof payload === 'string' ? te.encode(payload) : payload, Uint8Array.of(2));   // 2 = last record
  if (plain.length > 3993) throw new Error('push message too long');
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  const rs = 4096;
  return cat(salt, Uint8Array.of(rs >>> 24, (rs >> 16) & 255, (rs >> 8) & 255, rs & 255, asPub.length), asPub, ct);
}

// Send one push. Returns { ok, status, gone } (gone = 404/410: the phone dropped this subscription).
// urgency: 'high' for CRITICAL (wakes the phone), 'normal' otherwise. ttl: seconds Apple keeps it if the phone is off.
export async function sendPush(sub, payload, { vapid, subject, urgency = 'normal', ttl = 3600, fetchFn = fetch, now } = {}) {
  const body = await encrypt(JSON.stringify(payload), sub);
  const r = await fetchFn(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidHeader(vapid, sub.endpoint, subject, now), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: urgency },
    body,
  });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410 };
}

// Push services we accept subscriptions for (an endpoint is a URL we will POST to: never an arbitrary host).
export const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function okEndpoint(url) {
  try { const u = new URL(url); return u.protocol === 'https:' && url.length < 1000 && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}
