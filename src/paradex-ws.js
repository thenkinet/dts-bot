// paradex-ws.js: Paradex's live WebSocket (JSON-RPC 2.0), read-only.
// Public channels: best bid/ask, order book, trades, market summary. With a login token (JWT), also
// our own orders and fills. Subscribing is the only thing ever sent. It cannot trade.
//
// Paradex docs (read 2026-11-29): wss://ws.api.prod.paradex.trade/v1; auth = {"method":"auth",
// "params":{"bearer":JWT}}; subscribe = {"method":"subscribe","params":{"channel":...}}; updates
// arrive as {"method":"subscription","params":{"channel":...,"data":{...}}}. Public channels can
// also be sent in a binary format (SBE) when asked for in the URL; we ask for JSON (no parameter).
import { Socket } from './socket.js';

// The addresses tried in turn when one refuses the handshake. PR #24's plain address got HTTP 400
// from Cloudflare (cause unknown: the docs don't document it). So, in order: the docs' address (now
// with a User-Agent, as Paradex's own Python SDK sends), the SDK's default public host, then the docs'
// address with the binary-format (SBE) parameters. With SBE, public data arrives binary: counted in
// /feed as "binary, not read" until a decoder is added, but it shows whether the connection works.
const hosts = (env) => [
  `https://ws.api.${env}.paradex.trade/v1`,
  `https://ws-public.api.${env}.paradex.trade/v1`,
  `https://ws.api.${env}.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1`,
];
export const WS_URLS = { prod: hosts('prod'), testnet: hosts('testnet') };

// The channels for one market. book: "snapshot@15@50ms" = the top 15 levels, sent at most every 50 ms
// (Paradex's fastest). BBO is sent on every change, so it is the one used for timing.
export function channels(market, { book = 'snapshot@15@50ms', private: priv = false } = {}) {
  const pub = [`bbo.${market}`, `order_book.${market}.${book}`, `trades.${market}`, `markets_summary.${market}`];
  return priv ? [...pub, `orders.${market}`, `fills.${market}`] : pub;
}

// The channel family, e.g. "order_book.BTC-USD-PERP.snapshot@15@50ms" -> "order_book".
export const family = (channel) => String(channel).split('.')[0];

// onData(family, data, arrivalMs, channel). getJwt: async () => token, or null for public data only.
export function paradexSocket({ env = 'prod', market, book, getJwt, onData, onReply, fetchFn, now, setTimer }) {
  let id = 0;
  const pending = new Map();   // request id -> what it was
  const sock = new Socket({
    name: 'paradex', url: WS_URLS[env] || WS_URLS.prod, fetchFn, now, setTimer,
    async onOpen(s) {
      let jwt = null;
      try { jwt = getJwt ? await getJwt() : null; } catch (e) { s.stats.authError = String(e.message || e).slice(0, 100); }
      if (jwt) { pending.set(++id, 'auth'); s.send({ jsonrpc: '2.0', method: 'auth', params: { bearer: jwt }, id }); }
      s.stats.private = Boolean(jwt);
      for (const ch of channels(market, { book, private: Boolean(jwt) })) {
        pending.set(++id, ch);
        s.send({ jsonrpc: '2.0', method: 'subscribe', params: { channel: ch }, id });
      }
    },
    onText(text, at) {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m.method === 'subscription' && m.params?.channel) return onData(family(m.params.channel), m.params.data, at, m.params.channel);
      if (m.id != null && pending.has(m.id)) {
        const what = pending.get(m.id); pending.delete(m.id);
        if (m.error) (sock.stats.errors ||= []).push(`${what}: ${m.error.message || m.error.code}`.slice(0, 120));
        onReply?.(what, m);
      }
    },
  });
  return sock;
}
