// dts-probe container: asks the outside world from INSIDE a Cloudflare Container, not through a
// Worker's fetch(). Read-only: public market data and "what is my IP" services only. No key, no
// account, never trades. Answers GET /probe on port 8080 with JSON.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createRace, describeRace, RACE_MINUTES, RACE_MAX_MINUTES } from './race.mjs';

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

// Where the container runs (Cloudflare's trace from inside it: colo = nearest Cloudflare site).
// PR #58: kept once known (a container does not move while it runs).
let whereKnown = null;
async function where() {
  if (whereKnown) return whereKnown;
  try {
    const t = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })).text();
    const w = t.split('\n').filter((l) => /^(colo|loc)=/.test(l)).join(' ');
    if (/colo=/.test(w)) whereKnown = w;
    return w;
  } catch (e) { return `? (${short(e.message)})`; }
}

// Our clock vs Binance's: 5 pings to the perp time endpoint, the one with the shortest round trip
// wins. offset = Binance time - our time at the middle of the round trip (+ = Binance is ahead).
async function clock() {
  let best = null;
  for (let i = 0; i < 5; i++) {
    const t0 = Date.now();
    try {
      const j = await (await fetch(`${process.env.BINANCE_TIME_BASE || 'https://fapi.binance.com'}/fapi/v1/time`, { signal: AbortSignal.timeout(3000) })).json();
      const t1 = Date.now(), rtt = t1 - t0;
      if (j.serverTime && (!best || rtt < best.rttMs)) best = { rttMs: rtt, offsetMs: Math.round(j.serverTime - (t0 + t1) / 2), errMs: Math.ceil(rtt / 2) };
    } catch { /* next ping */ }
  }
  return best;
}

async function probe() {
  const pick = async (obj) => Object.fromEntries(await Promise.all(Object.entries(obj).map(async ([k, u]) => [k, await get(u)])));
  const [loc, clk] = await Promise.all([where(), clock()]);
  const [ip, binance, perpWs] = await Promise.all([pick(IP_ECHO), pick(BINANCE), listen(PERP_WS)]);
  // Age on arrival measured with our clock; the fixed age removes the clock gap found above.
  if (clk && perpWs.ageMs != null) perpWs.ageFixedMs = perpWs.ageMs + clk.offsetMs;
  return { where: loc, clock: clk, ip, binance, perpWs };
}

// The relay (PR #52): GET /perp?symbol=btcusdt with a WebSocket upgrade. For each client (the engine)
// it opens Binance's perp best bid/ask and trades and passes them on. Public data only; nothing the
// client sends is passed to Binance. When either side closes, both close, and the engine reconnects.
//
// PR #54: the path to the engine carries about 200 messages a second, and Binance sends about 400
// (best bid/ask changes very often), so passing every message on built a queue minutes long. Now only
// the newest best bid/ask is kept: it goes out at once if the last one left GAP_MS ago, otherwise when
// GAP_MS is up, and a newer one replaces it while it waits. Trades all go out. If the outgoing buffer
// still holds more than MAX_BUFFER bytes, nothing new is added to it (best bid/ask waits, trades are
// skipped and counted), so the engine never reads old data.
const FSTREAM = process.env.BINANCE_FSTREAM || 'wss://fstream.binance.com';   // overridden only by the local test
const PERP_HOSTS = { bookTicker: `${FSTREAM}/public/ws/`, aggTrade: `${FSTREAM}/market/ws/` };
const GAP_MS = Number(process.env.RELAY_GAP_MS || 10);
const VCPU = Number(process.env.RELAY_VCPU) > 0 ? Number(process.env.RELAY_VCPU) : 0.25;   // PR #161
const HEALTH_MS = Number(process.env.RELAY_HEALTH_MS || 30_000);
const MAX_BUFFER = 4096;
const relay = { clients: 0, messages: 0, sent: 0, merged: 0, packed: 0, skipped: 0, maxBuffered: 0, gapMs: GAP_MS, upLost: 0, upReopened: 0, unique: 0, dupes: 0, clientErrors: 0, since: Date.now() };
const UP_RETRY_MS = Number(process.env.RELAY_UP_RETRY_MS || 250);       // PR #203: first reopen of a lost Binance connection
const UP_GIVE_UP_MS = Number(process.env.RELAY_UP_GIVE_UP_MS || 20_000); // ...and how long to keep trying before closing the engine's feed
// PR #206: connections per Binance stream, raced (first copy wins). 1 = the old single connection (rollback).
// PR #213 (Thierry 14 Dec): default 2. A day on 3 (13 Dec) removed the ~1 s freezes but made 1 update in 100 arrive
// 57-114 ms late (16-23 ms before), likely the relay's extra work reading every update 3 times (unverified).
const UP_COPIES = Math.min(Math.max(Math.floor(Number(process.env.RELAY_COPIES) || 2), 1), 5);
const UP_ID = { bookTicker: /"u":(\d+)/, aggTrade: /"a":(\d+)/ };
// PR #55: how busy the container is, over the last 10 s. cpuPct = CPU time used / wall time, in % of
// one core (a "lite" container gets 1/16 of a core, about 6%); loopLagMs = the worst delay of a 100 ms
// timer (a busy or throttled CPU shows here); ratePerS = Binance messages read a second; ageMs = our
// clock - Binance's time on a recent best bid/ask, measured when we read it, before any relay delay.
relay.health = { cpuPct: null, loopLagMs: null, ratePerS: null, ageMs: null };
let cpu0 = process.cpuUsage(), t0 = Date.now(), msg0 = 0, lagMax = 0, tick = Date.now();
setInterval(() => { const n = Date.now(); lagMax = Math.max(lagMax, n - tick - 100); tick = n; }, 100).unref();
setInterval(() => {
  const c = process.cpuUsage(cpu0), n = Date.now();
  Object.assign(relay.health, { cpuPct: Math.round((c.user + c.system) / 10 / (n - t0)), loopLagMs: lagMax, ratePerS: Math.round((relay.messages - msg0) * 1000 / (n - t0)) });
  cpu0 = process.cpuUsage(); t0 = n; msg0 = relay.messages; lagMax = 0;
}, 10000).unref();
// PR #176: how far Binance is from the relay (the best of the 5 clock pings), every 5 minutes while an engine is
// connected, sent in the 30 s health note with the relay's city. 5 small REST calls per 5 minutes; nothing on the data path.
const RTT_EVERY_MS = Number(process.env.RELAY_RTT_MS || 300_000);
relay.binance = { rttMs: null, at: null };
const measureRtt = async () => { if (relay.clients > 0) { const c = await clock().catch(() => null); if (c) relay.binance = { rttMs: c.rttMs, at: Date.now() }; } };
setInterval(measureRtt, RTT_EVERY_MS).unref();
const ageOf = (text) => { const m = /"E":(\d+)/.exec(text); if (m) relay.health.ageMs = Date.now() - Number(m[1]); };
// PR #210 (signals room, design architecture/dts-signals-inside-our-system.pdf): a "tap" client (?tap=1) opens NO Binance
// connection of its own. It receives a copy of what the engine's connection already reads (after the race picked the
// first copy), bundled every `batch` ms (default 250, 50-1000): all trades, and only the newest best bid/ask of the
// bundle. Why: a second full client would open 6 more Binance connections on the box that serves the engine (PR #189:
// a second socket pushed this box to 70% CPU). The engine's path only gains one loop over an empty or tiny set.
// A tap never keeps the container alive (not counted in /clients) and never starts it (small-box.js).
// Signals don't need each message at once (they work in seconds), and Cloudflare bills each message received.
const taps = new Set();
const tapLastId = {};
relay.taps = 0; relay.tapSent = 0; relay.tapDropped = 0;
const TAP_MAX_BUFFER = 256 * 1024;
const TAP_MAX_TRADES = 2000;
const MAX_TAPS = 4;   // Gemini review (PR #210): a reconnect bug can never pile taps up on the engine's box
const feedTaps = (stream, id, text) => {
  if (!taps.size) return;
  if (id != null) { if (tapLastId[stream] != null && id <= tapLastId[stream]) return; tapLastId[stream] = id; }   // two engines (standby) = one copy
  for (const t of taps) { if (stream === 'bookTicker') t.best = text; else if (t.trades.length < TAP_MAX_TRADES) t.trades.push(text); else relay.tapDropped++; }
};
function openTap(client, batch, slot) {
  const t = { best: null, trades: [] };
  taps.add(t); relay.taps++;
  const flush = () => {
    if (client.readyState !== 1 || (t.best == null && !t.trades.length)) return;
    const parts = t.best == null ? t.trades : [t.best, ...t.trades];
    t.best = null; t.trades = [];
    if (client.bufferedAmount > TAP_MAX_BUFFER) { relay.tapDropped += parts.length; return; }   // a slow reader loses a bundle, never slows the engine
    client.send(`[${parts.join(',')}]`); relay.tapSent++;
  };
  const timer = setInterval(flush, batch);
  const healthTimer = setInterval(() => {
    if (client.readyState === 1) client.send(JSON.stringify({ e: 'relayHealth', slot, vcpu: VCPU, ...relay.health, clients: relay.clients, where: whereKnown, binanceRttMs: relay.binance.rttMs, upLost: relay.upLost, upReopened: relay.upReopened, copies: UP_COPIES, dupes: relay.dupes, tap: true, tapDropped: relay.tapDropped }));
  }, HEALTH_MS);
  client.on('close', () => { taps.delete(t); relay.taps--; clearInterval(timer); clearInterval(healthTimer); });
  client.on('error', () => { relay.clientErrors++; try { client.terminate(); } catch { /* gone */ } });
}
const wss = new WebSocketServer({ noServer: true });
let race = null;   // PR #203: the race test, if one ran since this container started
wss.on('connection', (client, req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const sym = (q.get('symbol') || 'btcusdt').toLowerCase().replace(/[^a-z0-9]/g, '');
  const gap = Math.min(Math.max(Number(q.get('gap')) || GAP_MS, 0), 1000);
  // PR #136 (cost): with pack=1 (an engine that reads lists), a trade takes the waiting best bid/ask along in
  // the same message, as a JSON list [best, trade]: one message instead of two (Cloudflare bills messages),
  // and the best bid/ask leaves earlier than it would have, never later. Nothing ever waits for a partner.
  const pack = q.get('pack') === '1';
  if (q.get('tap') === '1') {
    const slotT = (q.get('slot') || '').replace(/[^a-z0-9-]/g, '').slice(0, 20);
    if (client.readyState === 1) client.send(JSON.stringify({ e: 'relayHello', slot: slotT, where: whereKnown || '?', tap: true }));
    if (taps.size >= MAX_TAPS) { relay.tapRefused = (relay.tapRefused || 0) + 1; try { client.close(1013, 'too many taps'); } catch { /* gone */ } return; }
    openTap(client, Math.min(Math.max(Number(q.get('batch')) || 250, 50), 1000), slotT);
    return;
  }
  relay.clients++;
  // PR #58: first message to the engine says which slot and city it is talking to.
  const slot = (q.get('slot') || '').replace(/[^a-z0-9-]/g, '').slice(0, 20);
  const hello = (w) => { if (client.readyState === 1) client.send(JSON.stringify({ e: 'relayHello', slot, where: w })); };
  hello(whereKnown || '?');
  if (!whereKnown) where().then((w) => { if (whereKnown) hello(w); });
  if (relay.binance.rttMs == null) measureRtt();   // PR #176: the first measure at once, not 5 minutes later
  // PR #161: every 30 s a short health note to the engine (its black box watches the relay). VCPU = this
  // container's CPU share (set by the small relay; the big "basic" slots have 1/4), so busy = cpuPct / share.
  const healthTimer = setInterval(() => {
    if (client.readyState === 1) client.send(JSON.stringify({ e: 'relayHealth', slot, vcpu: VCPU, ...relay.health, clients: relay.clients, where: whereKnown, binanceRttMs: relay.binance.rttMs, upLost: relay.upLost, upReopened: relay.upReopened, copies: UP_COPIES, dupes: relay.dupes }));
  }, HEALTH_MS);
  let latest = null, lastSent = 0, timer = null;
  const room = () => {
    relay.maxBuffered = Math.max(relay.maxBuffered, client.bufferedAmount);
    return client.readyState === 1 && client.bufferedAmount <= MAX_BUFFER;
  };
  const flush = () => {
    timer = null;
    if (latest == null || client.readyState !== 1) return;
    if (!room()) { timer = setTimeout(flush, Math.max(gap, 1)); return; }
    client.send(latest); latest = null; lastSent = Date.now(); relay.sent++;
  };
  const onBest = (text) => {
    if (latest != null) relay.merged++;
    latest = text;
    if (timer) return;
    const wait = gap - (Date.now() - lastSent);
    if (wait <= 0) flush(); else timer = setTimeout(flush, wait);
  };
  const onTrade = (text) => {
    if (!room()) { relay.skipped++; return; }
    if (pack && latest != null) {
      if (timer) { clearTimeout(timer); timer = null; }
      client.send(`[${latest},${text}]`); latest = null; lastSent = Date.now(); relay.sent++; relay.packed++;
      return;
    }
    client.send(text); relay.sent++;
  };
  // PR #203 (reliability): when one Binance connection closes (Binance ends every connection after 24 h, or a
  // server drops it), the relay reopens THAT connection (after 0.25 s, then longer if it keeps failing) and the
  // engine's feed stays open.
  // PR #206 (Thierry 13 Dec, race test 13 Dec 09:14 UTC): each stream is read on UP_COPIES connections at once and
  // only the FIRST copy of each update goes on (Binance's own number: u on best bid/ask, a on trades; a number not
  // above the last one passed is a late copy and is dropped). A single connection sometimes freezes for up to ~1 s
  // while the others keep going; with 3 copies the worst delay in the test was 15 ms. The engine still gets one feed.
  // The engine's feed is closed only if NO copy of a stream has delivered anything for UP_GIVE_UP_MS.
  const ups = {};
  const lastId = {}, lastData = {};
  let gone = false;
  const open = (stream, host, copy, tries = 0, downSince = null) => {
    const up = new WebSocket(`${host}${sym}@${stream}`);
    ups[`${stream}#${copy}`] = up;
    let lostOnce = false;
    const idRe = UP_ID[stream];
    up.onmessage = (ev) => {
      // Back to normal only once data flows again (a server that accepts and closes at once does not count).
      if (downSince != null) { relay.upReopened++; downSince = null; tries = 0; }
      const text = String(ev.data);
      ++relay.messages;
      const m = idRe.exec(text);
      if (m) {
        const id = Number(m[1]);
        if (lastId[stream] != null && id <= lastId[stream]) { relay.dupes++; return; }
        lastId[stream] = id;
      }
      lastData[stream] = Date.now();
      if (++relay.unique % 50 === 0 && stream === 'bookTicker') ageOf(text);
      (stream === 'bookTicker' ? onBest : onTrade)(text);
      feedTaps(stream, m ? Number(m[1]) : null, text);   // PR #210: the engine first, then the signals room's copy
    };
    const lost = (why) => {
      if (lostOnce || gone) return;
      lostOnce = true; relay.upLost++;
      try { up.close(); } catch { /* closed */ }
      const since = downSince ?? Date.now();
      const now = Date.now();
      if (now - since >= UP_GIVE_UP_MS && now - (lastData[stream] ?? 0) >= UP_GIVE_UP_MS) { try { client.close(1011, `binance ${stream} ${why}`); } catch { /* gone */ } return; }
      setTimeout(() => { if (!gone) open(stream, host, copy, tries + 1, since); }, Math.min(UP_RETRY_MS * 2 ** tries, 4000));
    };
    up.onclose = () => lost('closed');
    up.onerror = () => lost('error');
  };
  for (const [stream, host] of Object.entries(PERP_HOSTS)) for (let c = 0; c < UP_COPIES; c++) open(stream, host, c);
  client.on('close', () => {
    gone = true;
    relay.clients--; if (timer) clearTimeout(timer); clearInterval(healthTimer);
    for (const up of Object.values(ups)) { try { up.close(); } catch { /* closed */ } }
  });
  // PR #209 (audit): with no 'error' listener, one bad client socket throws an uncaught exception in 'ws' and
  // kills the whole container (and the perp feed with it). Close that one client; 'close' above cleans up.
  client.on('error', () => { relay.clientErrors++; try { client.terminate(); } catch { /* gone */ } });
});

// PR #70: Binance REST through the container (Binance refuses Worker fetches with 403, see the top).
// GET /rest/<path>?<query>, e.g. /rest/fapi/v1/openInterest?symbol=BTCUSDT. Read-only: only the public
// market-data paths below, GET only, nothing from the caller's headers is passed on (no key can go out),
// and at most REST_PER_S calls a second so nobody can spend our Binance weight. Answers Binance's own
// status and body, plus x-relay-ms (time to Binance and back) and Binance's x-mbx-used-weight-1m.
export const REST_HOSTS = { fapi: 'https://fapi.binance.com', futures: 'https://fapi.binance.com', api: 'https://api.binance.com' };
export const REST_PATHS = new Set([
  // perp (USDⓈ-M): open interest now and its 5 min..1 d history, funding, mark, book, candles, prices
  '/fapi/v1/openInterest', '/futures/data/openInterestHist',
  '/futures/data/topLongShortAccountRatio', '/futures/data/topLongShortPositionRatio',
  '/futures/data/globalLongShortAccountRatio', '/futures/data/takerlongshortRatio',
  '/fapi/v1/premiumIndex', '/fapi/v1/fundingRate', '/fapi/v1/depth', '/fapi/v1/klines',
  '/fapi/v1/ticker/24hr', '/fapi/v1/ticker/bookTicker', '/fapi/v1/time',
  // spot
  '/api/v3/depth', '/api/v3/klines', '/api/v3/ticker/bookTicker', '/api/v3/ticker/24hr', '/api/v3/time',
]);
const REST_PER_S = Number(process.env.REST_PER_S || 10);
const restStats = { calls: 0, refused: 0, limited: 0, lastWeight: null };
let restWindow = 0, restCount = 0;
async function rest(req, res) {
  const u = new URL(req.url, 'http://x');
  const path = u.pathname.slice('/rest'.length);
  const send = (status, body, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...extra }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
  if (req.method !== 'GET') { restStats.refused++; return send(405, { error: 'GET only' }); }
  if (!REST_PATHS.has(path)) { restStats.refused++; return send(403, { error: 'path not allowed', allowed: [...REST_PATHS] }); }
  const sec = Math.floor(Date.now() / 1000);
  if (sec !== restWindow) { restWindow = sec; restCount = 0; }
  if (++restCount > REST_PER_S) { restStats.limited++; return send(429, { error: `more than ${REST_PER_S} calls a second` }); }
  const host = process.env.BINANCE_REST || REST_HOSTS[path.split('/')[1]];   // overridden only by the local test
  const t0 = Date.now();
  try {
    const r = await fetch(`${host}${path}${u.search}`, { headers: { accept: 'application/json', 'user-agent': 'dts-probe' }, signal: AbortSignal.timeout(4000) });
    const body = await r.text();
    restStats.calls++; restStats.lastWeight = r.headers.get('x-mbx-used-weight-1m') ?? restStats.lastWeight;
    const extra = { 'x-relay-ms': String(Date.now() - t0) };
    if (r.headers.get('x-mbx-used-weight-1m')) extra['x-mbx-used-weight-1m'] = r.headers.get('x-mbx-used-weight-1m');
    send(r.status, body, extra);
  } catch (e) { send(502, { error: short(e.cause?.code || e.message || e) }); }
}

http.createServer(async (req, res) => {
  if (req.url.startsWith('/rest/')) return rest(req, res);
  if (req.url.startsWith('/where?quick=1')) {
    // For slot "auto" (PR #58): only where it runs, no Binance ping.
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ where: await where() }));
  } else if (req.url.startsWith('/where')) {
    // For /slots: where this container runs and how far Binance is.
    const [loc, clk] = await Promise.all([where(), clock()]);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ where: loc, clock: clk, relay, rest: restStats }));
  } else if (req.url.startsWith('/race')) {
    // PR #203: the 4-connection race test (race.mjs). /race/start?min=60 starts one (one at a time); /race = its result so far.
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/race/start') {
      if (race?.running) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'a race is running', result: race.result() })); return; }
      const minutes = Math.min(Math.max(Number(u.searchParams.get('min')) || RACE_MINUTES, 1), RACE_MAX_MINUTES);
      race = createRace({ fstream: FSTREAM, minutes, vcpu: VCPU, cpuPct: () => relay.health.cpuPct,
        busy: () => (relay.health.cpuPct == null ? null : Math.round(relay.health.cpuPct / VCPU)), where: () => whereKnown });
      where();
    }
    if (u.searchParams.get('text')) { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(race ? describeRace(race.result()) : 'No race test has run in this container yet.'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(race ? race.result() : { status: 'none' }));
  } else if (req.url.startsWith('/clients')) {
    // PR #181: how many relay sockets are open, for the small box's idle check (it no longer sees the sockets itself).
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ clients: relay.clients }));
  } else if (req.url.startsWith('/probe')) {
    const out = await probe().catch((e) => ({ error: String(e) }));
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  } else { res.writeHead(200); res.end('ok'); }
}).on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/perp')) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}).listen(8080);

// PR #158 (cost): Cloudflare stops an idle container with SIGTERM. Node started as the container's first
// process (PID 1) ignores SIGTERM unless it says what to do, so the stop did nothing and every relay slot
// ever woken kept running (and billing) until the next deploy: 5 copies instead of 1. Now it exits.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
