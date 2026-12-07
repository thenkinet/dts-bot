// hyperliquid-ws.js: Hyperliquid's BTC perp, live, straight from Cloudflare (no relay container).
//
// Thierry (6 Dec 2026): record Hyperliquid like the Binance perp (best bid/ask, every trade, open interest and
// funding) and use it as the BACKUP price when the Binance perp relay goes silent (in place of the planned Bybit
// backup). Hyperliquid's servers are in Tokyo, like Paradex, and answer Cloudflare directly (/egress, 29 Nov 2026:
// REST OK in 16 ms). Public market data only: no key, no account, nothing sent but the subscriptions and a ping.
// It never trades.
//
// One WebSocket, three subscriptions (Hyperliquid docs, websocket/subscriptions, read 6 Dec 2026):
//   bbo             { coin, time, bbo: [bid level | null, ask level | null] }, level = { px, sz, n }: sent only when the
//                   best bid/ask changes in a block
//   trades          [{ coin, side, px, sz, hash, time, tid, users }], side = the taker's side: "B" buy, "A" sell
//                   (the docs do not spell the letters out; "B" = bid = buyer took the ask is how the SDKs read it:
//                   UNVERIFIED against a known trade)
//   activeAssetCtx  { coin, ctx: { markPx, midPx, oraclePx, funding, openInterest, premium, dayNtlVlm, ... } }
//                   funding = the HOURLY rate (Hyperliquid pays funding every hour); openInterest in coins (BTC).
//                   No time in it: our arrival time stands in.
// Hyperliquid closes a connection that has sent nothing for 60 s, so a ping goes out every PING_MS (its answer,
// "pong", also proves the link is alive).
import { Socket } from './socket.js';

export const HL_WS_URL = 'https://api.hyperliquid.xyz/ws';   // wss:// through fetch, like the other sockets
export const PING_MS = 30_000;
export const HL_SILENT_MS = 15_000;   // a ping every 30 s, so 15 s with nothing at all (not even ctx) = a stuck link

const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));

// One Hyperliquid message as engine events (a list: a trades message holds several trades). at = our arrival (ms).
//   { kind: 'hlBbo', coin, bid, ask, bidSize, askSize, exchTs, at }
//   { kind: 'hlTrade', coin, price, size, side 'BUY'|'SELL', exchTs, id, at }
//   { kind: 'hlCtx', coin, mark, mid, oracle, funding, openInterest, premium, at }
export function hlEvents(m, at) {
  if (!m || typeof m !== 'object') return [];
  const d = m.data;
  if (m.channel === 'bbo' && d) {
    const [b, a] = Array.isArray(d.bbo) ? d.bbo : [];
    const bid = num(b?.px), ask = num(a?.px);
    if (!(bid > 0 && ask > 0)) return [];
    return [{ kind: 'hlBbo', coin: String(d.coin || ''), bid, ask, bidSize: num(b.sz), askSize: num(a.sz), exchTs: num(d.time), at }];
  }
  if (m.channel === 'trades' && Array.isArray(d)) {
    const out = [];
    for (const x of d) {
      const price = num(x?.px), size = num(x?.sz);
      if (!(price > 0)) continue;
      out.push({ kind: 'hlTrade', coin: String(x.coin || ''), price, size, side: x.side === 'A' ? 'SELL' : 'BUY', exchTs: num(x.time), id: x.tid ?? null, at });
    }
    return out;
  }
  if (m.channel === 'activeAssetCtx' && d?.ctx) {
    const c = d.ctx;
    return [{ kind: 'hlCtx', coin: String(d.coin || ''), mark: num(c.markPx), mid: num(c.midPx), oracle: num(c.oraclePx), funding: num(c.funding),
      openInterest: num(c.openInterest), premium: num(c.premium), at }];
  }
  return [];   // subscriptionResponse, pong, error: nothing for the feed
}

// The socket. onEvent(e) for each event above. watch(now) (called every 100 ms by recorder.js, like every socket)
// also sends the ping when it is due.
export function hyperliquidSocket({ coin = 'BTC', onEvent, fetchFn, now = () => Date.now(), setTimer, url = HL_WS_URL }) {
  const subs = ['bbo', 'trades', 'activeAssetCtx'].map((type) => ({ method: 'subscribe', subscription: { type, coin } }));
  let pingAt = 0;
  const sock = new Socket({
    name: `hyperliquid ${coin}`, url, fetchFn, now, setTimer, silentMs: HL_SILENT_MS,
    onOpen(s) { for (const sub of subs) s.send(sub); pingAt = now(); },
    onText(text, at) {
      let m; try { m = JSON.parse(text); } catch { return; }
      // PR #174: the pong to our ping = Hyperliquid's round trip from the engine, for free (place-watch.js).
      if (m?.channel === 'pong' && pingAt) { onEvent({ kind: 'hlPong', rttMs: at - pingAt, at }); return; }
      for (const e of hlEvents(m, at)) { if (!e.coin || e.coin === coin) onEvent(e); }
    },
  });
  const watch = sock.watch.bind(sock);
  sock.watch = (t = now()) => {
    if (sock.state === 'open' && t - pingAt >= PING_MS) { pingAt = t; try { sock.send({ method: 'ping' }); } catch { /* the next watch reconnects */ } }
    return watch(t);
  };
  return sock;
}
