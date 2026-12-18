// PR #219 (Thierry 18 Dec, "Let's test a container then!"): the engine stability test.
// A stand-in for the engine in a Cloudflare Container in Tokyo: it holds the same long-lived live connections
// the engine holds (Paradex, Binance perp, Hyperliquid), reads every message and keeps a heartbeat, for 3-5 days.
// The question is NOT speed or strategy: it is whether a container on Cloudflare runs for days without being
// restarted or moved out of Tokyo, while the Durable Object engine is restarted about 3 times a night.
// Read-only: public market data only. No key, no account, no order, nothing sent but subscriptions and pings.
// GET /status (JSON) on port 8080: when this process started (bootId), where it runs, and per feed: messages,
// reconnects, longest silence, plus the worst timer delay (a frozen or throttled host shows there).
import http from 'node:http';
import { randomUUID } from 'node:crypto';

export const FEEDS = {
  // Paradex public channels come only in its binary format (SBE). We only count frames, so no decoding is needed.
  paradex: { url: 'wss://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1',
    subscribe: ['bbo.BTC-USD-PERP', 'trades.BTC-USD-PERP'].map((channel, i) => ({ jsonrpc: '2.0', method: 'subscribe', params: { channel }, id: i + 1 })) },
  binancePerp: { url: 'wss://fstream.binance.com/public/ws/btcusdt@bookTicker', subscribe: [] },
  hyperliquid: { url: 'wss://api.hyperliquid.xyz/ws', subscribe: [{ method: 'subscribe', subscription: { type: 'bbo', coin: 'BTC' } }],
    ping: { method: 'ping' } },
};
export const QUIET_MS = 15_000;      // no message for this long = the socket is treated as dead and reopened
const RETRY_MS = [250, 1000, 2000, 4000, 8000];

// Per-feed counters. Pure (clock passed in), so the test can drive it.
export class FeedStats {
  constructor(name, now = Date.now()) {
    Object.assign(this, { name, messages: 0, opens: 0, reconnects: 0, lastMsgAt: null, openedAt: null, longestQuietMs: 0,
      quiet1s: 0, quiet5s: 0, lastError: null, since: now });
  }
  open(now) { this.opens++; if (this.opens > 1) this.reconnects++; this.openedAt = now; this.lastMsgAt = null; }
  message(now) {
    if (this.lastMsgAt != null) {
      const gap = now - this.lastMsgAt;
      if (gap > this.longestQuietMs) this.longestQuietMs = gap;
      if (gap > 1000) this.quiet1s++;
      if (gap > 5000) this.quiet5s++;
    }
    this.messages++; this.lastMsgAt = now;
  }
  quietFor(now) { return this.lastMsgAt == null ? (this.openedAt == null ? null : now - this.openedAt) : now - this.lastMsgAt; }
  view(now) {
    return { messages: this.messages, reconnects: this.reconnects, longestQuietMs: this.longestQuietMs, quiet1s: this.quiet1s,
      quiet5s: this.quiet5s, lastMsgAgeMs: this.lastMsgAt == null ? null : now - this.lastMsgAt, lastError: this.lastError };
  }
}

const HANDSHAKE_MS = 10_000;   // a socket still connecting after this long is dropped and tried again

function connect(name, cfg, stats) {
  let ws = null, tries = 0, pinger = null, openedTry = 0, why = null;
  const open = () => {
    why = null; openedTry = Date.now();
    try { ws = new WebSocket(cfg.url); } catch (e) { stats.lastError = String(e.message || e).slice(0, 120); return later(); }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      tries = 0; stats.open(Date.now());
      try {   // Gemini review: a send on a socket that is already dropping must not crash the process
        for (const m of cfg.subscribe) ws.send(JSON.stringify(m));
        if (cfg.ping) pinger = setInterval(() => { try { ws?.send(JSON.stringify(cfg.ping)); } catch { /* reopened below */ } }, 30_000);
      } catch (e) { why = `send failed: ${String(e.message || e).slice(0, 80)}`; try { ws.close(); } catch { /* gone */ } }
    };
    ws.onmessage = () => stats.message(Date.now());
    ws.onerror = (ev) => { stats.lastError = String(ev?.message || 'socket error').slice(0, 120); };
    ws.onclose = (ev) => { clearInterval(pinger); stats.lastError = why || `closed ${ev?.code ?? '?'}`; later(); };
  };
  const later = () => { ws = null; setTimeout(open, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]); };
  // An OPEN socket that goes silent is closed and reopened (counted as a reconnect); a socket stuck connecting is dropped.
  // Gemini review: only an open socket is judged by its silence, so a long outage cannot trap the feed in a reconnect loop.
  setInterval(() => {
    if (!ws) return;
    const now = Date.now();
    if (ws.readyState === 1) { const q = stats.quietFor(now); if (q != null && q > QUIET_MS) { why = `silent ${Math.round(q / 1000)} s`; try { ws.close(); } catch { /* gone */ } } }
    else if (ws.readyState === 0 && now - openedTry > HANDSHAKE_MS) { why = 'no handshake in 10 s'; try { ws.close(); } catch { /* gone */ } }
  }, 1000).unref();
  open();
}

// PR #223: the round trip to Paradex's REST API (best of 3, every 5 min), so the Cloudflare container and the AWS
// server can be compared on the same number. Keeps the last 12 bests (1 h). Read-only: a public time request.
export const PARADEX_TIME = 'https://api.prod.paradex.trade/v1/system/time';
export class Rtt {
  constructor() { this.bests = []; this.last = null; this.min = null; this.errors = 0; }
  add(ms) { this.last = ms; this.min = this.min == null ? ms : Math.min(this.min, ms); this.bests = [...this.bests, ms].slice(-12); }
  view() { const s = [...this.bests].sort((a, b) => a - b); return { lastMs: this.last, bestEverMs: this.min, medianHourMs: s.length ? s[Math.floor(s.length / 2)] : null, samples: s.length, errors: this.errors }; }
}
export async function measureRtt(rtt, { url = PARADEX_TIME, fetchFn = fetch, now = () => performance.now() } = {}) {
  let best = null;
  for (let i = 0; i < 3; i++) {
    try { const t0 = now(); const r = await fetchFn(url, { signal: AbortSignal.timeout(5000) }); await r.arrayBuffer(); const ms = now() - t0; if (r.ok) best = best == null ? ms : Math.min(best, ms); } catch { /* counted below */ }
  }
  if (best == null) rtt.errors++; else rtt.add(Math.round(best * 10) / 10);
}

export function main({ port = 8080, feeds = FEEDS, rttMs = 5 * 60_000 } = {}) {
  const bootId = randomUUID();
  const startedAt = Date.now();
  const stats = Object.fromEntries(Object.keys(feeds).map((k) => [k, new FeedStats(k, startedAt)]));
  for (const [k, cfg] of Object.entries(feeds)) connect(k, cfg, stats[k]);
  // Heartbeat: a 100 ms timer; its worst delay per minute shows a frozen or throttled host.
  let tick = Date.now(), lagMax = 0, lagMaxEver = 0, lagOver1s = 0;
  setInterval(() => { const n = Date.now(); const lag = n - tick - 100; tick = n; if (lag > lagMax) lagMax = lag; if (lag > lagMaxEver) lagMaxEver = lag; if (lag > 1000) lagOver1s++; }, 100).unref();
  let lagLastMin = 0;
  setInterval(() => { lagLastMin = lagMax; lagMax = 0; }, 60_000).unref();
  let where = null;
  const findWhere = async () => {
    try { const t = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })).text(); const w = t.split('\n').filter((l) => /^(colo|loc)=/.test(l)).join(' '); if (/colo=/.test(w)) where = w; } catch { /* next time */ }
  };
  findWhere(); setInterval(findWhere, 10 * 60_000).unref();   // asked again every 10 min: a live move would show
  const rtt = new Rtt();
  if (rttMs) { measureRtt(rtt); setInterval(() => measureRtt(rtt), rttMs).unref(); }
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/status')) {
      const now = Date.now();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bootId, startedAt, upMs: now - startedAt, where, lagLastMinMs: lagLastMin, lagMaxMs: lagMaxEver, lagOver1s,
        mem: Math.round(process.memoryUsage().rss / 1e6), paradexRtt: rtt.view(), feeds: Object.fromEntries(Object.entries(stats).map(([k, s]) => [k, s.view(now)])) }));
    } else { res.writeHead(200); res.end('ok'); }
  }).listen(port);
  return { server, stats, bootId, rtt };
}

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));   // PID 1: exit on stop (PR #158 lesson)
if (import.meta.url === `file://${process.argv[1]}`) main();
