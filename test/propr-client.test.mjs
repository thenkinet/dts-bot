// propr-client.test.mjs: PR #168, the READ-ONLY Propr connection (propr-client.js) and /propr. A fake Propr answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ProprClient, proprLook, describePropr, PROPR_API } from '../src/propr-client.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const KEY = 'pk_live_test_only';

function fakePropr({ attempt = { status: 'active', accountId: 'urn:prp-account:abc12345', initialBalance: '5000', balance: '5012.5', totalPnl: '12.5' },
  positions = [{ asset: 'BTC', positionSide: 'long', quantity: '0.025', entryPrice: '90000', markPrice: '90500', unrealizedPnl: '12.5', cumulativeTradingFees: '1.69' }, { asset: 'BTC', positionSide: 'short', quantity: '0' }],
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
  assert.match(txt, /Balance: 5,012\.50 USD \(start 5,000\.00\)/);
  assert.match(txt, /BTC long 0\.025/);
  assert.doesNotMatch(txt, /short 0\b/);
  assert.match(txt, /Open orders: none/);
  assert.ok(f.calls.every((x) => !x.url.includes(KEY)), 'key never in a URL');
  assert.ok(!txt.includes(KEY), 'key never shown');
  assert.equal(f.calls.find((x) => x.url.endsWith('/health')).init.headers['X-API-Key'], undefined, 'health without the key');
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
