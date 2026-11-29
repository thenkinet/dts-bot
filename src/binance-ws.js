// binance-ws.js: Binance spot, live, from the public market-data host (PR #23 measured it reaching
// the engine about 20-30 ms old). Public data only: no key, no account. Never trades.
// The perp is refused from Cloudflare (HTTP 403), so spot is the cross-check: BTCUSDT, converted to
// USD with USDCUSDT (Paradex prices are in USD, settled in USDC).
import { Socket } from './socket.js';

export const SPOT_HOST = 'https://data-stream.binance.vision/ws/';

// One socket per stream, on the path PR #23 proved works (/ws/<stream>).
// onEvent({ kind: 'bbo'|'trade', symbol, bid, ask, price, size, exchTs, at })
export function binanceSockets({ symbol = 'BTCUSDT', usdc = 'USDCUSDT', onEvent, fetchFn, now, setTimer }) {
  const s = symbol.toLowerCase(), u = usdc.toLowerCase();
  // silentMs (PR #59): an open stream silent this long is dropped and reopened. BTCUSDT moves many
  // times a second; USDCUSDT can be quiet longer, so it gets a minute.
  const make = (stream, parse, silentMs) => new Socket({
    name: `binance ${stream}`, url: `${SPOT_HOST}${stream}`, fetchFn, now, setTimer, silentMs,
    onText(text, at) { let m; try { m = JSON.parse(text); } catch { return; } const e = parse(m, at); if (e) onEvent(e); },
  });
  // bookTicker: best bid/ask on every change. Spot's bookTicker carries no time, so only our arrival stamp.
  const book = (m, at) => (Number(m.b) > 0 && Number(m.a) > 0
    ? { kind: 'bbo', symbol: String(m.s || '').toUpperCase(), bid: Number(m.b), ask: Number(m.a), bidSize: Number(m.B), askSize: Number(m.A), exchTs: null, at }
    : null);
  // aggTrade: T = trade time, E = event time (ms), m = buyer is the maker (so the aggressor sold).
  const trade = (m, at) => (Number(m.p) > 0
    ? { kind: 'trade', symbol: String(m.s || '').toUpperCase(), price: Number(m.p), size: Number(m.q), side: m.m ? 'SELL' : 'BUY', exchTs: Number(m.E ?? m.T) || null, at }
    : null);
  return [make(`${s}@bookTicker`, book, 15_000), make(`${s}@aggTrade`, trade, 30_000), make(`${u}@bookTicker`, book, 60_000)];
}

// Binance PERP (USDT-M), through the relay (PR #52). Binance refuses a Worker's own fetch (403), but
// answers a Cloudflare Container. The container (dts-probe, slot PERP_RELAY_SLOT, kept in Asia-Pacific)
// holds the Binance perp streams and passes each message on, unchanged, over one WebSocket. relayFetch
// is the private link to dts-probe (a service binding: Cloudflare-internal, not on the internet).
// Futures messages carry E (event time), so the age on arrival here includes the relay hop.
// onEvent({ kind: 'perpBbo'|'perpTrade'|'perpRelay', symbol, bid, ask, price, size, side, exchTs, at })
export const PERP_RELAY_URL = 'https://dts-probe/perp';
export function binancePerpSocket({ relayFetch, slot, symbol = 'BTCUSDT', onEvent, now, setTimer }) {
  const url = `${PERP_RELAY_URL}?slot=${encodeURIComponent(slot)}&symbol=${symbol.toLowerCase()}`;
  return new Socket({
    // silentMs (PR #59): the relay sends ~200 messages a second, so 10 s of silence means the container
    // or its Binance link is stuck: drop and reconnect (a restarted container is picked again by "auto").
    name: `binance perp (relay ${slot})`, url, fetchFn: relayFetch, now, setTimer, silentMs: 10_000,
    onText(text, at) {
      let m; try { m = JSON.parse(text); } catch { return; }
      const sym = String(m.s || '').toUpperCase(), ts = Number(m.E ?? m.T) || null;
      if (m.e === 'relayHello') {
        // PR #58: the relay says which slot and city it is (slot "auto" picks one in Tokyo).
        onEvent({ kind: 'perpRelay', symbol: '', slot: String(m.slot || '?'), where: String(m.where || '?'), at });
      } else if (m.e === 'bookTicker' && Number(m.b) > 0 && Number(m.a) > 0) {
        onEvent({ kind: 'perpBbo', symbol: sym, bid: Number(m.b), ask: Number(m.a), bidSize: Number(m.B), askSize: Number(m.A), exchTs: ts, at });
      } else if (m.e === 'aggTrade' && Number(m.p) > 0) {
        onEvent({ kind: 'perpTrade', symbol: sym, price: Number(m.p), size: Number(m.q), side: m.m ? 'SELL' : 'BUY', exchTs: ts, at });
      }
    },
  });
}
