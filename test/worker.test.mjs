// Worker routes that need no exchange: /health, /setup, Telegram linking. Network is mocked.
import assert from 'node:assert/strict';
const { default: worker, SECRET_NAMES } = await import('../src/worker.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.message}`); } };

const calls = [];
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
  return new Response(JSON.stringify({ ok: true, result: true }), { headers: { 'content-type': 'application/json' } });
};
const base = { WEBHOOKS: 'on', PARADEX_ENV: 'testnet', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', MAX_DAILY_LOSS: '50',
  PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later', TELEGRAM_BOT_TOKEN: 'bot123', SIGNAL_SECRET: 's'.repeat(20), ADMIN_TOKEN: 'a'.repeat(20),
  TELEGRAM_ON: 'on' };   // PR #197: these tests check the old Telegram path; the switched-off path is tested below
const req = (path, init) => new Request(`https://dts-bot.example.workers.dev${path}`, init);
const secretFor = async (admin) => { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${admin}`)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''); };
const tg = async (env, text, chat = 111, from = 222, secret) => worker.fetch(req('/telegram', { method: 'POST',
  headers: { 'X-Telegram-Bot-Api-Secret-Token': secret ?? await secretFor(env.ADMIN_TOKEN) },
  body: JSON.stringify({ message: { text, chat: { id: chat }, from: { id: from } } }) }), env);

await t('/health lists secret names, never values; "later" counts as missing', async () => {
  const j = await (await worker.fetch(req('/health'), base)).json();
  assert.deepEqual(j.missing, ['PARADEX_ACCOUNT', 'PARADEX_PRIVATE_KEY']);
  assert.equal(j.secrets.ADMIN_TOKEN, true);
  assert.ok(!JSON.stringify(j).includes(base.ADMIN_TOKEN) && !JSON.stringify(j).includes('bot123'));
  assert.equal(j.telegramLinked, false);
  assert.deepEqual(SECRET_NAMES.length, 5);
});

await t('PR #209: /probe, /binance and /egress need the admin token and start nothing without it', async () => {
  calls.length = 0;
  let engineCalls = 0;
  const env = { ...base, ENGINE: { idFromName: () => 'id', get: () => ({ fetch: async () => { engineCalls++; return Response.json({}); } }) } };
  for (const path of ['/probe', '/binance', '/egress']) {
    for (const headers of [{}, { 'x-admin-token': 'wrong' }, { 'x-admin-token': '' }]) {
      const r = await worker.fetch(req(path, { headers }), env);
      assert.equal(r.status, 403, `${path} ${JSON.stringify(headers)}`);
    }
  }
  assert.equal(calls.length, 0);
  assert.equal(engineCalls, 0);
});

await t('/setup with a wrong admin token does not touch Telegram', async () => {
  calls.length = 0;
  const r = await worker.fetch(req('/setup', { method: 'POST', body: new URLSearchParams({ token: 'wrong' }) }), base);
  assert.match(await r.text(), /not the one set/);
  assert.equal(calls.length, 0);
});

await t('/setup with the admin token registers the webhook with the derived secret', async () => {
  calls.length = 0;
  const r = await worker.fetch(req('/setup', { method: 'POST', body: new URLSearchParams({ token: base.ADMIN_TOKEN }) }), base);
  assert.match(await r.text(), /Telegram linked/);
  const hook = calls.find((c) => c.url.endsWith('/setWebhook'));
  assert.equal(hook.body.url, 'https://dts-bot.example.workers.dev/telegram');
  assert.equal(hook.body.secret_token, await secretFor(base.ADMIN_TOKEN));
});

await t('Telegram with a wrong webhook secret is refused', async () => {
  const r = await tg(base, '/start', 111, 222, 'nope');
  assert.equal(r.status, 403);
});

await t('Not linked: /start replies to the sender with chat and user numbers', async () => {
  calls.length = 0;
  await tg(base, '/start');
  const m = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.equal(m.body.chat_id, 111);
  assert.match(m.body.text, /Chat number: 111/);
  assert.match(m.body.text, /User number: 222/);
});

await t('Not linked: /killall does nothing', async () => {
  calls.length = 0;
  const r = await tg(base, '/killall');
  assert.equal(await r.text(), 'not linked');
  assert.equal(calls.length, 0);
});

const linked = { ...base, TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222' };
await t('Linked: a stranger is ignored', async () => {
  calls.length = 0;
  const r = await tg(linked, '/status', 111, 999);
  assert.equal(await r.text(), 'ignored');
  assert.equal(calls.length, 0);
});

await t('Linked: /start from the owner answers in the allowed chat', async () => {
  calls.length = 0;
  await tg(linked, '/start');
  const m = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.equal(m.body.chat_id, '111');
  assert.match(m.body.text, /Linked/);
});

await t('PR #108: an alert reaches Telegram with its level in front (shape + word)', async () => {
  calls.length = 0;
  const r = await worker.fetch(req('/alert', { method: 'POST', body: JSON.stringify({ secret: base.SIGNAL_SECRET, ts: Date.now(), msg: 'hi' }) }), linked);
  assert.equal(r.status, 200);
  const m = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.equal(m.body.chat_id, '111');
  const { VERSION } = await import('../src/version.js');
  assert.match(m.body.text, /^■ INFO · Alert received: \{"ts":\d+,"msg":"hi"\}\nbot /);
  assert.ok(m.body.text.endsWith(`bot ${VERSION}`));
  assert.ok(!m.body.text.includes(base.SIGNAL_SECRET));
});

// PR #197: Telegram switched off (the default: TELEGRAM_ON unset). Nothing is sent or obeyed there, except the
// emergency backup when the app cannot take an alert.
const offEnv = { ...linked, TELEGRAM_ON: undefined };
await t('PR #197: Telegram off: a command typed in Telegram is not obeyed and nothing is sent', async () => {
  calls.length = 0;
  const r = await tg(offEnv, '/killall');
  assert.equal(await r.text(), 'telegram off');
  assert.equal(calls.length, 0);
});
await t('PR #197: Telegram off: a wrong webhook secret is still refused', async () => {
  const r = await worker.fetch(req('/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'nope' }, body: '{}' }), offEnv);
  assert.equal(r.status, 403);
});
await t('PR #197: Telegram off: an INFO alert with no app sends nothing; a WARNING goes to the Telegram backup', async () => {
  const { alert, telegram } = await import('../src/telegram.js');
  calls.length = 0;
  assert.equal(await telegram(offEnv, 'hello'), false);
  await alert(offEnv, 'info', 'done');
  assert.equal(calls.length, 0);
  await alert(offEnv, 'warning', 'FEED STALE: x');
  const m = calls.find((c) => c.url.endsWith('/sendMessage'));
  assert.match(m.body.text, /^BACKUP · ▲ WARNING · FEED STALE: x\n\(The DTS app could not take this alert: app not deployed\.\)/);
});
await t('PR #197: Telegram off: with the app there, an alert goes to the app only', async () => {
  const { alert } = await import('../src/telegram.js');
  const got = [];
  const APP = { idFromName: () => 'x', get: () => ({ appAlert: async (l, x) => { got.push([l, x]); return true; } }) };
  calls.length = 0;
  assert.equal(await alert({ ...offEnv, APP }, 'critical', 'MAX_DAILY_LOSS: y'), true);
  assert.deepEqual(got, [['critical', 'MAX_DAILY_LOSS: y']]);
  assert.equal(calls.length, 0);
  const bad = { idFromName: () => 'x', get: () => ({ appAlert: async () => { throw new Error('down'); } }) };
  await alert({ ...offEnv, APP: bad }, 'critical', 'MAX_DAILY_LOSS: y');
  assert.match(calls.find((c) => c.url.endsWith('/sendMessage')).body.text, /^BACKUP · ● CRITICAL · MAX_DAILY_LOSS: y\n\(The DTS app could not take this alert: app unreachable\.\)/);
});

await t('/tick refuses a wrong secret, a bad price and a stale time; never reaches the engine then', async () => {
  const post = (b) => worker.fetch(req('/tick', { method: 'POST', body: JSON.stringify(b) }), base);
  assert.equal((await post({ secret: 'nope', ts: new Date().toISOString(), price: 1 })).status, 403);
  assert.equal((await post({ secret: base.SIGNAL_SECRET, ts: new Date().toISOString(), price: 0 })).status, 400);
  assert.equal((await post({ secret: base.SIGNAL_SECRET, ts: '2020-01-01T00:00:00Z', price: 1 })).status, 400);
});

await t('/tick: a bad source name or a missing bar time is refused', async () => {
  const post = (b) => worker.fetch(req('/tick', { method: 'POST', body: JSON.stringify(b) }), base);
  const bar = new Date(Date.now() - 60_000).toISOString();
  assert.equal((await post({ secret: base.SIGNAL_SECRET, bar, price: 1, src: 'Take Profit!' })).status, 400);
  assert.equal((await post({ secret: base.SIGNAL_SECRET, price: 1, src: 'takeprofit' })).status, 400);
});

console.log(fails ? `\n${fails} worker check(s) FAILED` : '\nAll worker checks passed');
process.exit(fails ? 1 : 0);
