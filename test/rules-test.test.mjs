// The Paradex rules test (src/rules-test.js) against a fake Paradex that follows the rules support described: verdicts,
// safety (cannot fill, MAX_POSITION, order cap, clean-up), and that only the app (Face ID) can start it.
// Nothing here reaches Paradex.
import assert from 'node:assert/strict';
import { runRulesTest, describeRulesTest, rulesReminder, rulesWarning, RULES_MAX_ORDERS } from '../src/rules-test.js';
const { default: worker, Engine } = await import('../src/worker.js');
const { runCommand } = await import('../src/commands.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A fake venue on a fake clock. honest = behaves as support said; liar = no bump, cancels counted, batch per order.
function venue({ honest = true, noisy = false, lifeFromSend = false } = {}) {
  let clock = 1_000_000, n = 0, perSec = 3, perSecAt = clock, hourly = 500;
  const orders = new Map(), log = [];
  const bump = honest ? 300 : 10;
  const refill = () => { const k = Math.floor((clock - perSecAt) / 333); if (k > 0) { perSec = Math.min(3, perSec + k); perSecAt += k * 333; } };
  const take = () => { refill(); if (perSec > 0) { perSec--; hourly--; return true; } return false; };
  const headers = (c) => ({ headers: new Headers({ 'x-ratelimit-limit': '500', 'x-ratelimit-window': '3600', 'x-ratelimit-remaining': String(hourly) }), status: 200 });
  const client = (retail) => {
    const c = {
      onReply: null,
      market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10', fee_config: { rpi_fee: { maker_fee: { fee: '0.00005' } }, api_fee: { maker_fee: { fee: '0.00005' } }, interactive_fee: { maker_fee: { fee: '0' } } } }),
      bestPrices: async () => ({ bid: '90000', ask: '90001' }),
      ensureLogin: async () => {},
      placeOrder: async (o) => {
        const r = retail && take();
        log.push(['place', retail ? 'retail' : 'pro', o]);
        const id = `o${++n}`;
        orders.set(id, { id, status: 'NEW', price: o.price, openAt: clock + (r ? bump : 14), flags: r ? ['INTERACTIVE'] : [], retail: r });
        clock += 8;
        c.onReply?.(headers());
        return { id, status: 'NEW', flags: orders.get(id).flags };
      },
      placeBatch: async (list) => {
        if (!honest) { hourly -= list.length - 1; }
        if (noisy) hourly += 4;                           // 9 Dec run: the header rose 496 -> 499 within a second
        const r = retail && take();
        const out = [];
        for (const o of list) { const id = `o${++n}`; log.push(['place', 'batch', o]); orders.set(id, { id, status: 'NEW', price: o.price, openAt: clock + bump, flags: r ? ['INTERACTIVE'] : [], retail: r }); out.push({ id, flags: orders.get(id).flags }); }
        clock += 8; c.onReply?.(headers());
        return { orders: out, errors: [] };
      },
      modifyOrder: async (id, o) => {
        if (retail) take();
        log.push(['modify', id, o]);
        const x = orders.get(id); x.newPrice = o.price; x.modAt = clock + bump; x.openAt = Math.max(x.openAt, clock);
        clock += 8; c.onReply?.(headers());
        return { id, flags: x.flags };
      },
      cancelOrder: async (id) => {
        log.push(['cancel', id]);
        if (!honest) hourly--;
        const x = orders.get(id);
        const start = lifeFromSend ? (x.modAt ?? x.openAt) - bump : (x.modAt ?? x.openAt);   // PR #200: the quote life clock starts at resting (or, Thierry's reading, at sending)
        const life = x.retail && honest ? Math.max(clock, start + 300) : clock;   // 300 ms minimum quote life
        x.closeAt = life + 100;                          // Paradex shows CLOSED ~100 ms after (9 Dec run)
        clock = life + 8; c.onReply?.(headers());         // the answer waits for the quote life (9 Dec run: ack 285 ms)
        return {};
      },
      getOrder: async (id) => {
        clock += 8;
        const x = orders.get(id);
        if (x.modAt != null && clock >= x.modAt) { x.price = x.newPrice; x.modAt = null; }
        const status = x.closeAt != null && clock >= x.closeAt ? 'CLOSED' : clock >= x.openAt ? 'OPEN' : 'NEW';
        return { id, status, price: x.price, flags: x.flags };
      },
    };
    return c;
  };
  return { px: client(true), pro: client(false), log, orders, now: () => clock, sleep: async (ms) => { clock += ms; } };
}

await t('Rules test on an exchange that behaves as support said: every check confirmed, nothing left open', async () => {
  const v = venue();
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'BTC-USD-PERP', maxSize: '0.002', now: v.now, sleep: v.sleep, account: 'main account' });
  const byN = Object.fromEntries(r.checks.map((c) => [c.n, c.verdict]));
  assert.deepEqual(Object.keys(byN).map(Number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 19]);
  for (const [k, vd] of Object.entries(byN)) assert.equal(vd, 'confirmed', `check ${k}: ${JSON.stringify(r.checks.find((c) => c.n === Number(k)))}`);
  assert.deepEqual(r.leftOpen, []);
  assert.deepEqual(r.errors, []);
  assert.equal(r.orders, 23); assert.ok(r.orders <= RULES_MAX_ORDERS);
  for (const [k, , o] of v.log.filter(([k]) => k === 'place')) assert.deepEqual([o.side, o.price, ['POST_ONLY', 'RPI'].includes(o.instruction)], ['BUY', '81000', true], k);
  assert.ok(v.log.some(([k, w, o]) => k === 'place' && w === 'pro' && o.instruction === 'RPI'), 'an RPI order from the Pro login');
  const txt = describeRulesTest(r);
  assert.match(txt, /13 confirmed, 0 contradicted, 0 unclear/);
  assert.match(txt, /All test orders are cancelled and confirmed closed/);
  assert.match(txt, /0\.00005 = 0\.50 bp/);
});

await t('Rules test on an exchange that does NOT behave so: the wrong claims show CONTRADICTED', async () => {
  const v = venue({ honest: false });
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep });
  const byN = Object.fromEntries(r.checks.map((c) => [c.n, c.verdict]));
  for (const k of [1, 4, 5, 6, 7]) assert.equal(byN[k], 'contradicted', `check ${k}`);
  assert.deepEqual(r.leftOpen, []);
});

await t('Rules test refuses above MAX_POSITION (6 orders open at once) and an empty book; a halt stops it and it still cleans up', async () => {
  const v = venue();
  assert.match((await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.0004', now: v.now, sleep: v.sleep })).refused, /above MAX_POSITION/);
  assert.equal(v.log.length, 0);
  const e = venue(); e.px.bestPrices = async () => ({});
  assert.match((await runRulesTest({ px: e.px, pro: e.pro, market: 'M', now: e.now, sleep: e.sleep })).refused, /empty/);
  const h = venue();
  let calls = 0;
  const r = await runRulesTest({ px: h.px, pro: h.pro, market: 'M', maxSize: '0.002', now: h.now, sleep: h.sleep, stop: async () => (++calls > 2 ? 'a halt (/killall) was sent' : null) });
  assert.match(r.errors.join(), /stopped before "4 young cancel": a halt/);
  assert.equal(h.log.filter(([k]) => k === 'place').length, 2);
  assert.deepEqual(r.leftOpen, []);
});

await t('Regular re-runs: a reminder only after 7 days (never a run); a WARNING only when a rule is contradicted', async () => {
  const day = 86_400_000, now = 100 * day;
  assert.match(rulesReminder(null, now), /has not been run yet.*Face ID/);
  assert.equal(rulesReminder(now - 6 * day, now), null);
  assert.match(rulesReminder(now - 8 * day, now), /last ran 8 days ago/);
  const ok = await runRulesTest({ ...(() => { const v = venue(); return { px: v.px, pro: v.pro, now: v.now, sleep: v.sleep }; })(), market: 'M', maxSize: '0.002' });
  assert.equal(rulesWarning(ok), null);
  const v = venue({ honest: false });
  const bad = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep });
  assert.match(rulesWarning(bad), /PARADEX RULES: \d rule\(s\) did not hold.*#1 /);
});

await t('A header that rises within the test makes the budget checks (6, 7) unclear, not confirmed or contradicted', async () => {
  const v = venue({ noisy: true });
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep });
  const byN = Object.fromEntries(r.checks.map((c) => [c.n, c]));
  assert.equal(byN[6].verdict, 'unclear'); assert.equal(byN[7].verdict, 'unclear');
  assert.match(byN[7].seen, /not usable as a counter/);
});

await t('A refused modify still cancels its order; the clean-up waits until Paradex shows it closed', async () => {
  const v = venue();
  v.px.modifyOrder = async () => { throw Object.assign(new Error('PUT -> HTTP 400: verification failed on Curve'), { status: 400 }); };
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep });
  assert.match(r.errors.join(), /verification failed/);
  assert.deepEqual(r.leftOpen, []);
  assert.ok(r.checks.find((c) => c.n === 10), 'the test went on after the refused modify');
});

await t('With fills on (the app run): checks 13-18 follow checks 1-12 in one answer; no trader = unclear, flat', async () => {
  const v = venue();
  for (const c of [v.px, v.pro]) { c.positions = async () => ({ results: [] }); c.fills = async () => ({ results: [] }); }
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep, fills: true, fillOpts: { waitMs: 3000 } });
  assert.deepEqual(r.checks.map((c) => c.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  for (const c of r.checks.filter((c) => c.n >= 13 && c.n <= 18)) assert.equal(c.verdict, 'unclear');
  assert.equal(r.fillPart.flat, true); assert.deepEqual(r.leftOpen, []);
  const txt = describeRulesTest(r);
  assert.match(txt, /checks 13\+: tiny orders at the touch/);
  assert.match(txt, /Fill part: the account is flat again/);
});

await t('Check 19 (quote life clock): held cancels at 400-500 ms after sending = from resting; all instant = from sending (Thierry)', async () => {
  const v = venue();
  const r = await runRulesTest({ px: v.px, pro: v.pro, market: 'M', maxSize: '0.002', now: v.now, sleep: v.sleep });
  const c = r.checks.find((x) => x.n === 19);
  assert.equal(c.verdict, 'confirmed', c.seen);
  assert.match(c.seen, /cancel sent 400 ms after sending -> answered in 208 ms/);
  const w = venue({ lifeFromSend: true });
  const r2 = await runRulesTest({ px: w.px, pro: w.pro, market: 'M', maxSize: '0.002', now: w.now, sleep: w.sleep });
  const c2 = r2.checks.find((x) => x.n === 19);
  assert.equal(c2.verdict, 'contradicted', c2.seen);
  assert.deepEqual(r2.leftOpen, []);
});

// ---------- who can start it ----------
const sent = [], engineCalls = [];
globalThis.fetch = async (url, init = {}) => { sent.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true, result: true }); };
const env = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1',
  ENGINE: { idFromName: () => 'e', get: () => ({ fetch: async (u, init) => { engineCalls.push({ url: String(u), body: init?.body ? JSON.parse(init.body) : null }); return Response.json({ started: true, rules: true, sub: false }); } }) } };
const capture = (to) => { const outs = []; return { outs, out: { to, text: async (x) => { outs.push(x); }, pre: async (x) => { outs.push(x); } } }; };

await t('Only the app starts it: "/latencytest rules go" from Telegram is refused; "rules" alone only explains', async () => {
  const tg = capture('telegram');
  await runCommand(env, '/latencytest rules go', tg.out);
  assert.equal(engineCalls.length, 0);
  assert.match(tg.outs.join(), /only from the DTS app, with Face ID/);
  const ex = capture('app');
  await runCommand(env, '/latencytest rules', ex.out);
  assert.equal(engineCalls.length, 0);
  assert.match(ex.outs.join(), /PARADEX RULES TEST.*none can fill/s);
  const app = capture('app');
  await runCommand(env, '/latencytest rules go 5', app.out);
  assert.deepEqual(engineCalls.map((c) => c.body), [{ rules: true }]);
  assert.match(app.outs.join(), /Paradex rules test started/);
});

// The engine route: same refusals as /latencytest, then the rules test with the Retail and Pro clients; result to R2.
function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, m };
}
await t('Engine: LATENCY_TEST must be on; the rules test runs on the Retail + Pro clients and saves its answer to R2 lookups/rulestest/', async () => {
  const r2 = new Map();
  const eenv = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', PARADEX_ACCOUNT: '0xabc', PARADEX_PRIVATE_KEY: '0xdef', TELEGRAM_CHAT_ID: '1', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on',
    CONTROL: { idFromName: () => 'a', get: () => ({ fetch: async () => Response.json({ halted: { at: 1 }, lastHaltAt: 0 }) }) },
    ARCHIVE: { put: async (k, v) => { r2.set(k, v); } } };
  const post = (e) => e.fetch(new Request('https://engine/latencytest', { method: 'POST', body: JSON.stringify({ rules: true }) })).then((x) => x.json());
  const mk = (extra) => new Engine({ storage: fakeStorage(), id: { toString: () => 'x' }, waitUntil: () => {} }, { ...eenv, ...extra });
  assert.match((await post(mk({}))).refused, /LATENCY_TEST is not "on"/);
  const e = mk({ LATENCY_TEST: 'on' });
  const v = venue();
  let sub = null;
  e.px = () => v.pro; e.pxRetail = (s) => { sub = s; return v.px; };
  e.paradexBlocking = () => null;
  globalThis.setTimeout = ((orig) => (f, ms) => orig(f, 0))(globalThis.setTimeout);
  const r = await post(e);
  await e._latencyTest;
  assert.equal(r.started, true); assert.equal(r.rules, true); assert.equal(sub, false);
  assert.ok(r2.has('lookups/rulestest/latest.txt') && r2.has('lookups/rulestest/latest.json'));
  assert.match(r2.get('lookups/rulestest/latest.txt'), /Paradex rules test \(real orders\)/);
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /Paradex rules test/);
});

console.log(fails ? `\n${fails} FAILED` : '\nall rules-test tests passed');
process.exit(fails ? 1 : 0);
