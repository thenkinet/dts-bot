// paradex-ws.js: Paradex's live WebSocket (JSON-RPC 2.0), read-only.
// Public channels: best bid/ask, order book, trades, market summary. With a login token (JWT), also
// our own orders and fills. Subscribing is the only thing ever sent. It cannot trade.
//
// Paradex docs (read 2026-11-29): wss://ws.api.prod.paradex.trade/v1; auth = {"method":"auth",
// "params":{"bearer":JWT}}; subscribe = {"method":"subscribe","params":{"channel":...}}; updates
// arrive as {"method":"subscription","params":{"channel":...,"data":{...}}} for private channels.
// Public channels come only in Paradex's binary format (SBE), decoded by sbe.js.
import { Socket } from './socket.js';
import { decodeSbe } from './sbe.js';

// The addresses tried in turn when one refuses the handshake (HTTP 4xx). Live test, 2026-11-29: the
// plain addresses answer 40301 "this endpoint requires SBE binary encoding", and the address with the
// SBE parameters connects. So it comes first; the other two stay as fallbacks.
const hosts = (env) => [
  `https://ws.api.${env}.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1`,
  `https://ws.api.${env}.paradex.trade/v1`,
  `https://ws-public.api.${env}.paradex.trade/v1`,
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

// Paradex's Retail ("interactive") book: the one the app shows, including RPI orders that Pro orders
// like ours cannot trade against. One connection carries at most one order_book feed per market
// (Paradex's Python SDK, 2026-11), so it has its own connection, next to the main one.
export const RETAIL_BOOK = 'interactive@15@100ms';

// onData(family, data, arrivalMs, channel). getJwt: async () => token, or null for public data only.
// only: a list of channels to subscribe instead of the usual ones (the Retail book connection).
// silentMs (PR #59): no message for 15 s on an open connection (normally one every 50-100 ms) means a
// dead link: it is dropped and reopened.
export function paradexSocket({ env = 'prod', market, book, getJwt, onData, onReply, fetchFn, now, setTimer, name = 'paradex', only, silentMs = 15_000 }) {
  let id = 0;
  const pending = new Map();   // request id -> what it was
  const sock = new Socket({
    name, url: WS_URLS[env] || WS_URLS.prod, fetchFn, now, setTimer, silentMs,
    async onOpen(s) {
      let jwt = null;
      try { jwt = getJwt ? await getJwt() : null; } catch (e) { s.stats.authError = String(e.message || e).slice(0, 100); }
      if (jwt) { pending.set(++id, 'auth'); s.send({ jsonrpc: '2.0', method: 'auth', params: { bearer: jwt }, id }); }
      s.stats.private = Boolean(jwt);
      // Each subscription's answer from Paradex: "ok", its error, or "no answer yet".
      s.stats.subs = {};
      for (const ch of only || channels(market, { book, private: Boolean(jwt) })) {
        pending.set(++id, ch);
        s.stats.subs[ch] = 'no answer yet';
        s.send({ jsonrpc: '2.0', method: 'subscribe', params: { channel: ch }, id });
      }
    },
    // Public channels arrive as binary (SBE) frames: decoded in sbe.js into the JSON channels' shape.
    onBinary(data, at) {
      const go = (bytes) => {
        try {
          const d = decodeSbe(bytes);
          if (!d) { sock.stats.sbeSkipped = (sock.stats.sbeSkipped || 0) + 1; return; }
          sock.stats.sbeDecoded = (sock.stats.sbeDecoded || 0) + 1;
          sock.stats.sbeVersion = d.version;
          (sock.stats.frames ||= {})[d.family] = (sock.stats.frames[d.family] || 0) + 1;   // frames per channel
          onData(d.family, d.data, at, `${d.family}.${d.data.market || d.data.symbol || ''}`);
        } catch (e) {
          sock.stats.sbeErrors = (sock.stats.sbeErrors || 0) + 1;
          sock.stats.sbeLastError = String(e.message || e).slice(0, 100);
        }
      };
      if (typeof data?.arrayBuffer === 'function' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) data.arrayBuffer().then(go);   // a Blob
      else go(data);
    },
    onText(text, at) {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m.method === 'subscription' && m.params?.channel) return onData(family(m.params.channel), m.params.data, at, m.params.channel);
      if (m.id != null && pending.has(m.id)) {
        const what = pending.get(m.id); pending.delete(m.id);
        if (m.error) (sock.stats.errors ||= []).push(`${what}: ${m.error.message || m.error.code}`.slice(0, 120));
        // PR #228: Paradex refused the login: the connection carries on with public data only (login-watch.js).
        if (what === 'auth' && m.error) { sock.stats.private = false; sock.stats.authError = `refused: ${m.error.message || m.error.code}`.slice(0, 100); }
        if (sock.stats.subs && what in sock.stats.subs) sock.stats.subs[what] = m.error ? `refused: ${m.error.message || m.error.code}`.slice(0, 120) : 'ok';
        onReply?.(what, m);
      }
    },
  });
  return sock;
}
