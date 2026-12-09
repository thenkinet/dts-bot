// Client tests with a mocked network (no Paradex needed). Run: npm run test:client
// D5: an order POST that times out or gets a 5xx may still have reached Paradex.
// The client must look it up by client id before sending it again.
import { readFileSync } from 'node:fs';
import { Paradex } from '../src/paradex-client.js';

const V = JSON.parse(readFileSync(new URL('./vectors.json', import.meta.url)));
let fail = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) fail++; };

// A scripted fetch: each POST /orders answer is taken from `orderAnswers`; the exchange
// "has" the order whenever an answer is marked created.
function mockNet(orderAnswers) {
  const log = [];
  const book = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.replace('/v1', ''), method = init.method || 'GET';
    log.push(`${method} ${path}`);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/system/config') return json(200, { starknet_chain_id: V.chain_id_str });
    if (path.startsWith('/auth/')) return json(200, { jwt_token: 'jwt' });
    if (method === 'POST' && path === '/orders') {
      const body = JSON.parse(init.body);
      const a = orderAnswers.shift() || { status: 201 };
      if (a.created) book.set(body.client_id, { id: `o${book.size + 1}`, client_id: body.client_id, status: 'NEW' });
      if (a.status === 'timeout') { await new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))); }
      if (a.status >= 400) return json(a.status, { error: a.error || 'SERVER_ERROR' });
      book.set(body.client_id, { id: `o${book.size + 1}`, client_id: body.client_id, status: 'NEW' });
      return json(201, book.get(body.client_id));
    }
    if (method === 'GET' && path.startsWith('/orders/by_client_id/')) {
      const o = book.get(decodeURIComponent(path.split('/').pop()));
      return o ? json(200, o) : json(404, { error: 'ORDER_ID_NOT_FOUND' });
    }
    return json(404, {});
  };
  return { log, book };
}

const px = () => new Paradex({ env: 'testnet', account: V.account_address, privateKey: V.private_key });
const order = (clientId) => ({ market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', size: '0.001', price: '100000', instruction: 'IOC', clientId });
const posts = (log) => log.filter((l) => l === 'POST /orders').length;

{ // 500 but the order WAS created: found by client id, not re-sent
  const { log, book } = mockNet([{ status: 500, created: true }]);
  const r = await px().placeOrder(order('a1'));
  check('D5 5xx after creation: one POST, order recovered by client id', posts(log) === 1 && r.recovered && book.size === 1, log.join(' | '));
}
{ // 500 and NOT created: looked up (404), then sent again once
  const { log, book } = mockNet([{ status: 500 }, { status: 201 }]);
  const r = await px().placeOrder(order('a2'));
  check('D5 5xx, not created: lookup 404, then one re-send', posts(log) === 2 && !r.recovered && book.size === 1 && log.some((l) => l.startsWith('GET /orders/by_client_id/')));
}
{ // a refusal (400) is final: no lookup, no re-send
  const { log } = mockNet([{ status: 400, error: 'INVALID_ORDER_SIZE' }]);
  let threw = false;
  try { await px().placeOrder(order('a3')); } catch (e) { threw = e.status === 400; }
  check('D5 400 refusal: thrown, never re-sent', threw && posts(log) === 1 && !log.some((l) => l.includes('by_client_id')));
}
{ // no client id: one attempt only, whatever happens
  const { log } = mockNet([{ status: 503 }]);
  let threw = false;
  try { await px().placeOrder(order(undefined)); } catch { threw = true; }
  check('D5 no client id: a single POST, never retried', threw && posts(log) === 1);
}

{ // Retail token: best prices come from the interactive view (includes RPI liquidity)
  const seen = [];
  globalThis.fetch = async (url) => { seen.push(new URL(url).pathname); return new Response(JSON.stringify({ bid: '60130.2', ask: '60139.3' }), { status: 200 }); };
  const retail = new Paradex({ env: 'prod', account: V.account_address, privateKey: V.private_key, interactive: true });
  const b = await retail.bestPrices('BTC-USD-PERP');
  const plain = new Paradex({ env: 'prod', account: V.account_address, privateKey: V.private_key });
  await plain.bestPrices('BTC-USD-PERP');
  check('Retail token reads /bbo/{market}/interactive; a plain token reads /bbo/{market}',
    seen[0] === '/v1/bbo/BTC-USD-PERP/interactive' && seen[1] === '/v1/bbo/BTC-USD-PERP' && b.bid === '60130.2', seen.join(' | '));
}

{ // The account address and the account-info call must not collide (bug seen live on 24 Nov 2026)
  const seen = [];
  globalThis.fetch = async (url) => {
    const p = new URL(url).pathname; seen.push(p);
    const body = p.endsWith('/system/config') ? { starknet_chain_id: V.chain_id_str } : p.includes('/auth/') ? { jwt_token: 'jwt' } : { account_value: '150.25' };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const c = new Paradex({ env: 'prod', account: V.account_address, privateKey: V.private_key, interactive: true });
  const info = await c.accountInfo();
  check('accountInfo() reads GET /account, and the address stays a string',
    typeof c.accountInfo === 'function' && typeof c.account === 'string' && info.account_value === '150.25' && seen.at(-1) === '/v1/account');
}

{ // PR #192: batch (one request, an array of signed orders) and modify (PUT, signed like a new order); never retried;
  // onReply sees each reply's headers
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url), path = u.pathname.replace('/v1', ''), method = init.method || 'GET';
    seen.push({ method, path, body: init.body ? JSON.parse(init.body) : null });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '498' } });
    if (path === '/system/config') return json(200, { starknet_chain_id: V.chain_id_str });
    if (path.startsWith('/auth/')) return json(200, { jwt_token: 'jwt' });
    if (method === 'POST' && path === '/orders/batch') return json(201, { orders: [{ id: 'b1' }, { id: 'b2' }], errors: [] });
    if (method === 'PUT') return json(500, { error: 'X' });
    return json(404, {});
  };
  const c = px();
  const rem = [];
  c.onReply = (res) => rem.push(res.headers.get('x-ratelimit-remaining'));
  const b = await c.placeBatch([order('b1'), order('b2')]);
  const bb = seen.find((x) => x.path === '/orders/batch').body;
  check('PR #192 batch: one POST /orders/batch with two signed orders', b.orders.length === 2 && Array.isArray(bb) && bb.length === 2 && bb.every((o) => o.signature && o.client_id && o.price === '100000'));
  let threw = false;
  try { await c.modifyOrder('o9', { market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', size: '0.001', price: '99000' }); } catch (e) { threw = e.status === 500; }
  const puts = seen.filter((x) => x.method === 'PUT');
  check('PR #192 modify: PUT /orders/{id} with id, price and a signature; never retried', threw && puts.length === 1 && puts[0].path === '/orders/o9' && puts[0].body.id === 'o9' && puts[0].body.price === '99000' && puts[0].body.signature && !('instruction' in puts[0].body));
  check('PR #192 onReply sees each private reply', rem.length >= 2 && rem[0] === '498');
}

{ // PR #196: a modify is signed as "ModifyOrder" (order fields + id). Reference from the official SDK
  // (paradex-py 0.11.1, build_modify_order_message, 9 Dec 2026) for these exact values.
  const { modifyOrderHash } = await import('../src/paradex-sign.js');
  const h = modifyOrderHash(V.chain_id_str, V.account_address, { timestamp: 1796818145000, market: 'BTC-USD-PERP', side: 'BUY', orderType: 'LIMIT', size: '0.00025', price: '43724.6', id: '1796818144360201709229710000' });
  check('PR #196 modify hash = the official SDK\'s ModifyOrder hash', '0x' + h.toString(16) === '0x71bc9d41441e5566b7fab7fe3ac76f86295fa026352daed33a396bfb9db3350');
}

console.log(fail ? `\n${fail} client check(s) failed` : '\nAll client checks passed');
process.exit(fail ? 1 : 0);
