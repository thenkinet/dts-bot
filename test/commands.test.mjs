// commands.test.mjs: PR #113, the bot's commands from the DTS app (Commands tab). Same code as Telegram
// (runCommand); answers come back to the app; risk commands and the studies need Face ID in the last 5 minutes.
import assert from 'node:assert/strict';
const { default: worker, APP_COMMANDS } = await import('../src/worker.js');
import { AppDesk } from '../src/app/desk.js';
import { makeSession, COOKIE } from '../src/app/session.js';
import { APP_HTML } from '../src/app/page.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
function fakeStorage() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async ({ prefix = '' } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort()),
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
}

const ORIGIN = 'https://dts-bot.example.workers.dev';
const tgSent = [], engineCalls = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('api.telegram.org')) tgSent.push(JSON.parse(init.body).text);
  return Response.json({ ok: true });
};
let engineReply = { started: true, hours: 12 };
const desk = new AppDesk({ storage: fakeStorage() }, {});
const env = {
  ADMIN_TOKEN: 'a'.repeat(24), TELEGRAM_BOT_TOKEN: 'bot1', TELEGRAM_CHAT_ID: '111', PARADEX_ENV: 'testnet', MARKET: 'BTC-USD-PERP',
  APP: { idFromName: (n) => n, get: () => desk },
  ENGINE: { idFromName: (n) => n, get: () => ({ fetch: async (u, i) => {
    engineCalls.push({ url: String(u), body: i?.body ? JSON.parse(i.body) : null });
    if (String(u).includes('/state')) return Response.json({ target: null, last: null });
    if (String(u).includes('/exportfile')) return new Response(new Uint8Array([31, 139, 8]), { headers: { 'content-disposition': 'attachment; filename="rows.csv.gz"' } });
    return Response.json(engineReply);
  } }) },
  CONTROL: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ halted: true }) }) },
};
await desk.put('pk:cred1cred1cred1cred1', { id: 'cred1cred1cred1cred1', name: 'iPhone' });
const cookie = async (authAgoMs) => `${COOKIE}=${await makeSession(env.ADMIN_TOKEN, 'cred1cred1cred1cred1', Date.now() - authAgoMs)}`;
const cmd = async (body, { ago = 60 * 60_000, origin = ORIGIN, c } = {}) => worker.fetch(new Request(`${ORIGIN}/m/api/cmd`, {
  method: 'POST', headers: { origin, cookie: c ?? await cookie(ago), 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);

await t('not signed in: refused (401), nothing runs', async () => {
  engineCalls.length = 0;
  const r = await cmd({ cmd: 'status' }, { c: '' });
  assert.equal(r.status, 401);
  assert.equal((await r.json()).signin, true);
  assert.equal(engineCalls.length, 0);
});

await t('a read-only command runs with no fresh Face ID and its answer comes back to the app (not Telegram)', async () => {
  tgSent.length = 0;
  const r = await cmd({ cmd: 'status' });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.line, '/status');
  assert.match(j.out[0].text, /Alive\. Paradex testnet.*Halted: YES/);
  assert.equal(tgSent.length, 0);
});

await t('wrong origin, unknown command, odd options: refused', async () => {
  assert.equal((await cmd({ cmd: 'status' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await cmd({ cmd: 'start' })).status, 400);
  assert.equal((await cmd({ cmd: 'app' })).status, 400, '/app (setup links) is Telegram only');
  assert.equal((await cmd({ cmd: 'toString' })).status, 400);
  assert.equal((await cmd({ cmd: 'quotes', args: '<script>' })).status, 400);
});

await t('risk commands and the studies need Face ID in the last 5 minutes; then Telegram is told', async () => {
  for (const name of ['killall', 'flatten', 'resume', 'check', 'replay', 'flow']) {
    engineCalls.length = 0; tgSent.length = 0;
    const r = await cmd({ cmd: name });
    assert.equal(r.status, 403, name);
    assert.equal((await r.json()).fresh, false);
    assert.equal(engineCalls.length + tgSent.length, 0, `${name}: nothing ran`);
  }
  // /latencytest only explains without "go"; with "go" it is real orders
  assert.equal((await cmd({ cmd: 'latencytest' })).status, 200);
  assert.equal((await cmd({ cmd: 'latencytest', args: 'retail go 3' })).status, 403);
  tgSent.length = 0;
  const r = await cmd({ cmd: 'resume' }, { ago: 60_000 });
  assert.equal(r.status, 200);
  assert.ok(tgSent.some((x) => /From the DTS app \(iPhone, Face ID\): \/resume/.test(x)), 'Telegram told');
  assert.equal(APP_COMMANDS.killall.face, true);
});

await t('/replay from the app: the engine is told to answer to the app; the table lands in the results list', async () => {
  engineCalls.length = 0; engineReply = { started: true, hours: 12 };
  const j = await (await cmd({ cmd: 'replay', args: '12h' }, { ago: 60_000 })).json();
  assert.ok(j.job);
  const call = engineCalls.find((c) => c.url.endsWith('/replay'));
  assert.deepEqual(call.body, { hours: '12h', to: 'app', id: j.job });
  let res = await (await worker.fetch(new Request(`${ORIGIN}/m/api/cmd/result?id=${j.job}`, { headers: { cookie: await cookie(0) } }), env)).json();
  assert.equal(res.state, 'running');
  await desk.cmdDone(j.job, 'TABLE', true);              // what the engine does when the replay ends
  res = await (await worker.fetch(new Request(`${ORIGIN}/m/api/cmd/result?id=${j.job}`, { headers: { cookie: await cookie(0) } }), env)).json();
  assert.equal(res.state, 'done'); assert.equal(res.text, 'TABLE');
  const list = await (await worker.fetch(new Request(`${ORIGIN}/m/api/cmd/results`, { headers: { cookie: await cookie(0) } }), env)).json();
  assert.equal(list.items[0].id, j.job); assert.equal(list.items[0].cmd, '/replay 12h');
});

await t('a refused /replay (bot not paused) is marked failed at once, with the reason', async () => {
  engineReply = { refused: 'the bot is not paused: /replay runs only while paused' };
  const j = await (await cmd({ cmd: 'flow' }, { ago: 60_000 })).json();
  assert.equal(j.job, null);
  assert.match(j.out[0].text, /refused: the bot is not paused/);
  const items = (await desk.cmdResults(10)).filter((x) => x.cmd === '/flow');
  assert.equal(items[0].state, 'failed');
  engineReply = { started: true, hours: 12 };
});

await t('Download: a gzip file straight to the phone, signed in only', async () => {
  const r = await worker.fetch(new Request(`${ORIGIN}/m/api/export?kind=trades&hours=2`, { headers: { cookie: await cookie(0) } }), env);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/gzip');
  assert.match(engineCalls.at(-1).url, /\/exportfile\?kind=trades&hours=2$/);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/m/api/export?kind=rows`), env)).status, 401);
});

await t('Telegram commands still answer in Telegram (same code)', async () => {
  tgSent.length = 0;
  const secret = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${env.ADMIN_TOKEN}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await worker.fetch(new Request(`${ORIGIN}/telegram`, { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { text: '/status', chat: { id: 111 }, from: { id: 222 } } }) }), { ...env, TELEGRAM_USER_IDS: '222' });
  assert.ok(tgSent.some((x) => /^Alive\./.test(x)));
});

await t('page: a risk button is tapped twice, then Face ID starts straight from the tap (no wait before it)', () => {
  assert.match(APP_HTML, /data-cmd="killall"/);
  assert.match(APP_HTML, /if \(b\.classList\.contains\('r'\) && !b\.classList\.contains\('arm'\)\)/);
  const f = APP_HTML.slice(APP_HTML.indexOf('function faceThen'), APP_HTML.indexOf('function panel'));
  assert.match(f, /var r = faceId\('login'\);/);
  assert.ok(!/fetch|post\(|\.then\(function \(\) \{ var r/.test(f.split("faceId('login')")[0]), 'nothing async before Face ID');
});

if (fails) { console.log(`${fails} command test(s) failed`); process.exit(1); }
console.log('command tests passed');
