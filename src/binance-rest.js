// PR #70: Binance REST through the dts-probe container (Binance answers a Worker's own fetch with 403).
// Read-only, public market data only: the container keeps an allow-list and refuses everything else.
// The first use is open interest, which Binance publishes by REST only (no WebSocket stream for it).
//   GET https://dts-probe/rest/<path>?<query>   via the PERP_RELAY service binding
export const REST_RELAY_URL = 'https://dts-probe/rest';

// One call: { status, ms (container <-> Binance), slot, json | body }.
export async function relayRest(relayFetch, path, query = {}) {
  const q = new URLSearchParams(query).toString();
  const t0 = Date.now();
  const r = await relayFetch(`${REST_RELAY_URL}${path}${q ? `?${q}` : ''}`);
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, ms: Date.now() - t0, binanceMs: Number(r.headers.get('x-relay-ms')) || null, slot: r.headers.get('x-relay-slot'), weight: r.headers.get('x-mbx-used-weight-1m'), ...(json != null ? { json } : { body: text.slice(0, 120) }) };
}

// Open interest now (contracts = BTC for BTCUSDT), the mark price, and the 5-minute history of the last
// hour (Binance's openInterestHist: one row per 5 min, the newest can lag a few minutes).
// PR #167: slot = the relay container to ask (PERP_RELAY_SLOT). Without it dts-probe picks "auto", which can start one
// of the big containers just for this (billed 10 min at least): the running relay is asked instead.
export async function openInterest(relayFetch, symbol = 'BTCUSDT', slot = null) {
  const s = slot && slot !== 'auto' ? { slot } : {};
  const [now, mark, hist] = await Promise.all([
    relayRest(relayFetch, '/fapi/v1/openInterest', { symbol, ...s }),
    relayRest(relayFetch, '/fapi/v1/premiumIndex', { symbol, ...s }),
    relayRest(relayFetch, '/futures/data/openInterestHist', { symbol, period: '5m', limit: '13', ...s }),
  ]);
  return { symbol, now, mark, hist };
}

// PR #167: the Binance perp's open interest and funding now, for the recording (recorder.js, every BINANCE_CONTEXT_S).
// Two light calls (weight 1 each). Returns { t, at, openInterest (BTC), funding (per 8 h), mark, index } or null.
export async function binanceContext(relayFetch, symbol = 'BTCUSDT', { slot = null, now = () => Date.now() } = {}) {
  const s = slot && slot !== 'auto' ? { slot } : {};
  const [oi, pi] = await Promise.all([
    relayRest(relayFetch, '/fapi/v1/openInterest', { symbol, ...s }),
    relayRest(relayFetch, '/fapi/v1/premiumIndex', { symbol, ...s }),
  ]);
  const at = now();
  const n = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
  const o = oi.status === 200 ? oi.json : null, p = pi.status === 200 ? pi.json : null;
  if (!o && !p) return null;
  return { t: n(o?.time) ?? n(p?.time) ?? at, at, openInterest: n(o?.openInterest), funding: n(p?.lastFundingRate), mark: n(p?.markPrice), index: n(p?.indexPrice) };
}

const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const usdM = (x) => `$${(x / 1e6).toFixed(1)} M`;
const pct = (a, b) => (a != null && b ? `${a >= b ? '+' : ''}${((a / b - 1) * 100).toFixed(2)}%` : '?');
const fail = (r) => `HTTP ${r.status}${r.json?.error ? ` ${r.json.error}` : r.json?.msg ? ` ${r.json.msg}` : r.body ? ` ${r.body}` : ''}`;

// 1 USD = 1 USDT (project rule): values in $ are contracts × mark, no conversion.
export function describeOi(r, nowMs = Date.now()) {
  const L = [`Binance ${r.symbol} perp open interest (REST through the relay, read-only)`];
  const oi = r.now.status === 200 ? num(r.now.json?.openInterest) : null;
  const markPx = r.mark.status === 200 ? num(r.mark.json?.markPrice) : null;
  if (oi == null) { L.push(`Now: FAILED ${fail(r.now)}`); return L.join('\n'); }
  const age = num(r.now.json?.time) ? ` (${Math.max(0, Math.round((nowMs - r.now.json.time) / 1000))} s old)` : '';
  L.push(`Now: ${oi.toLocaleString('en-US', { maximumFractionDigits: 1 })} BTC${markPx ? ` = ${usdM(oi * markPx)} at mark ${markPx.toFixed(1)}` : ''}${age}`);
  if (r.mark.status === 200 && num(r.mark.json?.lastFundingRate) != null) L.push(`Funding (next): ${(num(r.mark.json.lastFundingRate) * 100).toFixed(4)}% per 8 h`);
  const rows = r.hist.status === 200 && Array.isArray(r.hist.json) ? r.hist.json.map((h) => ({ t: num(h.timestamp), oi: num(h.sumOpenInterest) })).filter((h) => h.t && h.oi).sort((a, b) => a.t - b.t) : [];
  if (!rows.length) L.push(`History: FAILED ${fail(r.hist)}`);
  else {
    const last = rows.at(-1);
    const ago = (t) => `${Math.round((nowMs - t) / 60_000)} min ago`;
    L.push(`Change vs ${ago(last.t)}: ${pct(oi, last.oi)}   vs ${ago(rows[0].t)}: ${pct(oi, rows[0].oi)} (Binance's 5-min history)`);
  }
  L.push(`Via ${r.now.slot || '?'}: Binance answered in ${r.now.binanceMs ?? '?'} ms, ${r.now.ms} ms in all. Weight used ${r.now.weight ?? '?'}/2400 a minute.`);
  return L.join('\n');
}
