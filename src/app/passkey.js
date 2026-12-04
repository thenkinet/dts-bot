// passkey.js: sign-in to the DTS app with a passkey (WebAuthn), checked by our own Worker (PR #109).
//
// A passkey is a key pair made by the iPhone. The private half never leaves Apple's keychain (Apple
// Passwords, synced by iCloud) and is unlocked with Face ID; we keep only the public half. To sign in, the
// Worker sends a random challenge, the phone signs it, the Worker checks the signature. Nothing secret is
// stored by the bot and nothing goes in the public repo.
//
// Only what we need: ES256 keys (P-256, what Apple uses), attestation "none" (we trust the enrolment link,
// not the device maker), user verification (Face ID / code) required. Uses WebCrypto only: no library.

import { decode } from './cbor.js';

const te = new TextEncoder();
export const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function unb64u(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length > 20_000) throw new Error('bad base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const same = (a, b) => a.length === b.length && a.every((x, k) => x === b[k]);
export const randomId = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_AT = 0x40;

// authenticatorData: rpIdHash(32) flags(1) signCount(4) [credential: aaguid(16) len(2) id(len) COSE key].
export function parseAuthData(ad) {
  if (ad.length < 37) throw new Error('authenticator data too short');
  const out = { rpIdHash: ad.slice(0, 32), flags: ad[32], signCount: ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36] };
  if (out.flags & FLAG_AT) {
    if (ad.length < 55) throw new Error('credential data too short');
    const len = (ad[53] << 8) + ad[54];
    out.credId = ad.slice(55, 55 + len);
    if (out.credId.length !== len) throw new Error('credential id truncated');
    out.coseKey = decode(ad, 55 + len).value;
  }
  return out;
}

// COSE EC2 key (kty 2, alg -7 ES256, crv 1 P-256, x -2, y -3) -> JWK we can store and import.
export function coseToJwk(m) {
  if (!(m instanceof Map) || m.get(1) !== 2 || m.get(3) !== -7 || m.get(-1) !== 1) throw new Error('only ES256 (P-256) passkeys are accepted');
  const x = m.get(-2), y = m.get(-3);
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw new Error('bad P-256 key');
  return { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) };
}

// clientDataJSON must say: this type, our challenge, our origin, not from a cross-origin frame.
function checkClientData(bytes, { type, challenge, origin }) {
  let c;
  try { c = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error('bad client data'); }
  if (c.type !== type) throw new Error('wrong ceremony type');
  if (c.challenge !== challenge) throw new Error('challenge does not match (expired or reused)');
  if (c.origin !== origin) throw new Error(`wrong origin ${String(c.origin).slice(0, 80)}`);
  if (c.crossOrigin === true) throw new Error('cross-origin request refused');
}

async function checkAuthData(ad, rpId) {
  if (!same(ad.rpIdHash, await sha256(te.encode(rpId)))) throw new Error('passkey made for another site');
  if (!(ad.flags & FLAG_UP)) throw new Error('user not present');
  if (!(ad.flags & FLAG_UV)) throw new Error('Face ID (or the phone code) was not used');
}

// Options for navigator.credentials.create(), as JSON (the page turns base64url back into bytes).
export function registrationOptions({ rpId, challenge, userId, existing = [] }) {
  return {
    challenge, rp: { id: rpId, name: 'DTS' },
    user: { id: userId, name: 'dts-owner', displayName: 'DTS owner' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none', timeout: 120_000,
    excludeCredentials: existing.map((id) => ({ type: 'public-key', id })),
  };
}
export const loginOptions = ({ rpId, challenge }) => ({ challenge, rpId, userVerification: 'required', timeout: 120_000, allowCredentials: [] });

// Registration answer -> { id, jwk, signCount } to store. All fields base64url.
export async function verifyRegistration({ clientDataJSON, attestationObject }, { challenge, origin, rpId }) {
  checkClientData(unb64u(clientDataJSON), { type: 'webauthn.create', challenge, origin });
  const att = decode(unb64u(attestationObject)).value;
  if (!(att instanceof Map) || !(att.get('authData') instanceof Uint8Array)) throw new Error('bad attestation object');
  const ad = parseAuthData(att.get('authData'));
  await checkAuthData(ad, rpId);
  if (!ad.credId || !ad.coseKey) throw new Error('no new passkey in the answer');
  const jwk = coseToJwk(ad.coseKey);
  await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);   // a real point on the curve
  return { id: b64u(ad.credId), jwk, signCount: ad.signCount };
}

// WebAuthn signatures are DER (SEQUENCE of two INTEGERs); WebCrypto wants r||s, 32 bytes each.
export function derToRaw(der) {
  let i = 0;
  const take = () => { if (i >= der.length) throw new Error('bad signature'); return der[i++]; };
  if (take() !== 0x30) throw new Error('bad signature');
  let len = take(); if (len & 0x80) { const n = len & 0x7f; len = 0; for (let k = 0; k < n; k++) len = len * 256 + take(); }
  if (len !== der.length - i) throw new Error('bad signature');
  const int = () => {
    if (take() !== 0x02) throw new Error('bad signature');
    const n = take(); if (n < 1 || n > 33 || i + n > der.length) throw new Error('bad signature');
    let v = der.slice(i, i + n); i += n;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw new Error('bad signature');
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  const r = int(), s = int();
  if (i !== der.length) throw new Error('bad signature');
  const raw = new Uint8Array(64); raw.set(r); raw.set(s, 32); return raw;
}

// Sign-in answer, for a stored passkey { jwk, signCount } -> { signCount } (new count to store).
export async function verifyAssertion({ clientDataJSON, authenticatorData, signature }, stored, { challenge, origin, rpId }) {
  const cd = unb64u(clientDataJSON), adBytes = unb64u(authenticatorData);
  checkClientData(cd, { type: 'webauthn.get', challenge, origin });
  const ad = parseAuthData(adBytes);
  await checkAuthData(ad, rpId);
  const key = await crypto.subtle.importKey('jwk', stored.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const signed = new Uint8Array(adBytes.length + 32);
  signed.set(adBytes); signed.set(await sha256(cd), adBytes.length);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(unb64u(signature)), signed);
  if (!ok) throw new Error('signature does not match this passkey');
  // Synced passkeys (Apple) always send 0; a counter that goes backwards means a cloned key.
  if (ad.signCount !== 0 && stored.signCount && ad.signCount <= stored.signCount) throw new Error('passkey counter went backwards');
  return { signCount: ad.signCount };
}
