// The pause flag next to the engine (PR #40): a new pause flag starts paused; it is named and placed
// by ENGINE_REGION; a retired engine keeps its saved H1 rows readable, then clears itself.
import assert from 'node:assert/strict';
const { default: worker, Engine, Control } = await import('../src/worker.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

globalThis.fetch = async () => Response.json({ ok: true, result: true });

function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init)); let alarm = null;
  return {
    m, alarm: () => alarm,
    get: async (k) => m.get(k),
    put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    deleteAll: async () => m.clear(),
    list: async ({ prefix = '', start, end } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix) && (start == null || k >= start) && (end == null || k < end)).sort()),
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; },
  };
}

await t('A new pause flag starts paused; /resume clears it for good; /halt sets it again', async () => {
  const c = new Control({ storage: fakeStorage() }, {});
  const ask = async (p) => (await (await c.fetch(new Request(`https://control${p}`))).json()).halted;
  assert.match((await ask('/')).by, /new pause flag \(starts paused\)/);
  assert.equal(await ask('/resume'), null);
  assert.equal(await ask('/'), null, 'not paused again by the start rule');
  assert.equal((await ask('/halt?by=telegram')).by, 'telegram');
});

await t('An existing pause flag (already created) keeps its state', async () => {
  const c = new Control({ storage: fakeStorage({ createdAt: 1 }) }, {});
  assert.equal((await (await c.fetch(new Request('https://control/'))).json()).halted, null);
});

await t('The pause flag is named and placed by ENGINE_REGION, like the engine', async () => {
  const seen = [];
  const CONTROL = { idFromName: (n) => n, get: (id, opts) => { seen.push({ id, opts }); return { fetch: async () => Response.json({ halted: null }) }; } };
  const ADMIN = 'a'.repeat(20);
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${ADMIN}`));
  const secret = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const env = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', CONTROL, ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_CHAT_ID: '1', TELEGRAM_USER_IDS: '2',
    ENGINE: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({}) }) } };
  await worker.fetch(new Request('https://x.workers.dev/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ message: { text: '/resume', chat: { id: 1 }, from: { id: 2 } } }) }), env);
  assert.ok(seen.length >= 1);
  for (const s of seen) assert.deepEqual(s, { id: 'account@apac-ne', opts: { locationHint: 'apac-ne' } });
});

await t('A retired engine keeps its saved H1 rows for H1_KEEP_DAYS, drops its trading state, then clears itself', async () => {
  const storage = fakeStorage({ 'h1s:000000000000001': { rows: [] }, 'h1t:000000000000001': { rows: [] }, target: { side: 'BUY' }, inflight: { id: 1 } });
  const env = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', H1_KEEP_DAYS: '7', ENGINE: { idFromName: () => ({ toString: () => 'new' }) } };
  const old = new Engine({ storage, id: { toString: () => 'old' } }, env);
  await old.alarm();
  assert.deepEqual([...storage.m.keys()].sort(), ['h1s:000000000000001', 'h1t:000000000000001', 'retiredAt']);
  assert.ok(storage.alarm() > Date.now() + 6 * 86_400_000, 'woken again after the keep period');
  const csv = await (await old.fetch(new Request('https://engine/h1/export?hours=2&to=60000'))).text();
  assert.match(csv, /^t,/, 'still readable');
  await storage.put('retiredAt', Date.now() - 8 * 86_400_000);
  await old.alarm();
  assert.equal(storage.m.size, 0);
  assert.equal(storage.alarm(), null);
});

await t('/h1/export?region=apac reads the old engine; without it, the current one', async () => {
  const names = [];
  const ADMIN = 'a'.repeat(20);
  const env = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', ADMIN_TOKEN: ADMIN,
    ENGINE: { idFromName: (n) => { names.push(n); return n; }, get: () => ({ fetch: async () => new Response('t\n') }) } };
  const ask = (q) => worker.fetch(new Request(`https://x.workers.dev/h1/export${q}`, { headers: { 'x-admin-token': ADMIN } }), env);
  await ask('?region=apac'); await ask('');
  assert.deepEqual(names, ['BTC-USD-PERP@apac', 'BTC-USD-PERP@apac-ne']);
  names.length = 0; await ask('?region=../x');
  assert.deepEqual(names, ['BTC-USD-PERP@apac-ne'], 'a bad region name falls back to the current engine');
});

await t('WEBHOOKS off: /alert, /tick and /signal are refused (503) and never reach the engine, whatever the secret', async () => {
  let reached = 0;
  const env = { MARKET: 'BTC-USD-PERP', SIGNAL_SECRET: 's'.repeat(20), TICK_SECRET: 't'.repeat(20), ENGINE: { idFromName: (n) => n, get: () => ({ fetch: async () => { reached++; return Response.json({}); } }) } };
  const ts = new Date().toISOString();
  const bodies = { '/alert': { secret: env.SIGNAL_SECRET, ts }, '/tick': { secret: env.SIGNAL_SECRET, bar: ts, price: 1 }, '/signal': { secret: env.SIGNAL_SECRET, ts, id: 'a1', side: 'long' } };
  for (const w of [undefined, 'off', 'ON']) {
    for (const [path, body] of Object.entries(bodies)) {
      const r = await worker.fetch(new Request(`https://x.workers.dev${path}?key=${env.TICK_SECRET}`, { method: 'POST', body: JSON.stringify(body) }), { ...env, WEBHOOKS: w });
      assert.equal(r.status, 503, `${path} with WEBHOOKS=${w}`);
      assert.match(await r.text(), /webhooks are off/);
    }
  }
  assert.equal(reached, 0);
  const on = await worker.fetch(new Request('https://x.workers.dev/tick', { method: 'POST', body: JSON.stringify({ secret: 'wrong' }) }), { ...env, WEBHOOKS: 'on' });
  assert.equal(on.status, 403, 'on: the usual checks apply');
});

console.log(fails ? `\n${fails} FAILED` : '\nall region tests passed');
process.exit(fails ? 1 : 0);
