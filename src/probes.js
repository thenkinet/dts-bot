// probes.js: read-only reachability checks: which Cloudflare data centre this code runs in, and whether
// Paradex and Binance answer from here. Moved out of worker.js unchanged (PR #118, no behaviour change).
import { BASES } from './paradex-client.js';
import { listenAll } from './binance-stream.js';
import { engine } from './common.js';

// Public, read-only reachability test: where this code runs, and whether Paradex and Binance answer
// from there (status and time only; no key is used). /probe runs it near the caller and in the engine.
export const PROBE_URLS = {
  'Paradex /system/time': `${BASES.prod}/system/time`,
  'Binance perp': 'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT',
  'Binance spot (data-api)': 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT',
  'Binance spot (api)': 'https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT',
};
// Which Cloudflare data centre this code runs in, e.g. "colo=ICN loc=KR".
export async function whereAmI() {
  try {
    const tr = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text();
    return tr.split('\n').filter((l) => /^(colo|loc)=/.test(l)).join(' ');
  } catch (e) { return String(e.message || e); }
}
// Binance's live streams, listened to from here (read-only).
export async function binanceFromHere() {
  const [location, streams] = await Promise.all([whereAmI(), listenAll()]);
  return { location, streams };
}
// Both places at once: the engine (Seoul, where it would matter) and the Worker near the caller.
export async function binanceBoth(env) {
  const [here, eng] = await Promise.all([
    binanceFromHere().catch((e) => ({ error: String(e.message || e) })),
    engine(env).fetch('https://engine/binance').then((r) => r.json()).catch((e) => ({ error: String(e.message || e) })),
  ]);
  return { engine: eng, here };
}
// /egress, run in the engine (Tokyo), where a perp feed would be used.
export async function egressFromEngine(env) {
  try { return { engine: await (await engine(env).fetch('https://engine/egress')).json() }; }
  catch (e) { return { engineError: String(e.message || e).slice(0, 200) }; }
}
export async function probeFromHere() {
  const out = {};
  out.location = await whereAmI();
  for (const [name, u] of Object.entries(PROBE_URLS)) {
    const t0 = Date.now();
    try { const r = await fetch(u); await r.arrayBuffer(); out[name] = { status: r.status, ms: Date.now() - t0 }; }
    catch (e) { out[name] = { error: String(e.message || e).slice(0, 120) }; }
  }
  return out;
}
