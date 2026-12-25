// push.test.mjs: PR #111, alerts pushed to the phone by our own Worker (Web Push: VAPID + aes128gcm), the alert
// rules (CRITICAL repeats, WARNING grouped, INFO inbox only) and the daily test at 08:00 UTC+1.
import assert from 'node:assert/strict';
const { default: worker } = await import('../src/worker.js');
import { encrypt, vapidHeader, makeVapid, okEndpoint } from '../src/app/webpush.js';
import { Alarms } from '../src/app/alarms-door.js';
import { AppAlerts, GUARD_KEY, nextHeartbeat, kindOf, REPEAT_MS, REPEATS, GROUP_MS, HEARTBEAT_CHECK_MS } from '../src/app/alerts.js';
import { AppDesk } from '../src/app/desk.js';
import { memoryStore } from '../src/app/store.js';
import { b64u, unb64u } from '../src/app/passkey.js';
import { makeSession, COOKIE } from '../src/app/session.js';
import { SW_JS, APP_HTML } from '../src/app/page.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const te = new TextEncoder();
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };
function fakeStorage() {
  const m = new Map(); let alarm = null;
  return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '' } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()),
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; }, _alarm: () => alarm };
}

// A fake phone subscription: its own ECDH key and auth secret, and a decrypt as the phone would.
async function phoneSub(endpoint = 'https://web.push.apple.com/QK1abc') {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
  const hk = async (salt, ikm, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
  return {
    sub: { endpoint, keys: { p256dh: b64u(pub), auth: b64u(auth) } },
    async decrypt(body) {
      const salt = body.slice(0, 16), rs = (body[16] << 24) | (body[17] << 16) | (body[18] << 8) | body[19], idlen = body[20];
      const asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
      assert.equal(rs, 4096); assert.equal(idlen, 65);
      const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, kp.privateKey, 256));
      const ikm = await hk(auth, shared, cat(te.encode('WebPush: info\0'), pub, asPub), 32);
      const cek = await hk(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), nonce = await hk(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), ct));
      assert.equal(plain.at(-1), 2, 'last-record delimiter');
      return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
    },
  };
}
// Fake push service: records each POST; status per call from `answer`.
function pushService(answer = () => 201) {
  const sent = [];
  const fetchFn = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return new Response(null, { status: answer(url) }); };
  return { sent, fetchFn };
}

// ---------- crypto ----------
await t('Web Push encryption (RFC 8291 aes128gcm): only the phone can read it', async () => {
  const p = await phoneSub();
  const body = await encrypt(JSON.stringify({ hi: 'there' }), p.sub.keys);
  assert.deepEqual(await p.decrypt(body), { hi: 'there' });
  const other = await phoneSub();
  await assert.rejects(other.decrypt(body), 'another phone cannot decrypt');
  await assert.rejects(encrypt('x'.repeat(5000), p.sub.keys), /too long/);
});

await t('VAPID: our own key signs a 12 h token for the push service, our site as contact (no e-mail)', async () => {
  const v = await makeVapid();
  assert.equal(unb64u(v.publicKey).length, 65);
  const now = 1_800_000_000_000;
  const h = await vapidHeader(v, 'https://web.push.apple.com/QK1abc', 'https://dts-bot.example.workers.dev', now);
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.equal(k, v.publicKey);
  const [a, b, sig] = jwt.split('.');
  const claims = JSON.parse(new TextDecoder().decode(unb64u(b)));
  assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: now / 1000 + 12 * 3600, sub: 'https://dts-bot.example.workers.dev' });
  const pub = await crypto.subtle.importKey('raw', unb64u(v.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64u(sig), te.encode(`${a}.${b}`)));
});

await t('Only real push services are accepted as endpoints (the bot never POSTs to an arbitrary host)', () => {
  assert.equal(okEndpoint('https://web.push.apple.com/QK1abc'), true);
  assert.equal(okEndpoint('https://fcm.googleapis.com/fcm/send/x'), true);
  for (const bad of ['http://web.push.apple.com/x', 'https://evil.example/x', 'https://web.push.apple.com.evil.example/x', 'https://169.254.169.254/', 'nope']) assert.equal(okEndpoint(bad), false, bad);
});

// ---------- alert rules ----------
const rig = async (answer) => {
  const clock = { t: Date.UTC(2026, 11, 4, 10, 0) };
  const ps = pushService(answer), tg = [], bk = [];
  const a = new AppAlerts(memoryStore(fakeStorage(), () => clock.t), { now: () => clock.t, fetchFn: ps.fetchFn, telegram: async (x) => { tg.push(x); return true; }, backup: async (x) => { bk.push(x); return true; }, log: () => {} });
  const phone = await phoneSub();
  await a.subscribe(phone.sub, 'cred1', 'https://dts-bot.example.workers.dev');
  const read = async (i) => phone.decrypt(ps.sent[i].body);
  const run = async (ms) => { clock.t += ms; await a.onAlarm(); };
  return { a, ps, tg, bk, clock, read, run };
};

await t('CRITICAL: pushed at once (high urgency), reminders every 5 min, 3 at most', async () => {
  const r = await rig();
  const out = await r.a.alert('critical', 'MAX_DAILY_LOSS: account value 100 -> 90 today. Engine HALTED.');
  assert.equal(out.pushed, true);
  assert.equal(r.ps.sent.length, 1);
  assert.equal(r.ps.sent[0].headers.Urgency, 'high');
  assert.equal(r.ps.sent[0].headers['Content-Encoding'], 'aes128gcm');
  assert.match(r.ps.sent[0].headers.Authorization, /^vapid t=.+, k=.+$/);
  const m = await r.read(0);
  assert.equal(m.title, '● CRITICAL'); assert.match(m.body, /^MAX_DAILY_LOSS/); assert.equal(m.url, '/m#inbox'); assert.equal(m.id, out.id);
  await r.run(REPEAT_MS - 1000); assert.equal(r.ps.sent.length, 1, 'not before 5 min');
  for (let n = 1; n <= REPEATS; n++) { await r.run(REPEAT_MS); assert.equal(r.ps.sent.length, 1 + n); assert.equal((await r.read(n)).title, `● CRITICAL (reminder ${n}/${REPEATS})`); }
  assert.equal(r.bk.length, 0, 'no Telegram backup while reminders run');
  await r.run(REPEAT_MS * 3); assert.equal(r.ps.sent.length, 1 + REPEATS, 'no more after 3 reminders');
  // PR #197: still not seen 5 min after the last reminder -> the Telegram emergency backup, once.
  assert.equal(r.bk.length, 1);
  assert.match(r.bk[0], /^● CRITICAL · MAX_DAILY_LOSS: account value 100 -> 90 today\. Engine HALTED\.\n\(The DTS app: not seen in the app after 3 reminders\. Open the app and tap Seen\.\)$/);
  await r.run(REPEAT_MS * 3); assert.equal(r.bk.length, 1, 'once only');
  assert.equal(r.tg.length, 0);
});

await t('PR #197: a CRITICAL that reaches no phone goes to the Telegram backup at once; WARNING and INFO do not', async () => {
  const bk = [];
  const a = new AppAlerts(memoryStore(fakeStorage()), { backup: async (x) => { bk.push(x); return true; }, log: () => {} });
  await a.alert('info', 'done'); await a.alert('warning', 'FEED STALE: x');
  assert.equal(bk.length, 0);
  await a.alert('critical', 'ENGINE DOWN: y');
  assert.equal(bk.length, 1);
  assert.match(bk[0], /^● CRITICAL · ENGINE DOWN: y\n\(The DTS app: no phone received it \(0 signed up, 0 refused, 0 dropped by Apple\)/);
});

await t('CRITICAL: "Seen" (tap) stops the reminders', async () => {
  const r = await rig();
  const { id } = await r.a.alert('critical', 'RECONCILE: position 0.001 but target 0');
  await r.run(REPEAT_MS); assert.equal(r.ps.sent.length, 2);
  assert.equal(await r.a.seen(id), true);
  await r.run(REPEAT_MS); await r.run(REPEAT_MS);
  assert.equal(r.ps.sent.length, 2);
  assert.ok((await r.a.inbox())[0].seenAt);
  await r.run(REPEAT_MS * 4); assert.equal(r.bk.length, 0, 'seen: no Telegram backup (PR #197)');
});

await t('WARNING: one push per kind per 10 min, the rest in the inbox; INFO: inbox only', async () => {
  const r = await rig();
  assert.equal(kindOf('FEED STALE: Binance spot, nothing for 12 s'), 'FEED STALE');
  assert.equal((await r.a.alert('warning', 'FEED STALE: Binance spot, nothing for 12 s')).pushed, true);
  assert.equal((await r.a.alert('warning', 'FEED STALE: Binance perp (relay), nothing for 12 s')).pushed, false);
  assert.equal((await r.a.alert('warning', 'LIQUIDITY: Paradex mid is 60 bp from the mark')).pushed, true, 'another kind');
  r.clock.t += GROUP_MS + 1;
  assert.equal((await r.a.alert('warning', 'FEED STALE: Binance spot again')).pushed, true);
  assert.equal((await r.a.alert('info', 'FEED BACK: Binance spot is live again')).pushed, false);
  assert.equal(r.ps.sent.length, 3);
  assert.equal(r.ps.sent[0].headers.Urgency, 'normal');
  const inbox = await r.a.inbox();
  assert.equal(inbox.length, 5);
  assert.deepEqual(inbox.map((m) => m.level), ['info', 'warning', 'warning', 'warning', 'warning'], 'newest first');
});

await t('Inbox: HTML from Telegram-style messages is shown as text', async () => {
  const r = await rig();
  await r.a.alert('info', '<pre>a &lt; b</pre>');
  assert.equal((await r.a.inbox())[0].text, 'a < b');
});

await t('A phone that Apple dropped (410) is removed; another error keeps it', async () => {
  let code = 500;
  const r = await rig(() => code);
  await r.a.alert('critical', 'x: y');
  assert.equal((await r.a.subs()).length, 1, '500 keeps it');
  code = 410;
  const out = await r.a.alert('critical', 'x: z');
  assert.equal(out.gone, 1);
  assert.equal((await r.a.subs()).length, 0);
});

await t('Daily test: 08:00 UTC+1 = 07:00 UTC; confirmed by the phone -> nothing else', async () => {
  assert.equal(nextHeartbeat(Date.UTC(2026, 11, 4, 6, 59)), Date.UTC(2026, 11, 4, 7, 0));
  assert.equal(nextHeartbeat(Date.UTC(2026, 11, 4, 7, 0)), Date.UTC(2026, 11, 5, 7, 0));
  const r = await rig();
  const hb = Date.UTC(2026, 11, 5, 7, 0);
  assert.equal(await r.a.nextWake(), hb, 'scheduled when the phone subscribed');
  await r.run(hb - r.clock.t);
  assert.equal(r.ps.sent.length, 1);
  const m = await r.read(0);
  assert.equal(m.title, '■ DTS daily test'); assert.match(m.body, /08:00 UTC\+1/);
  assert.equal(await r.a.ack(m.id), true);
  await r.run(HEARTBEAT_CHECK_MS);
  assert.equal(r.tg.length, 0);
  assert.ok((await r.a.status()).heartbeat.ackedAt);
  assert.equal(await r.a.nextWake(), hb + 86_400_000, 'tomorrow 07:00 UTC');
});

await t('Daily test NOT confirmed by 08:30 UTC+1 -> Telegram says app alerts are broken (and the inbox too)', async () => {
  const r = await rig();
  const hb = Date.UTC(2026, 11, 5, 7, 0);
  await r.run(hb - r.clock.t);
  await r.run(HEARTBEAT_CHECK_MS);
  assert.equal(r.tg.length, 1);
  assert.match(r.tg[0], /^▲ WARNING · App alerts did NOT reach your phone: the daily test at 08:00 UTC\+1 was not confirmed/);
  assert.equal((await r.a.inbox())[0].level, 'warning');
});

await t('No phone subscribed: no daily test, no timer', async () => {
  const s = memoryStore(fakeStorage());
  const a = new AppAlerts(s, { fetchFn: async () => { throw new Error('no push expected'); } });
  await a.alert('critical', 'x: y');
  assert.equal(await a.nextWake() != null, true, 'only the reminder timer');
  const empty = new AppAlerts(memoryStore(fakeStorage()));
  assert.equal(await empty.nextWake(), null);
});

// ---------- through the Worker and AppDesk ----------
const HOST = 'dts-bot.example.workers.dev', ORIGIN = `https://${HOST}`;
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), init });
  if (String(url).startsWith('https://web.push.apple.com/')) return new Response(null, { status: 201 });
  return new Response(JSON.stringify({ ok: true, result: true }), { headers: { 'content-type': 'application/json' } });
};
const st = fakeStorage();
const desk = new AppDesk({ storage: st }, { TELEGRAM_BOT_TOKEN: 'bot123', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '111' });
const stub = (a) => ({ idFromName: (n) => n, get: () => ({ fetch: async () => Response.json(a) }) });
const env = { ADMIN_TOKEN: 'a'.repeat(24), WEBHOOKS: 'on', SIGNAL_SECRET: 's'.repeat(20), TELEGRAM_BOT_TOKEN: 'bot123', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222',
  APP: { idFromName: (n) => n, get: () => desk }, ENGINE: stub({}), CONTROL: stub({ halted: true }) };
const credId = 'C'.repeat(27);
await desk.put(`pk:${credId}`, { id: credId, name: 'iPhone', jwk: {}, signCount: 0, createdAt: 1, lastUsed: 1 });
const cookie = `${COOKIE}=${await makeSession(env.ADMIN_TOKEN, credId)}`;
const post = (path, body, { withCookie = true, origin = ORIGIN } = {}) => worker.fetch(new Request(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), ...(withCookie ? { cookie } : {}) } }), env);
const get = (path, withCookie = true) => worker.fetch(new Request(`${ORIGIN}${path}`, { headers: withCookie ? { cookie } : {} }), env);
const phone = await phoneSub();

await t('Service worker: served with scope "/", shows every push and confirms it; tap = seen + inbox', async () => {
  const r = await get('/m/sw.js', false);
  assert.equal(r.headers.get('service-worker-allowed'), '/');
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.equal(await r.text(), SW_JS);
  assert.match(SW_JS, /showNotification[\s\S]*\/m\/api\/push\/ack/);
  assert.match(SW_JS, /notificationclick[\s\S]*\/m\/api\/push\/seen[\s\S]*openWindow/);
  assert.match(APP_HTML, /\$\('b-push'\)\.onclick = function \(\) \{\n    if \(!swReg \|\| !pushKey\)[\s\S]{0,80}\n    swReg\.pushManager\.subscribe\(/, 'subscribe starts straight from the tap (iOS)');
});

await t('Turn on alerts: signed-in only, real push services only; the test alert reaches the phone encrypted', async () => {
  const key = (await (await get('/m/api/push/key', false)).json()).key;
  assert.equal(unb64u(key).length, 65);
  assert.equal((await post('/m/api/push/subscribe', { subscription: phone.sub }, { withCookie: false })).status, 401);
  assert.equal((await post('/m/api/push/subscribe', { subscription: { ...phone.sub, endpoint: 'https://evil.example/x' } })).status, 400);
  assert.equal((await post('/m/api/push/subscribe', { subscription: phone.sub })).status, 200);
  calls.length = 0;
  const r = await (await post('/m/api/push/test', {})).json();
  assert.equal(r.sent, 1);
  const p = calls.find((c) => c.url === phone.sub.endpoint);
  const m = await phone.decrypt(p.init.body);
  assert.equal(m.title, '■ TEST');
  // The phone's service worker confirms without an Origin header; a POST from another site is refused.
  assert.equal((await (await post('/m/api/push/ack', { id: m.id }, { withCookie: false, origin: null })).json()).ok, true);
  assert.equal((await post('/m/api/push/ack', { id: m.id }, { withCookie: false, origin: 'https://evil.example' })).status, 403);
  const inbox = await (await get('/m/api/push/inbox')).json();
  assert.ok(inbox.items[0].deliveredAt);
  assert.equal(inbox.status.phones, 1);
  assert.equal((await get('/m/api/push/inbox', false)).status, 401);
  assert.ok(st._alarm() != null, 'daily test timer set');
});

await t('An alert from the bot goes to Telegram AND to the phone (inbox + push), Telegram unchanged', async () => {
  calls.length = 0;
  const r = await worker.fetch(new Request(`${ORIGIN}/alert`, { method: 'POST', body: JSON.stringify({ secret: env.SIGNAL_SECRET, ts: Date.now(), msg: 'hi' }) }), env);
  assert.equal(r.status, 200);
  const tgMsg = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.match(JSON.parse(tgMsg.init.body).text, /^■ INFO · Alert received/);
  assert.equal(calls.filter((c) => c.url === phone.sub.endpoint).length, 0, 'INFO: inbox only, no buzz');
  const inbox = await (await get('/m/api/push/inbox')).json();
  assert.match(inbox.items[0].text, /^Alert received: \{"ts":\d+,"msg":"hi"\}$/);
  assert.equal(inbox.items[0].level, 'info');
});

await t('AppDesk alarm: a CRITICAL reminder fires from the Durable Object alarm', async () => {
  const before = calls.length;
  await desk.appAlert('critical', 'RECONCILE: DISASTER STOP FAILED: test');
  assert.equal(calls.slice(before).filter((c) => c.url === phone.sub.endpoint).length, 1);
  const due = await desk.alerts.nextWake();
  assert.ok(due > Date.now() + REPEAT_MS - 5000 && due <= Date.now() + REPEAT_MS, 'reminder in 5 min');
  assert.equal(st._alarm(), due);
});

await t('Chrome on iPhone: the page asks for Safari and offers the same one-time link to copy', () => {
  assert.match(APP_HTML, /\/CriOS\|FxiOS\|EdgiOS\/\.test\(navigator\.userAgent/);
  assert.match(APP_HTML, /'#setup=' \+ setup/);
  assert.match(APP_HTML, /Please use Safari for DTS/);
});

await t('Setup on an iPhone that already has its passkey (InvalidStateError) switches to Sign in', () => {
  const i = APP_HTML.indexOf("e.name === 'InvalidStateError'");
  assert.ok(i > 0);
  const blk = APP_HTML.slice(i, i + 500);
  assert.match(blk, /show\(\['v-signin'\]\)/);
  assert.match(blk, /prepare\('login'\)/);
});

await t('The guard\'s door: alerts reach the app with their level; a wrong level counts as a warning', async () => {
  const got = [], app = { appAlert: async (level, text) => { got.push([level, text]); return true; }, guardAlive: async (text) => { got.push(['alive', text]); return true; } };
  const door = new Alarms({}, { APP: { idFromName: () => 'x', get: () => app, getByName: () => app } });
  assert.equal(await door.tell('critical', 'Guard, a test'), true); assert.equal(await door.tell('alive', 'Guard, fine'), true);
  assert.deepEqual(got, [['critical', 'Guard, a test'], ['alive', 'Guard, fine']]);
  app.appAlert = async () => { throw new Error('gone'); };
  assert.equal(await door.tell('critical', 'x'), false, 'not taken: the guard tries again');
  assert.equal(await new Alarms({}, {}).tell('alive', 'x'), false);
});

await t('The guard\'s door with the real app store: "true" only after the alert is saved; a failed save is told', async () => {
  const st = fakeStorage(), later = [], desk = new AppDesk({ storage: st, waitUntil: (p) => later.push(p) }, {});
  const door = new Alarms({}, { APP: { idFromName: () => 'x', get: () => desk } });
  assert.equal(await door.tell('critical', 'Guard, a test'), true); assert.equal(await door.tell('strange', 'Guard, odd'), true);
  assert.equal(later.length, 0, 'nothing is left for later');
  const inbox = await desk.pushInbox(); assert.deepEqual(inbox.map((m) => m.level).sort(), ['critical', 'warning']);
  assert.ok([...st.m.keys()].some((k) => k.includes(':repeat:')), 'the reminder is set'); assert.ok(st._alarm() != null);
  assert.equal(await door.tell('alive', 'Guard, fine'), true); assert.equal((await desk.get(GUARD_KEY)).text, 'Guard, fine');
  st.put = async () => { throw new Error('storage is down'); };
  assert.equal(await door.tell('critical', 'x'), false);
});

await t('Daily test: it mentions a guard that is alive, warns when the guard went quiet, and says nothing before it is installed', async () => {
  for (const [ago, body, warned] of [[null, /this phone\.$/, false], [5 * 60_000, /this phone\. Guard, fine$/, false], [25 * 3_600_000, /this phone\.$/, true]]) {
    const p = await phoneSub(), ps = pushService(), now = Date.UTC(2026, 11, 28, 7, 0, 0), s = memoryStore(fakeStorage(), () => now);
    const a = new AppAlerts(s, { now: () => now, fetchFn: ps.fetchFn, log: () => {} });
    await a.subscribe(p.sub, 'c', 'https://x.test'); if (ago) await s.put(GUARD_KEY, { at: now - ago, text: 'Guard, fine' });
    await a.heartbeat(now);
    const got = await Promise.all(ps.sent.map((x) => p.decrypt(x.body)));
    assert.match(got[0].body, body); assert.equal(got.length, warned ? 2 : 1);
    if (warned) assert.match(got[1].body, /Last heard 25 hours ago/);
  }
});

if (fails) { console.log(`${fails} push test(s) failed`); process.exit(1); }
console.log('push tests passed');
