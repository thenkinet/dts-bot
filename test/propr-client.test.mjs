// propr-client.test.mjs: PR #168, the READ-ONLY Propr connection (propr-client.js) and /propr. A fake Propr answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ProprClient, proprLook, describePropr, PROPR_API } from '../src/propr-client.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const KEY = 'pk_live_test_only';

function fakePropr({ attempt = { attemptId: 'urn:prp-attempt:1', status: 'active', accountId: 'urn:prp-account:abc12345' },
  detail = { currentPhase: { order: 1, status: 'active', startingBalance: '5000', startedAt: '2026-12-06T14:00:00Z' } },
  positions = [
    { status: 'open', asset: 'BTC', positionSide: 'long', quantity: '0.025', entryPrice: '90000', markPrice: '90500', unrealizedPnl: '12.5', realizedPnl: '0', cumulativeTradingFees: '1.69', cumulativeFunding: '-0.1', createdAt: '2026-12-07T08:00:00Z' },
    { status: 'open', asset: 'BTC', positionSide: 'short', quantity: '0', realizedPnl: '0', cumulativeTradingFees: '0', createdAt: '2026-12-07T08:00:00Z' },
    { status: 'closed', asset: 'BTC', positionSide: 'long', quantity: '0', realizedPnl: '20', cumulativeTradingFees: '3.4', cumulativeFunding: '0', createdAt: '2026-12-06T15:00:00Z' },
    { status: 'closed', asset: 'BTC', positionSide: 'long', quantity: '0', realizedPnl: '999', cumulativeTradingFees: '0', createdAt: '2026-12-01T15:00:00Z' }],
  orders = [], down = false } = {}) {
  const calls = [];
  let clock = 0;
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    clock += 40;
    if (down) throw new Error('connect failed');
    const u = new URL(url), p = u.pathname.replace('/v1', '');
    const json = (b, status = 200) => ({ ok: status < 300, status, json: async () => b });
    if (p === '/health') return json({ status: 'OK' });
    if (init.headers['X-API-Key'] !== KEY) return json({ message: 'unauthorized' }, 401);
    if (p === '/challenge-attempts') return json({ data: attempt ? [attempt] : [] });
    if (p.startsWith('/challenge-attempts/')) return json({ ...attempt, ...detail });
    if (p.endsWith('/positions')) return json({ data: positions });
    if (p.endsWith('/orders')) return json({ data: orders });
    return json({ message: 'not found' }, 404);
  };
  return { calls, fetcher, now: () => clock };
}

await t('the client can only read: every request is a GET, and it has no order method', async () => {
  const f = fakePropr(), c = new ProprClient({ key: KEY, fetcher: f.fetcher, now: f.now });
  await proprLook(c);
  assert.ok(f.calls.length >= 4);
  assert.ok(f.calls.every((x) => x.init.method === 'GET'), 'only GET');
  for (const m of ['placeOrder', 'createOrder', 'createOrders', 'cancelOrder', 'cancel', 'post', 'put', 'delete'])
    assert.equal(typeof c[m], 'undefined', `no ${m}`);
  const src = readFileSync(new URL('../src/propr-client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /method:\s*'(POST|PUT|DELETE|PATCH)'/);
  assert.equal(PROPR_API, 'https://api.propr.xyz/v1');
});

await t('/propr: round trip, balance, positions (zero ones left out), no orders; key sent only as a header', async () => {
  const f = fakePropr(), c = new ProprClient({ key: KEY, fetcher: f.fetcher, now: f.now });
  const L = await proprLook(c), txt = describePropr(L);
  assert.equal(L.ping.n, 3);
  assert.match(txt, /READ ONLY/);
  assert.match(txt, /round trip 40 ms/);
  assert.match(txt, /phase 1/);
  // PR #170: balance = 5,000 + realized 20 - fees (1.69 + 3.4) + funding -0.1 = 5,014.81 (the 999 is before this phase)
  assert.match(txt, /Balance: 5,014\.81 USD \(start 5,000\.00, realized 20\.00, fees 5\.09, funding -0\.10\)/);
  assert.match(txt, /Equity: 5,027\.31 USD \(balance \+ open PnL 12\.50\)/);
  assert.match(txt, /Profit\/loss: 27\.31 USD \(0\.55%\)/);
  assert.match(txt, /BTC long 0\.025/);
  assert.doesNotMatch(txt, /short 0\b/);
  assert.match(txt, /Open orders: none/);
  assert.ok(f.calls.every((x) => !x.url.includes(KEY)), 'key never in a URL');
  assert.ok(!txt.includes(KEY), 'key never shown');
  assert.equal(f.calls.find((x) => x.url.endsWith('/health')).init.headers['X-API-Key'], undefined, 'health without the key');
});

await t('PR #170: a fresh $5k challenge with no trades: balance and equity 5,000.00; no phase found -> says so', async () => {
  const f = fakePropr({ positions: [] });
  const txt = describePropr(await proprLook(new ProprClient({ key: KEY, fetcher: f.fetcher, now: f.now })));
  assert.match(txt, /Balance: 5,000\.00 USD/); assert.match(txt, /Equity: 5,000\.00 USD/); assert.match(txt, /Positions: none/);
  const g = fakePropr({ detail: {} });
  assert.match(describePropr(await proprLook(new ProprClient({ key: KEY, fetcher: g.fetcher, now: g.now }))), /Balance: not given by Propr/);
});

await t('no key: only the public health check, and says how to add the key', async () => {
  const f = fakePropr(), c = new ProprClient({ key: '', fetcher: f.fetcher, now: f.now });
  const txt = describePropr(await proprLook(c));
  assert.ok(f.calls.every((x) => x.url.endsWith('/health')));
  assert.match(txt, /Key: not set.*PROPR_API_KEY/);
});

await t('Propr down or key refused: says so, never throws', async () => {
  const d = fakePropr({ down: true });
  assert.match(describePropr(await proprLook(new ProprClient({ key: KEY, fetcher: d.fetcher, now: d.now }))), /Reached: NO|could not read/);
  const w = fakePropr();
  assert.match(describePropr(await proprLook(new ProprClient({ key: 'pk_live_wrong', fetcher: w.fetcher, now: w.now }))), /could not read it \(Propr 401: unauthorized\)/);
  const n = fakePropr({ attempt: null });
  assert.match(describePropr(await proprLook(new ProprClient({ key: KEY, fetcher: n.fetcher, now: n.now }))), /no active challenge/);
});

await t('the app offers /propr as a read-only command (no Face ID needed)', async () => {
  const src = readFileSync(new URL('../src/commands.js', import.meta.url), 'utf8');
  assert.match(src, /cro: \{\}, propr: \{\}/);
  assert.match(readFileSync(new URL('../src/app/page.js', import.meta.url), 'utf8'), /data-cmd="propr"/);
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\npropr-client: all passed');
