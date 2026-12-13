// binance-ws.js: Binance spot, live, from the public market-data host (PR #23 measured it reaching
// the engine about 20-30 ms old). Public data only: no key, no account. Never trades.
// The perp is refused from Cloudflare (HTTP 403), so spot is the cross-check: BTCUSDT.
// PR #64 (Thierry's rule): 1 USD = 1 USDT = 1 USDC everywhere, so no USDC/USDT stream and no conversion.
import { Socket } from './socket.js';

export const SPOT_HOST = 'https://data-stream.binance.vision/ws/';

// One socket per stream, on the path PR #23 proved works (/ws/<stream>).
// onEvent({ kind: 'bbo'|'trade', symbol, bid, ask, price, size, exchTs, at })
// PR #182 (cost, Thierry 7 Dec: yes): spot best bid/ask 10 times a second (depth5@100ms, the top 5 levels each
// 100 ms) instead of on every change (bookTicker, ~235 msgs/s = ~$4.50 a month in Cloudflare message billing; now
// ~10/s). Spot is a cross-check only: quoting follows the Binance perp, Hyperliquid is the backup, and the engine
// saves its rows every 100 ms anyway. SPOT_BOOK = "live" goes back to bookTicker (rollback).
export const SPOT_LIGHT_STREAM = (s) => `${s}@depth5@100ms`;
export function binanceSockets({ symbol = 'BTCUSDT', onEvent, fetchFn, now, setTimer, spotBook = 'live' }) {
  const s = symbol.toLowerCase();
  // silentMs (PR #59): an open stream silent this long is dropped and reopened. BTCUSDT moves many
  // times a second.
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
    ? { kind: 'trade', symbol: String(m.s || '').toUpperCase(), price: Number(m.p), size: Number(m.q), side: m.m ? 'SELL' : 'BUY', exchTs: Number(m.E ?? m.T) || null, tradeTs: Number(m.T) || null, id: m.a ?? null, at }
    : null);
  // depth5@100ms: { lastUpdateId, bids: [[price, qty] x5], asks: [...] }, no symbol, no time: our arrival stamp.
  const top = (m, at) => {
    const b = m?.bids?.[0], a = m?.asks?.[0];
    return Number(b?.[0]) > 0 && Number(a?.[0]) > 0
      ? { kind: 'bbo', symbol: symbol.toUpperCase(), bid: Number(b[0]), ask: Number(a[0]), bidSize: Number(b[1]), askSize: Number(a[1]), exchTs: null, at }
      : null;
  };
  const best = spotBook === 'live' ? make(`${s}@bookTicker`, book, 15_000) : make(SPOT_LIGHT_STREAM(s), top, 15_000);
  return [best, make(`${s}@aggTrade`, trade, 30_000)];
}

// Binance PERP (USDT-M), through the relay (PR #52). Binance refuses a Worker's own fetch (403), but
// answers a Cloudflare Container. The container (dts-probe, slot PERP_RELAY_SLOT, kept in Asia-Pacific)
// holds the Binance perp streams and passes each message on, unchanged, over one WebSocket. relayFetch
// is the private link to dts-probe (a service binding: Cloudflare-internal, not on the internet).
// Futures messages carry E (event time), so the age on arrival here includes the relay hop.
// onEvent({ kind: 'perpBbo'|'perpTrade'|'perpRelay', symbol, bid, ask, price, size, side, exchTs, at })
export const PERP_RELAY_URL = 'https://dts-probe/perp';
// PR #210: extra = more query text (the signals room's "&tap=1&batch=250"), silentMs = how long silence means a dead
// link. Both default to the engine's own values, so the engine's socket is unchanged.
export function binancePerpSocket({ relayFetch, slot, symbol = 'BTCUSDT', onEvent, now, setTimer, extra = '', silentMs = 10_000 }) {
  // PR #136: pack=1 = the relay may send [best bid/ask, trade] as one message (fewer billed messages, no wait).
  const url = `${PERP_RELAY_URL}?slot=${encodeURIComponent(slot)}&symbol=${symbol.toLowerCase()}&pack=1${extra}`;
  // PR #136: on a reconnect, "auto" is told the slot the relay's hello named (last=), so dts-probe asks that
  // container first instead of starting all 5 (each start is billed).
  let last = null;
  const fetchLast = (u, i) => relayFetch(slot === 'auto' && last ? `${u}&last=${encodeURIComponent(last)}` : u, i);
  const seen = (e) => { if (e.kind === 'perpRelay' && /^relay-\d$/.test(e.slot)) last = e.slot; onEvent(e); };
  return new Socket({
    // silentMs (PR #59): the relay sends ~200 messages a second, so 10 s of silence means the container
    // or its Binance link is stuck: drop and reconnect (a restarted container is picked again by "auto").
    name: `binance perp (relay ${slot})`, url, fetchFn: fetchLast, now, setTimer, silentMs,
    onText(text, at) {
      let m; try { m = JSON.parse(text); } catch { return; }
      for (const one of Array.isArray(m) ? m : [m]) perpMessage(one, at, seen);   // PR #136: a packed list, in order
    },
  });
}

// One relay message (Binance's own JSON, or the relay's hello) as an engine event.
function perpMessage(m, at, onEvent) {
  if (!m || typeof m !== 'object') return;
  const sym = String(m.s || '').toUpperCase(), ts = Number(m.E ?? m.T) || null;
  if (m.e === 'relayHello') {
    // PR #58: the relay says which slot and city it is (slot "auto" picks one in Tokyo).
    onEvent({ kind: 'perpRelay', symbol: '', slot: String(m.slot || '?'), where: String(m.where || '?'), at });
  } else if (m.e === 'relayHealth') {
    // PR #161: every 30 s, how busy the relay container is (watched by relay-watch.js, kept by the black box).
    const n = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    onEvent({ kind: 'perpRelayHealth', symbol: '', slot: String(m.slot || '?'), vcpu: n(m.vcpu), cpuPct: n(m.cpuPct), loopLagMs: n(m.loopLagMs), ratePerS: n(m.ratePerS), ageMs: n(m.ageMs),
      where: m.where ? String(m.where) : null, binanceRttMs: n(m.binanceRttMs), ...(m.tap ? { tapDropped: n(m.tapDropped) } : {}), at });   // PR #210: a signals-room tap also says how much it dropped   // PR #176: city + round trip to Binance
  } else if (m.e === 'bookTicker' && Number(m.b) > 0 && Number(m.a) > 0) {
    onEvent({ kind: 'perpBbo', symbol: sym, bid: Number(m.b), ask: Number(m.a), bidSize: Number(m.B), askSize: Number(m.A), exchTs: ts, at });
  } else if (m.e === 'aggTrade' && Number(m.p) > 0) {
    onEvent({ kind: 'perpTrade', symbol: sym, price: Number(m.p), size: Number(m.q), side: m.m ? 'SELL' : 'BUY', exchTs: ts, tradeTs: Number(m.T) || null, id: m.a ?? null, at });
  }
}
