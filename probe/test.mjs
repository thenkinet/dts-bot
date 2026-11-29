// dts-probe tests: the three routes are reported side by side; nothing but GETs and one WS listen.
import assert from 'node:assert/strict';
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { if (s === '@cloudflare/containers') return { url: 'data:text/javascript,export class Container {}', shortCircuit: true }; return n(s, c); }`));
const { runProbe, describe } = await import('./src/index.js');

const net = (blocked) => async (url, init) => {
  if (init?.method && init.method !== 'GET') throw new Error('only reads');
  if (url.includes('cdn-cgi/trace')) return new Response('colo=NRT\nloc=NL\n');
  if (url.includes('ipify')) return Response.json({ ip: blocked ? '2a06:98c0:3600::103' : '203.0.113.7' });
  if (url.includes('ifconfig.co')) return Response.json({ ip: '203.0.113.7', country_iso: 'JP', asn_org: 'CLOUDFLARENET' });
  if (url.includes('country.is')) return Response.json({ ip: '203.0.113.7', country: 'JP' });
  if (url.includes('binance')) {
    if (init?.headers?.Upgrade) return new Response('403 Forbidden', { status: 403 });
    return blocked ? new Response('<h1>403 Forbidden</h1>', { status: 403, headers: { server: 'cloudflare' } }) : Response.json({ bidPrice: '60000.1', askPrice: '60000.2' });
  }
  return new Response('?', { status: 404 });
};
const containerResult = { ip: { ipify: { status: 200, json: { ip: '203.0.113.9' } } }, binance: { 'fapi (perp REST)': { status: 200, ms: 9, json: { bidPrice: '1', askPrice: '2' } } }, perpWs: { ok: true, messages: 120, ageMs: 4, ageFixedMs: 3 }, where: 'colo=NRT loc=JP', clock: { offsetMs: -1, errMs: 2, rttMs: 4 } };
const env = {
  BOX: { getByName: (n) => { assert.equal(n, 'probe-apac'); return { fetch: async () => Response.json(containerResult) }; } },
  EGRESS: { fetch: net(false) },
};
const r = await runProbe(env, net(true));
assert.equal(r.worker.binance['fapi (perp REST)'].status, 403);
assert.equal(r.gateway.binance['fapi (perp REST)'].json.bidPrice, '60000.1');
assert.equal(r.container.perpWs.messages, 120);
const text = describe(r);
assert.match(text, /== worker ==[\s\S]*fapi \(perp REST\): 403 \d+ ms \[cloudflare\]/);
assert.match(text, /== container ==\n  runs near: colo=NRT loc=JP\n  clock vs Binance: -1 ms \(± 2 ms\), round trip 4 ms/);
assert.match(text, /fapi \(perp REST\): 200 9 ms bid 1 ask 2/);
assert.match(text, /perp stream: OK, 120 msgs in 3 s, data 4 ms old on arrival \(3 ms after the clock fix\)/);
assert.match(text, /== gateway ==[\s\S]*bid 60000.1 ask 60000.2/);
const off = describe(await runProbe({}, net(true)));
assert.match(off, /== container ==\n  off \(no BOX binding\)/);
assert.match(off, /== gateway ==\n  off \(no EGRESS binding\)/);
console.log(text, '\n\nall probe tests passed');
