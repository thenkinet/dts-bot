// /egress (PR #46): read-only check of the seen-from country by two paths, Binance perp, other perps.
import assert from 'node:assert/strict';
import { egressProbe, describeEgress, GEO_URLS, BINANCE_PERP_REST, BINANCE_PERP_WS, HYPERLIQUID_WS } from '../src/egress-probe.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A fake internet: `loc` is the country this path is seen from; Binance refuses NL.
function fakeNet(loc, { wsOk = true } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init?.method || 'GET', upgrade: init?.headers?.Upgrade });
    if (url === GEO_URLS.trace) return new Response(`fl=1\ncolo=NRT\nloc=${loc}\n`);
    if (url === GEO_URLS.ipinfo) return Response.json({ country: loc, city: 'X', org: 'AS13335 Cloudflare' });
    if (url === BINANCE_PERP_REST) return loc === 'NL' ? new Response('{"code":0,"msg":"restricted location"}', { status: 403 }) : Response.json({ bidPrice: '90000.1', askPrice: '90000.2' });
    if (url === BINANCE_PERP_WS) return new Response('blocked', { status: loc === 'NL' ? 403 : 426 });
    if (url === HYPERLIQUID_WS) {
      if (!wsOk) return new Response('no', { status: 403 });
      const listeners = {};
      const ws = { accept() {}, addEventListener: (k, f) => { listeners[k] = f; }, close() {},
        send: () => setTimeout(() => listeners.message?.({ data: JSON.stringify({ channel: 'bbo', data: { time: Date.now() - 12 } }) }), 5) };
      const r = new Response(null, { status: 200 }); Object.defineProperty(r, 'webSocket', { value: ws }); return r;
    }
    if (url.includes('hyperliquid')) return Response.json({ BTC: '90001.5' });
    if (url.includes('bybit')) return Response.json({ result: { list: [{ lastPrice: '90002' }] } });
    if (url.includes('okx')) return new Response('forbidden', { status: 403 });
    return new Response('?', { status: 404 });
  };
  return { fn, calls };
}

await t('Without the EGRESS binding: normal path only, the Gateway path says it is off', async () => {
  const net = fakeNet('NL');
  const r = await egressProbe({}, { fetchFn: net.fn, listenMs: 30 });
  assert.equal(r.normal.loc, 'NL');
  assert.equal(r.normal.binancePerpRest.status, 403);
  assert.match(r.gateway.off, /no EGRESS binding/);
  assert.equal(r.otherPerps['Hyperliquid BTC'].price, 90001.5);
  assert.equal(r.otherPerps['Bybit BTCUSDT perp'].price, 90002);
  assert.equal(r.otherPerps['OKX BTC-USDT-SWAP'].status, 403);
  assert.ok(r.hyperliquidWs.ok && r.hyperliquidWs.messages === 1 && r.hyperliquidWs.ageMs >= 0);
  assert.ok(net.calls.every((c) => c.method === 'GET' || c.url.includes('hyperliquid')), 'only reads (POST only to Hyperliquid info)');
});

await t('With the EGRESS binding: the Gateway path is tested on its own, REST and stream', async () => {
  const normal = fakeNet('NL'), gw = fakeNet('JP');
  const r = await egressProbe({ EGRESS: { fetch: gw.fn } }, { fetchFn: normal.fn, listenMs: 30 });
  assert.equal(r.gateway.loc, 'JP');
  assert.equal(r.gateway.ipinfo.country, 'JP');
  assert.deepEqual([r.gateway.binancePerpRest.bid, r.gateway.binancePerpRest.ask], [90000.1, 90000.2]);
  assert.equal(r.gateway.binancePerpWs.ok, false);
  assert.equal(r.gateway.binancePerpWs.status, 426);
  assert.ok(gw.calls.some((c) => c.url === BINANCE_PERP_WS && c.upgrade === 'websocket'));
  assert.ok(!normal.calls.some((c) => c.url === BINANCE_PERP_WS), 'the stream is tried on the Gateway path only');
  const text = describeEgress({ engine: r });
  assert.match(text, /Normal path: left from NRT, seen as NL/);
  assert.match(text, /Gateway path: left from NRT, seen as JP/);
  assert.match(text, /Binance perp REST: OK/);
  assert.match(text, /Hyperliquid live bbo: OK/);
});

await t('A Gateway path that throws is reported, the rest still answers', async () => {
  const normal = fakeNet('NL');
  const r = await egressProbe({ EGRESS: { fetch: async () => { throw new Error('Gateway not set up'); } } }, { fetchFn: normal.fn, listenMs: 30 });
  assert.match(r.gateway.traceError, /Gateway not set up/);
  assert.match(r.gateway.binancePerpRest.error, /Gateway not set up/);
  assert.equal(r.normal.loc, 'NL');
  assert.match(describeEgress(r), /Binance perp REST: FAILED Gateway not set up/);
});

await t('PR #48: IP echo services and Binance hosts show the address, country and refusing layer', async () => {
  const fn = async (url) => {
    if (url.includes('ipify')) return Response.json({ ip: '104.28.1.2' });
    if (url.includes('ifconfig.co')) return Response.json({ ip: '104.28.1.2', country_iso: 'JP', asn_org: 'CLOUDFLARENET' });
    if (url.includes('ipinfo.io')) return new Response('rate limited', { status: 429 });
    if (url.includes('fapi.binance.com')) return new Response('<html><h1>403 Forbidden</h1></html>', { status: 403, headers: { server: 'CloudFront', 'x-cache': 'Error from cloudfront', 'x-amz-cf-pop': 'NRT57-P1' } });
    if (url.includes('fapi1.')) throw new Error('DNS lookup failed');
    if (url.includes('api.binance.com')) return Response.json({ serverTime: 1 }, { headers: { server: 'nginx' } });
    return new Response('?', { status: 404 });
  };
  const r = await egressProbe({}, { fetchFn: fn, listenMs: 10 });
  assert.deepEqual(r.ipEcho['ifconfig.co'], { status: 200, ip: '104.28.1.2', country: 'JP', asn: 'CLOUDFLARENET' });
  assert.equal(r.ipEcho['ipinfo.io'].status, 429);
  assert.equal(r.binanceHosts['fapi (perp REST)'].status, 403);
  assert.equal(r.binanceHosts['fapi (perp REST)'].headers['x-amz-cf-pop'], 'NRT57-P1');
  assert.match(r.binanceHosts.fapi1.error, /DNS/);
  const text = describeEgress(r);
  assert.match(text, /ifconfig.co: 104.28.1.2 JP CLOUDFLARENET/);
  assert.match(text, /fapi \(perp REST\): 403 \[CloudFront, Error from cloudfront, NRT57-P1\] 403 Forbidden/);
  assert.match(text, /api \(spot REST\): 200 \[nginx\]/);
  assert.ok(text.length < 3800, `fits one Telegram message (${text.length})`);
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); } else console.log('\nall egress tests passed');
