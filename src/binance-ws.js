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
  const make = (stream, parse) => new Socket({
    name: `binance ${stream}`, url: `${SPOT_HOST}${stream}`, fetchFn, now, setTimer,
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
  return [make(`${s}@bookTicker`, book), make(`${s}@aggTrade`, trade), make(`${u}@bookTicker`, book)];
}
