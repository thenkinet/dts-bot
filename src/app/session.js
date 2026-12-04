// session.js: the DTS app's sign-in cookie (PR #109).
//
// After a passkey sign-in, the Worker sets one cookie: "<passkey id>.<expiry>.<last Face ID>.<HMAC>".
// The HMAC key is derived from ADMIN_TOKEN (like the Telegram webhook secret), so there is no new secret
// to create, and changing ADMIN_TOKEN in Cloudflare signs every phone out at once.
// HttpOnly (page scripts cannot read it), Secure, SameSite=Lax; valid 30 days.
// "Last Face ID" lets risky buttons (later PRs) ask for a fresh passkey check.

export const COOKIE = '__Host-dts';
export const SESSION_DAYS = 30;
const te = new TextEncoder();

async function mac(admin, text) {
  const k = await crypto.subtle.importKey('raw', te.encode(`dts-app-session:${admin}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, te.encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function makeSession(admin, credId, now = Date.now()) {
  if (!admin) throw new Error('ADMIN_TOKEN not set');
  const body = `${credId}.${now + SESSION_DAYS * 86_400_000}.${now}`;
  return `${body}.${await mac(admin, body)}`;
}

export const sessionCookie = (value) => `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}`;
export const clearCookie = () => `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

export function readCookie(request) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

// -> { ok: true, credId, exp, authAt } or { ok: false }. Checks the signature and the expiry only; whether the
// passkey still exists (not removed) is checked by the caller against the store.
export async function checkSession(admin, value, now = Date.now()) {
  if (!admin || typeof value !== 'string' || value.length > 300) return { ok: false };
  const parts = value.split('.');
  if (parts.length !== 4) return { ok: false };
  const [credId, exp, authAt, sig] = parts;
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(credId) || !/^[0-9a-f]{64}$/.test(sig)) return { ok: false };
  if (!(Number(exp) > now) || !(Number(authAt) <= now + 60_000)) return { ok: false };
  const want = await mac(admin, `${credId}.${exp}.${authAt}`);
  let d = 0;
  for (let i = 0; i < 64; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return d === 0 ? { ok: true, credId, exp: Number(exp), authAt: Number(authAt) } : { ok: false };
}
