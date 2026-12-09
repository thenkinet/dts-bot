// The pause flag next to the engine (PR #40): a new pause flag starts paused; it is named and placed
// by ENGINE_REGION; a retired engine keeps its saved H1 rows readable, then clears itself.
import { CroGate, CroDesk } from '../src/cro.js';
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
  const env = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', CONTROL, ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1', TELEGRAM_USER_IDS: '2',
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
  names.length = 0;
  const slotted = { ...env, ENGINE_SLOT: '3' };
  const ask2 = (q) => worker.fetch(new Request(`https://x.workers.dev/h1/export${q}`, { headers: { 'x-admin-token': ADMIN } }), slotted);
  await ask2('?region=apac-ne'); await ask2('?region=apac-ne&slot=2'); await ask2('');
  assert.deepEqual(names, ['BTC-USD-PERP@apac-ne', 'BTC-USD-PERP@apac-ne~2', 'BTC-USD-PERP@apac-ne~3'], 'the old Seoul engine had no slot; the live one is slot 3');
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

await t('/placeprobe on an engine or a pause flag: answers where it is, writes one marker, no alarm, no pause state', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => (String(u).includes('cdn-cgi/trace') ? new Response('colo=NRT\nloc=JP\n') : Response.json({ server_time: String(Date.now()) }));
  try {
    const es = fakeStorage();
    const e = new Engine({ storage: es, id: { toString: () => 'p' } }, { PARADEX_ENV: 'prod' });
    const j = await (await e.fetch(new Request('https://engine/placeprobe'))).json();
    assert.equal(j.where, 'NRT (JP)'); assert.ok(j.rttMin >= 0);
    assert.deepEqual([...es.m.keys()], ['probedAt']); assert.equal(es.alarm(), null, 'no minute loop started');
    const cs = fakeStorage();
    const c = new Control({ storage: cs }, { PARADEX_ENV: 'prod' });
    assert.equal((await (await c.fetch(new Request('https://control/placeprobe'))).json()).where, 'NRT (JP)');
    assert.deepEqual([...cs.m.keys()], ['probedAt'], 'no pause state yet');
    assert.match((await (await c.fetch(new Request('https://control/'))).json()).halted.by, /starts paused/, 'adopted later, it still starts paused');
  } finally { globalThis.fetch = realFetch; }
});

await t('Telegram /placeprobe asks 2 hints x 6 slots of each kind (PR #177: 5 and 6 added) + 14 Propr probes outside Asia (PR #186), with the names the bot would use; slots set the live names', async () => {
  const asked = [];
  const kind = (k) => ({ idFromName: (n) => n, get: (id, opts) => ({ fetch: async () => { asked.push([k, id, opts.locationHint]); return Response.json({ where: id.endsWith('~3') && opts.locationHint === 'apac-ne' ? 'NRT (JP)' : 'ICN (KR)', rttMin: id.endsWith('~3') ? 3 : 40 }); } }) });
  const ADMIN = 'a'.repeat(20);
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${ADMIN}`));
  const secret = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, i) => { if (String(u).endsWith('/sendMessage')) sent.push(JSON.parse(i.body).text); return Response.json({ ok: true, result: true }); };
  try {
    const env = { MARKET: 'BTC-USD-PERP', ENGINE_REGION: 'apac-ne', ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1', TELEGRAM_USER_IDS: '2', ENGINE: kind('engine'), CONTROL: kind('control') };
    await worker.fetch(new Request('https://x.workers.dev/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: JSON.stringify({ message: { text: '/placeprobe', chat: { id: 1 }, from: { id: 2 } } }) }), env);
    const probes = asked.filter(([, id, h]) => /~\d$/.test(id) && /^apac/.test(h));
    assert.equal(probes.length, 24);
    // PR #186: + engine probes outside Asia for Propr only (Europe 6 slots per hint, US 1 each), asked with ?far=1
    const far = asked.filter(([, , h]) => !/^apac/.test(h));
    assert.equal(far.length, 14);
    assert.ok(far.every(([k]) => k === 'engine'));
    assert.ok(far.some(([, id, h]) => id === 'BTC-USD-PERP@weur~6' && h === 'weur'));
    assert.ok(far.some(([, id, h]) => id === 'BTC-USD-PERP@wnam~1' && h === 'wnam'));
    assert.ok(probes.some(([k, id, h]) => k === 'engine' && id === 'BTC-USD-PERP@apac-ne~3' && h === 'apac-ne'));
    assert.ok(probes.some(([k, id, h]) => k === 'control' && id === 'account@apac~1' && h === 'apac'));
    // PR #180: the slot search text (best slot per venue; here only Paradex answered)
    const text = sent.find((x) => /Slot search: where would an engine be fastest/.test(x));
    assert.match(text, /Best slot per venue:\n  Paradex         apac-ne ~3 \(NRT \(JP\)\), 3 ms/);
    assert.match(text, /Pause flags: [^\n]*apac-ne ~3 NRT \(JP\)/);
  } finally { globalThis.fetch = realFetch; }
});

await t('Guard (PR #57): pause flag and account value read at the same time; a pause wins; a failed read stops the order', async () => {
  const mk = (ctl, acct) => {
    const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: ctl }) };
    const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'g' } }, { PARADEX_ENV: 'prod', MAX_DAILY_LOSS: '50', CONTROL });
    e._px = { accountInfo: acct };
    // PR #164: the CRO's ticket for the real account (cro.js), as the engine keeps it: $1,000 start, Propr 1-Step.
    e._cro = new CroGate();
    e._cro.set(new CroDesk().report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 50 }], Date.now()).tickets, Date.now());
    return e;
  };
  const wait = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
  // Both reads take 40 ms: done together, the guard takes ~40 ms, not ~80.
  let e = mk(async () => wait(40, Response.json({ halted: null })), async () => wait(40, { account_value: '1000' }));
  const t0 = Date.now();
  assert.equal(await e.guard(), null);
  assert.ok(Date.now() - t0 < 70, `took ${Date.now() - t0} ms`);
  // Paused: HALTED, even if the account read fails.
  e = mk(async () => Response.json({ halted: { by: 'telegram' } }), async () => { throw new Error('account down'); });
  assert.equal(await e.guard(), 'HALTED');
  // Pause flag unreadable: the order stops (throws), whatever the account says.
  e = mk(async () => { throw new Error('control down'); }, async () => ({ account_value: '1000' }));
  await assert.rejects(() => e.guard(), /control down/);
  // Not paused but the account read fails: the order stops.
  e = mk(async () => Response.json({ halted: null }), async () => { throw new Error('account down'); });
  await assert.rejects(() => e.guard(), /account down/);
});

await t('Guard (PR #164): the CRO on the live path: 80% of a Propr limit used or no fresh ticket = only reduce-only orders', async () => {
  const mk = (value) => {
    const CONTROL = { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ halted: null }) }) };
    const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'g' } }, { PARADEX_ENV: 'prod', MAX_DAILY_LOSS: '50', CONTROL });
    e._px = { accountInfo: async () => ({ account_value: String(value) }) };
    e._cro = new CroGate();
    return e;
  };
  // $1,000 at 00:00 UTC, 1-Step: daily limit 3% = $30 (under the $50 cap). Pause from $976 (80%), flatten from $973.
  const ticket = (e) => e._cro.set(new CroDesk().report([{ scope: 'account', equity: 1000, plan: 'propr-1step', capUsd: 50 }], Date.now()).tickets, Date.now());
  let e = mk(990); ticket(e);
  assert.equal(await e.guard({ reduceOnly: false }), null, '$10 down (33%): allowed');
  e = mk(980); ticket(e);
  assert.equal(await e.guard({ reduceOnly: false }), null, '$20 down (67%, shrink): Track A still allowed');
  e = mk(976); ticket(e);
  assert.match(await e.guard({ reduceOnly: false }), /^CRO PAUSE/);
  assert.equal(await e.guard({ reduceOnly: true }), null, 'reducing the position is always allowed');
  e = mk(972); ticket(e);
  assert.match(await e.guard({ reduceOnly: false }), /^CRO FLATTEN/);
  e = mk(1000);   // no ticket at all (the CRO never answered): no new risk
  assert.match(await e.guard({ reduceOnly: false }), /no CRO ticket/);
  ticket(e); e._cro.tickets.account.until = Date.now() - 1;
  assert.match(await e.guard(), /expired/);
});

console.log(fails ? `\n${fails} FAILED` : '\nall region tests passed');
process.exit(fails ? 1 : 0);
