// dts-probe container: asks the outside world from INSIDE a Cloudflare Container, not through a
// Worker's fetch(). Read-only: public market data and "what is my IP" services only. No key, no
// account, never trades. Answers GET /probe on port 8080 with JSON.
import http from 'node:http';

const IP_ECHO = {
  ipify: 'https://api.ipify.org?format=json',
  'ifconfig.co': 'https://ifconfig.co/json',
  'country.is': 'https://api.country.is/',
  'ipinfo.io': 'https://ipinfo.io/json',
};
const BINANCE = {
  'fapi (perp REST)': 'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT',
  'dapi (coin-M)': 'https://dapi.binance.com/dapi/v1/time',
  'api (spot REST)': 'https://api.binance.com/api/v3/time',
  'data-api.binance.vision': 'https://data-api.binance.vision/api/v3/time',
};
const PERP_WS = 'wss://fstream.binance.com/public/ws/btcusdt@bookTicker';
const KEEP = ['server', 'x-cache', 'x-amz-cf-pop', 'cf-ray', 'content-type'];
const short = (s, n = 90) => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

async function get(url) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'dts-probe' }, signal: AbortSignal.timeout(5000) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    const headers = Object.fromEntries(KEEP.map((h) => [h, r.headers.get(h)]).filter(([, v]) => v));
    return { status: r.status, ms: Date.now() - t0, headers, ...(json ? { json } : { body: short(text) }) };
  } catch (e) { return { error: short(e.cause?.code || e.message || e) }; }
}

// The perp stream for 3 s: messages, and how old they are on arrival (our clock - Binance's E).
function listen(url, ms = 3000) {
  return new Promise((resolve) => {
    const t0 = Date.now(); const ages = []; let n = 0, opened = null, err = null;
    let ws;
    try { ws = new WebSocket(url); } catch (e) { resolve({ ok: false, error: short(e.message) }); return; }
    ws.onopen = () => { opened = Date.now() - t0; };
    ws.onmessage = (ev) => { n++; try { const m = JSON.parse(ev.data); if (m.E) ages.push(Date.now() - m.E); } catch { /* counted */ } };
    ws.onerror = (ev) => { err = short(ev.message || 'error'); };
    setTimeout(() => {
      try { ws.close(); } catch { /* closed */ }
      ages.sort((a, b) => a - b);
      resolve({ ok: n > 0, connectMs: opened, messages: n, ageMs: ages.length ? ages[Math.floor(ages.length / 2)] : null, ...(err && !n ? { error: err } : {}) });
    }, ms);
  });
}

async function probe() {
  const pick = async (obj) => Object.fromEntries(await Promise.all(Object.entries(obj).map(async ([k, u]) => [k, await get(u)])));
  const [ip, binance, perpWs] = await Promise.all([pick(IP_ECHO), pick(BINANCE), listen(PERP_WS)]);
  return { ip, binance, perpWs };
}

http.createServer(async (req, res) => {
  if (req.url.startsWith('/probe')) {
    const out = await probe().catch((e) => ({ error: String(e) }));
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  } else { res.writeHead(200); res.end('ok'); }
}).listen(8080);
