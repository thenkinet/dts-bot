// egress-probe.js: which country the outside world sees us from, by two paths, and which perp
// prices answer us. A read-only check, run by /egress. Public market data only: no key, no
// account, nothing sent but the requests themselves. It never trades.
//
// Why: Cloudflare's own outgoing connections geolocate to the Netherlands (NL), even from Tokyo, and
// Binance refuses its futures (perp) to NL. Two ideas are tested here:
//  1. "gateway": a Workers VPC binding (EGRESS, network_id "cf1:network", beta since June 2026)
//     sends requests out through Cloudflare Gateway's shared addresses instead. Where those addresses
//     geolocate is not documented, so we ask. Only HTTP is documented; a WebSocket is tried anyway.
//  2. other perps that should track Binance's: Hyperliquid (matching engine in AWS Tokyo), Bybit, OKX.

// Who sees us where. Cloudflare's trace says which data centre we left from (colo) and the country
// of our address (loc); ipinfo.io is an independent opinion on the same address.
export const GEO_URLS = {
  trace: 'https://www.cloudflare.com/cdn-cgi/trace',
  ipinfo: 'https://ipinfo.io/json',
};
// The real test: does Binance's perp answer? REST best bid/ask, and the live stream.
export const BINANCE_PERP_REST = 'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT';
export const BINANCE_PERP_WS = 'https://fstream.binance.com/public/ws/btcusdt@bookTicker';
// Other BTC perps, public tickers.
export const OTHER_PERPS = {
  'Hyperliquid BTC': { url: 'https://api.hyperliquid.xyz/info', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"type":"allMids"}' }, price: (j) => Number(j?.BTC) },
  'Bybit BTCUSDT perp': { url: 'https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT', price: (j) => Number(j?.result?.list?.[0]?.lastPrice) },
  'OKX BTC-USDT-SWAP': { url: 'https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT-SWAP', price: (j) => Number(j?.data?.[0]?.last) },
};
// PR #48: who do we really look like, and which layer refuses us? Several independent "what is my
// IP" services (the Cloudflare trace's loc may not be our address's country at all), then the same
// tiny public request to many Binance hosts, keeping the headers that name the refusing layer
// (server, x-cache, x-amz-cf-pop: Amazon CloudFront in front of Binance).
export const IP_ECHO = {
  ipify: { url: 'https://api.ipify.org?format=json', read: (j) => ({ ip: j.ip }) },
  'ifconfig.co': { url: 'https://ifconfig.co/json', read: (j) => ({ ip: j.ip, country: j.country_iso, asn: j.asn_org || j.asn }) },
  'ipinfo.io': { url: 'https://ipinfo.io/json', read: (j) => ({ ip: j.ip, country: j.country, asn: j.org, ...(j.bogon ? { bogon: true } : {}) }) },
  'ipapi.co': { url: 'https://ipapi.co/json/', read: (j) => ({ ip: j.ip, country: j.country_code, asn: j.org }) },
  'country.is': { url: 'https://api.country.is/', read: (j) => ({ ip: j.ip, country: j.country }) },
};
// One public, keyless request per host. Hosts that may not exist are kept: "no such host" is an answer.
export const BINANCE_HOSTS = {
  'fapi (perp REST)': 'https://fapi.binance.com/fapi/v1/time',
  'fapi1': 'https://fapi1.binance.com/fapi/v1/time',
  'fapi2': 'https://fapi2.binance.com/fapi/v1/time',
  'dapi (coin-M)': 'https://dapi.binance.com/dapi/v1/time',
  'demo-fapi (testnet)': 'https://demo-fapi.binance.com/fapi/v1/time',
  'fstream (perp WS host, plain GET)': 'https://fstream.binance.com/',
  'ws-fapi (perp WS API host, plain GET)': 'https://ws-fapi.binance.com/',
  'api (spot REST)': 'https://api.binance.com/api/v3/time',
  'api1': 'https://api1.binance.com/api/v3/time',
  'api-gcp': 'https://api-gcp.binance.com/api/v3/time',
  'data-api.binance.vision': 'https://data-api.binance.vision/api/v3/time',
  'www.binance.com': 'https://www.binance.com/fapi/v1/time',
};
const KEEP_HEADERS = ['server', 'x-cache', 'x-amz-cf-pop', 'via', 'content-type'];

// Hyperliquid's live best bid/ask, listened to for a few seconds.
export const HYPERLIQUID_WS = 'https://api.hyperliquid.xyz/ws';
export const LISTEN_MS = 5000;

const short = (s, n = 100) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// One GET (or POST), timed: status, ms, and the body as JSON or text.
async function timed(fetchFn, url, init, now) {
  const t0 = now();
  try {
    const r = await fetchFn(url, init);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, ms: now() - t0, json, text };
  } catch (e) { return { error: short(e.message || e, 120), ms: now() - t0 }; }
}

// Where one path leaves from, and whether Binance's perp answers it.
async function pathReport(fetchFn, now, ws) {
  const [trace, ipinfo, rest] = await Promise.all([
    timed(fetchFn, GEO_URLS.trace, undefined, now),
    timed(fetchFn, GEO_URLS.ipinfo, { headers: { accept: 'application/json' } }, now),
    timed(fetchFn, BINANCE_PERP_REST, undefined, now),
  ]);
  const kv = Object.fromEntries((trace.text || '').split('\n').map((l) => l.split('=')).filter((p) => p.length === 2));
  const out = {
    colo: kv.colo || null, loc: kv.loc || null,
    ipinfo: ipinfo.json ? { country: ipinfo.json.country || null, city: ipinfo.json.city || null, org: short(ipinfo.json.org, 60) || null } : { error: ipinfo.error || `HTTP ${ipinfo.status}` },
    binancePerpRest: rest.error ? { error: rest.error } : {
      status: rest.status, ms: rest.ms,
      ...(rest.status === 200 && rest.json ? { bid: Number(rest.json.bidPrice), ask: Number(rest.json.askPrice) } : { reply: short(rest.text) }),
    },
  };
  if (trace.error) out.traceError = trace.error;
  if (ws) out.binancePerpWs = await wsTry(fetchFn, BINANCE_PERP_WS, now);
  return out;
}

// A WebSocket handshake, then a short listen: did it connect, and did data arrive?
export async function wsTry(fetchFn, url, now = Date.now, { ms = 2000, onOpen, parse } = {}) {
  const t0 = now();
  let resp;
  try { resp = await fetchFn(url, { headers: { Upgrade: 'websocket' } }); }
  catch (e) { return { ok: false, error: short(e.message || e, 120) }; }
  const ws = resp.webSocket;
  if (!ws) {
    let body = ''; try { body = short(await resp.text()); } catch { /* status is enough */ }
    return { ok: false, status: resp.status, ...(body ? { reply: body } : {}) };
  }
  const connectMs = now() - t0;
  let count = 0; const ages = [];
  ws.accept();
  ws.addEventListener('message', (ev) => {
    count++;
    if (!parse) return;
    try { const at = parse(JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data))); if (at > 0) ages.push(now() - at); } catch { /* counted, not timed */ }
  });
  try { onOpen?.(ws); } catch { /* reported as no data */ }
  await new Promise((r) => setTimeout(r, ms));
  try { ws.close(1000, 'probe done'); } catch { /* already closed */ }
  return { ok: count > 0, status: 101, connectMs, messages: count, ...(parse ? { ageMs: median(ages) } : {}) };
}

// The other perps, from the normal path: does each answer, how fast, at what price.
async function otherPerps(fetchFn, now) {
  const names = Object.keys(OTHER_PERPS);
  const rows = await Promise.all(names.map(async (n) => {
    const p = OTHER_PERPS[n];
    const r = await timed(fetchFn, p.url, p.init, now);
    if (r.error) return [n, { error: r.error }];
    const price = r.json ? p.price(r.json) : NaN;
    return [n, { status: r.status, ms: r.ms, ...(Number.isFinite(price) && price > 0 ? { price } : { reply: short(r.text) }) }];
  }));
  return Object.fromEntries(rows);
}

// Hyperliquid's live best bid/ask (bbo channel, BTC): messages and how old they are on arrival.
function hyperliquidWs(fetchFn, now, ms) {
  return wsTry(fetchFn, HYPERLIQUID_WS, now, {
    ms,
    onOpen: (ws) => ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'bbo', coin: 'BTC' } })),
    parse: (m) => (m?.channel === 'bbo' ? Number(m.data?.time) : NaN),
  });
}

// Each "what is my IP" service: the address and country it sees.
async function ipEcho(fetchFn, now) {
  const rows = await Promise.all(Object.entries(IP_ECHO).map(async ([n, e]) => {
    const r = await timed(fetchFn, e.url, { headers: { accept: 'application/json' } }, now);
    if (r.error) return [n, { error: r.error }];
    if (!r.json) return [n, { status: r.status, reply: short(r.text, 60) }];
    try { return [n, { status: r.status, ...e.read(r.json) }]; } catch { return [n, { status: r.status, reply: short(r.text, 60) }]; }
  }));
  return Object.fromEntries(rows);
}

// Each Binance host: status, the headers that name the layer, the first words of the body.
async function binanceHosts(fetchFn, now) {
  const rows = await Promise.all(Object.entries(BINANCE_HOSTS).map(async ([n, url]) => {
    const t0 = now();
    try {
      const r = await fetchFn(url);
      const text = await r.text();
      const headers = Object.fromEntries(KEEP_HEADERS.map((h) => [h, r.headers.get(h)]).filter(([, v]) => v));
      return [n, { status: r.status, ms: now() - t0, headers, body: short(text.replace(/<[^>]+>/g, ' '), 90) }];
    } catch (e) { return [n, { error: short(e.message || e, 90) }]; }
  }));
  return Object.fromEntries(rows);
}

// The whole check. env.EGRESS is the Gateway binding; without it, that path says how to add it.
export async function egressProbe(env, { fetchFn = (u, i) => fetch(u, i), now = Date.now, listenMs = LISTEN_MS } = {}) {
  const egress = env?.EGRESS;
  const gatewayFetch = egress ? (u, i) => egress.fetch(u, i) : null;
  const [normal, gateway, perps, hlWs, ips, hosts] = await Promise.all([
    pathReport(fetchFn, now, false),
    gatewayFetch ? pathReport(gatewayFetch, now, true).catch((e) => ({ error: short(e.message || e, 120) })) : Promise.resolve({ off: 'no EGRESS binding (Workers VPC, network_id "cf1:network")' }),
    otherPerps(fetchFn, now),
    hyperliquidWs(fetchFn, now, listenMs),
    ipEcho(fetchFn, now),
    binanceHosts(fetchFn, now),
  ]);
  return { normal, gateway, otherPerps: perps, hyperliquidWs: hlWs, ipEcho: ips, binanceHosts: hosts };
}

// Plain-text summary for Telegram and the browser.
export function describeEgress(r) {
  const L = [];
  const path = (label, p) => {
    if (!p) return;
    if (p.off) { L.push(`${label}: off (${p.off})`); return; }
    if (p.error) { L.push(`${label}: FAILED ${p.error}`); return; }
    const ii = p.ipinfo?.country ? `${p.ipinfo.country}${p.ipinfo.city ? ` ${p.ipinfo.city}` : ''}` : (p.ipinfo?.error || '?');
    L.push(`${label}: left from ${p.colo || '?'}, seen as ${p.loc || '?'} (Cloudflare), ${ii} (ipinfo)`);
    const b = p.binancePerpRest || {};
    L.push(`  Binance perp REST: ${b.error ? `FAILED ${b.error}` : b.status === 200 ? `OK ${b.ms} ms, bid ${b.bid} ask ${b.ask}` : `HTTP ${b.status}${b.reply ? ` ${b.reply}` : ''}`}`);
    if (p.binancePerpWs) {
      const w = p.binancePerpWs;
      L.push(`  Binance perp stream: ${w.ok ? `OK, ${w.messages} msgs in 2 s (connect ${w.connectMs} ms)` : w.error ? `FAILED ${w.error}` : `HTTP ${w.status}${w.reply ? ` ${w.reply}` : ''}${w.status === 101 ? ' connected, no data' : ''}`}`);
    }
  };
  path('Normal path', r.engine?.normal ?? r.normal);
  path('Gateway path', r.engine?.gateway ?? r.gateway);
  const perps = r.engine?.otherPerps ?? r.otherPerps ?? {};
  L.push('Other perps (normal path):');
  for (const [n, p] of Object.entries(perps)) L.push(`  ${n}: ${p.error ? `FAILED ${p.error}` : p.price ? `OK ${p.ms} ms, ${p.price}` : `HTTP ${p.status}${p.reply ? ` ${p.reply}` : ''}`}`);
  const h = r.engine?.hyperliquidWs ?? r.hyperliquidWs;
  if (h) L.push(`  Hyperliquid live bbo: ${h.ok ? `OK, ${h.messages} msgs, data ${h.ageMs ?? '?'} ms old on arrival` : h.error ? `FAILED ${h.error}` : `HTTP ${h.status}${h.reply ? ` ${h.reply}` : ''}`}`);
  const ips = r.engine?.ipEcho ?? r.ipEcho;
  if (ips) {
    L.push('Our address, seen by:');
    for (const [n, p] of Object.entries(ips)) L.push(`  ${n}: ${p.error ? `FAILED ${p.error}` : p.ip ? `${p.ip} ${p.country || '?'}${p.asn ? ` ${short(p.asn, 30)}` : ''}${p.bogon ? ' (bogon)' : ''}` : `HTTP ${p.status} ${p.reply || ''}`}`);
  }
  const hosts = r.engine?.binanceHosts ?? r.binanceHosts;
  if (hosts) {
    L.push('Binance hosts (status, layer, body):');
    for (const [n, p] of Object.entries(hosts)) {
      if (p.error) { L.push(`  ${n}: FAILED ${p.error}`); continue; }
      const h = p.headers || {};
      const layer = [h.server, h['x-cache'], h['x-amz-cf-pop']].filter(Boolean).join(', ');
      L.push(`  ${n}: ${p.status}${layer ? ` [${layer}]` : ''}${p.status >= 400 && p.body ? ` ${short(p.body, 60)}` : ''}`);
    }
  }
  if (r.engineError) L.push(`Engine: FAILED ${r.engineError}`);
  return L.join('\n');
}
