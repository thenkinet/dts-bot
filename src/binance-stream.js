// Can Cloudflare receive Binance's live data? A read-only check, run by /binance.
// Binance's REST API refuses Cloudflare (HTTP 403 or 451), but its WebSocket streams are other
// servers and had never been tried. This opens each public stream for a few seconds, counts the
// messages and measures how old they are on arrival. Public market data only: no key, no account,
// nothing sent to Binance but the connection itself. It never trades.

// The streams tried, all BTCUSDT. Binance moved the futures streams to new paths (/market, /public)
// in 2025-26, so both the old and the new paths are tried.
export const STREAMS = [
  { name: 'perp trades', url: 'https://fstream.binance.com/ws/btcusdt@aggTrade' },
  { name: 'perp trades (new path)', url: 'https://fstream.binance.com/market/ws/btcusdt@aggTrade' },
  { name: 'perp best price', url: 'https://fstream.binance.com/ws/btcusdt@bookTicker' },
  { name: 'perp best price (new)', url: 'https://fstream.binance.com/public/ws/btcusdt@bookTicker' },
  { name: 'spot trades', url: 'https://data-stream.binance.vision/ws/btcusdt@aggTrade' },
  { name: 'spot trades (api)', url: 'https://stream.binance.com/ws/btcusdt@aggTrade' },
];
export const LISTEN_MS = 8000;

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p90 = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * 0.9))]; };

// One stream: connect (a WebSocket upgrade through fetch, so a refusal shows its HTTP status), listen
// for `ms`, close. Delay = our clock at arrival - Binance's event time (E, else T), both in ms.
export async function listen(stream, { ms = LISTEN_MS, fetchFn = fetch, now = Date.now } = {}) {
  const t0 = now();
  let resp;
  try {
    resp = await fetchFn(stream.url, { headers: { Upgrade: 'websocket' } });
  } catch (e) {
    return { name: stream.name, ok: false, error: String(e.message || e).slice(0, 120) };
  }
  const ws = resp.webSocket;
  if (!ws) {
    let body = '';
    try { body = (await resp.text()).slice(0, 120); } catch { /* status is enough */ }
    return { name: stream.name, ok: false, status: resp.status, error: body.replace(/\s+/g, ' ').trim() };
  }
  const connectMs = now() - t0;
  const delays = [];
  let count = 0, closed = null;
  ws.accept();
  ws.addEventListener('message', (ev) => {
    count++;
    try {
      const m = JSON.parse(typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data));
      const at = Number(m.E ?? m.T);
      if (at > 0) delays.push(now() - at);
    } catch { /* counted, not timed */ }
  });
  ws.addEventListener('close', (ev) => { closed = ev.code || 'closed'; });
  ws.addEventListener('error', () => { closed = 'error'; });
  const t1 = now();
  await new Promise((r) => setTimeout(r, ms));
  try { ws.close(1000, 'probe done'); } catch { /* already closed */ }
  const secs = Math.max(0.001, (now() - t1) / 1000);
  return {
    name: stream.name, ok: count > 0, status: 101, connectMs, messages: count,
    perSec: Math.round((count / secs) * 10) / 10,
    delayMs: median(delays), delayP90: p90(delays),
    ...(count === 0 ? { error: closed ? `connected, then closed (${closed}) with no data` : 'connected, but no data' } : {}),
  };
}

// All streams at once, so the whole check takes about LISTEN_MS.
export const listenAll = (opts) => Promise.all(STREAMS.map((s) => listen(s, opts)));

// The Telegram answer: one block per place, then the verdict that matters (the engine, perp).
export function describeBinance({ engine, here }) {
  const block = (title, r) => {
    if (!r || r.error && !r.streams) return [`${title}: not reached (${r?.error || 'no answer'})`];
    const out = [`${title} ${r.location || ''}`.trim()];
    for (const s of r.streams) {
      out.push(s.ok
        ? `✅ ${s.name}: ${s.perSec}/s, ${s.delayMs ?? '?'} ms old (p90 ${s.delayP90 ?? '?'})`
        : `❌ ${s.name}: ${s.status ? `HTTP ${s.status}` : ''}${s.status && s.error ? ' ' : ''}${s.error || ''}`.trim());
    }
    return out;
  };
  const perpOk = (engine?.streams || []).some((s) => s.ok && s.name.startsWith('perp'));
  const anyOk = (engine?.streams || []).some((s) => s.ok);
  const verdict = perpOk
    ? 'VERDICT: YES. The engine can receive Binance perp live, no AWS needed.'
    : anyOk
      ? 'VERDICT: PARTLY. The engine gets Binance spot live, but not the perp.'
      : 'VERDICT: NO. Binance refuses the engine; a relay (AWS) would be needed later.';
  return ['Binance live feed from Cloudflare (read-only, 8 s per stream)', '', ...block('Engine', engine), '',
    ...block('Near Telegram', here), '', verdict,
    'Delay = arrival time minus Binance\'s own stamp, so it includes any clock difference.'].join('\n');
}
