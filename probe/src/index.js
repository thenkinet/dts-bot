// dts-probe: a separate Worker, deployed on its own, so nothing here can block the bot's deploy.
// One read-only question: can Binance's perp be reached from Cloudflare by a route that is not a
// Worker's own fetch()? Binance answers Worker fetches with 403 (likely a Cloudflare rule against
// other customers' Workers, not a country rule). Three routes are compared:
//   worker    the Worker's own fetch() (the bot's route today): expected 403
//   container a Cloudflare Container calls out itself (its own network path)
//   gateway   Workers VPC binding EGRESS (network_id "cf1:network"): out through Cloudflare Gateway
// Public market data and "what is my IP" services only. No key, no account, never trades.
// GET /        plain-text summary;  GET /?json=1  raw numbers
// GET /rest/... Binance REST (public market data) through a container (PR #70)
import { Container } from '@cloudflare/containers';
import { SMALL_SLOTS } from './small-box.js';
export { SmallBox } from './small-box.js';
import { STAB_NAME, STAB_UNTIL } from './engine-box.js';
export { EngineBox } from './engine-box.js';
import { rustRound, PREFIX as RUST_PREFIX, RUST_UNTIL } from './rust-box.js';
export { RustBox } from './rust-box.js';

export class ProbeBox extends Container {
  defaultPort = 8080;
  sleepAfter = '3m';   // stops 3 minutes after the last use. The engine's relay connection keeps its slot awake
                       // for as long as it is open (an open WebSocket counts as a request in progress).
  // PR #158 (cost): the library's default only sends SIGTERM, which the old image ignored (Node as PID 1), so
  // idle slots never stopped. A hard stop instead: the relay keeps nothing worth saving.
  async onActivityExpired() {
    if (this.container?.running) await this.destroy();
  }
}

const IP_ECHO = { ipify: 'https://api.ipify.org?format=json', 'ifconfig.co': 'https://ifconfig.co/json', 'country.is': 'https://api.country.is/' };
const BINANCE = {
  'fapi (perp REST)': 'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT',
  'api (spot REST)': 'https://api.binance.com/api/v3/time',
};
const PERP_WS = 'https://fstream.binance.com/public/ws/btcusdt@bookTicker';
const KEEP = ['server', 'x-cache', 'x-amz-cf-pop', 'cf-ray'];
const short = (s, n = 90) => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export async function get(fetchFn, url) {
  const t0 = Date.now();
  try {
    const r = await fetchFn(url, { headers: { accept: 'application/json' } });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    const headers = Object.fromEntries(KEEP.map((h) => [h, r.headers.get(h)]).filter(([, v]) => v));
    return { status: r.status, ms: Date.now() - t0, headers, ...(json ? { json } : { body: short(text) }) };
  } catch (e) { return { error: short(e.message || e) }; }
}

// A WebSocket handshake, then 3 s of listening: messages and age on arrival.
export async function listen(fetchFn, url, ms = 3000) {
  let resp;
  try { resp = await fetchFn(url, { headers: { Upgrade: 'websocket' } }); } catch (e) { return { ok: false, error: short(e.message || e) }; }
  const ws = resp.webSocket;
  if (!ws) { let b = ''; try { b = short(await resp.text()); } catch { /* status is enough */ } return { ok: false, status: resp.status, body: b }; }
  const ages = []; let n = 0;
  ws.accept();
  ws.addEventListener('message', (ev) => { n++; try { const m = JSON.parse(ev.data); if (m.E) ages.push(Date.now() - m.E); } catch { /* counted */ } });
  await new Promise((r) => setTimeout(r, ms));
  try { ws.close(1000, 'probe done'); } catch { /* closed */ }
  ages.sort((a, b) => a - b);
  return { ok: n > 0, messages: n, ageMs: ages.length ? ages[Math.floor(ages.length / 2)] : null };
}

async function route(fetchFn) {
  const pick = async (obj) => Object.fromEntries(await Promise.all(Object.entries(obj).map(async ([k, u]) => [k, await get(fetchFn, u)])));
  const [ip, binance, perpWs] = await Promise.all([pick(IP_ECHO), pick(BINANCE), listen(fetchFn, PERP_WS)]);
  return { ip, binance, perpWs };
}

export async function runProbe(env, fetchFn = (u, i) => fetch(u, i)) {
  const worker = route(fetchFn);
  const gateway = env.EGRESS ? route((u, i) => env.EGRESS.fetch(u, i)).catch((e) => ({ error: short(e.message || e) })) : Promise.resolve({ off: 'no EGRESS binding' });
  const container = env.BOX
    ? env.BOX.getByName('probe-apac', { locationHint: 'apac-ne' }).fetch('http://container/probe').then(async (r) => (r.ok ? r.json() : { error: `HTTP ${r.status} ${short(await r.text())}` })).catch((e) => ({ error: short(e.message || e) }))
    : Promise.resolve({ off: 'no BOX binding' });
  let where = null;
  try { where = (await (await fetchFn('https://www.cloudflare.com/cdn-cgi/trace')).text()).split('\n').filter((l) => /^colo=/.test(l)).join(' '); } catch { /* optional */ }
  return { where, worker: await worker, container: await container, gateway: await gateway };
}

export function describe(r) {
  const L = [`dts-probe (Worker in ${r.where || '?'}): can Binance perp be reached by a route that is not a Worker fetch?`];
  for (const name of ['worker', 'container', 'gateway']) {
    const p = r[name] || {};
    L.push('', `== ${name} ==`);
    if (p.off || p.error) { L.push(`  ${p.off ? `off (${p.off})` : `FAILED ${p.error}`}`); continue; }
    if (p.where) L.push(`  runs near: ${p.where}`);
    if (p.clock) L.push(`  clock vs Binance: ${p.clock.offsetMs > 0 ? '+' : ''}${p.clock.offsetMs} ms (± ${p.clock.errMs} ms), round trip ${p.clock.rttMs} ms`);
    for (const [k, v] of Object.entries(p.ip || {})) L.push(`  IP ${k}: ${v.error ? `FAILED ${v.error}` : v.json ? `${v.json.ip || '?'} ${v.json.country_iso || v.json.country || ''} ${v.json.asn_org || v.json.org || ''}`.trim() : `HTTP ${v.status} ${v.body || ''}`}`);
    for (const [k, v] of Object.entries(p.binance || {})) {
      if (v.error) { L.push(`  ${k}: FAILED ${v.error}`); continue; }
      const h = v.headers || {}; const layer = [h.server, h['x-cache'], h['x-amz-cf-pop']].filter(Boolean).join(', ');
      const ok = v.status === 200 && v.json ? (v.json.bidPrice ? ` bid ${v.json.bidPrice} ask ${v.json.askPrice}` : ' OK') : ` ${v.body || ''}`;
      L.push(`  ${k}: ${v.status} ${v.ms} ms${layer ? ` [${layer}]` : ''}${ok}`);
    }
    const w = p.perpWs || {};
    L.push(`  perp stream: ${w.ok ? `OK, ${w.messages} msgs in 3 s, data ${w.ageMs ?? '?'} ms old on arrival${w.ageFixedMs != null ? ` (${w.ageFixedMs} ms after the clock fix)` : ''}` : w.error ? `FAILED ${w.error}` : `HTTP ${w.status ?? '?'} ${w.body || 'connected, no data'}`}`);
  }
  return L.join('\n');
}

// Container slots: each name is its own container, placed somewhere in Asia-Pacific (Cloudflare does not
// let us pick a city). /slots asks each where it runs, so the engine can use one that sits in Tokyo.
export const SLOTS = ['relay-0', 'relay-1', 'relay-2', 'relay-3', 'relay-4'];
// PR #159: the test slot "small-0" (small-box.js) lives in its own container app, bound as SMALL.
const box = (env, slot) => (SMALL_SLOTS.includes(slot) ? env.SMALL : env.BOX).getByName(slot, { locationHint: 'apac-ne' });
const known = (env, slot) => SLOTS.includes(slot) || (!!env.SMALL && SMALL_SLOTS.includes(slot));

export async function slots(env, names = env.SMALL ? [...SLOTS, ...SMALL_SLOTS] : SLOTS) {
  const rows = await Promise.all(names.map(async (slot) => {
    try {
      const r = await box(env, slot).fetch('http://container/where');
      return [slot, r.ok ? await r.json() : { error: `HTTP ${r.status} ${short(await r.text())}` }];
    } catch (e) { return [slot, { error: short(e.message || e) }]; }
  }));
  return Object.fromEntries(rows);
}

// PR #58: slot "auto". Cloudflare can move a container to another city whenever dts-probe redeploys,
// so instead of a fixed slot name the engine asks for "auto": each slot says where it runs (quick: no
// Binance ping), and the first in Tokyo (NRT) wins, then Osaka (KIX), then Hong Kong (HKG), then any
// that answered. The choice is kept for 60 s, so a reconnect burst asks once.
// PR #136 (cost): asking a slot starts its container (1 GiB, billed while it runs, 10 min at least), so
// asking all 5 at every reconnect kept ~4 containers running for nothing. Now the slot picked last time
// (the engine says it, ?last=, as it remembers the relay's hello; else this colo's cache, or this
// Worker's memory) is asked alone first; only if it is not in Tokyo
// any more are the other 4 asked, together, as before.
const PREFER = ['NRT', 'KIX', 'HKG'];
const MEMO_URL = 'https://dts-probe.internal/relay-pick';
export const cacheMemo = {
  async get() {
    try { const r = await globalThis.caches?.default?.match(MEMO_URL); return r ? (await r.json()).slot ?? null : null; } catch { return null; }
  },
  async set(slot) {
    try { await globalThis.caches?.default?.put(MEMO_URL, Response.json({ slot }, { headers: { 'cache-control': 'max-age=2592000' } })); } catch { /* best effort */ }
  },
};
let picked = null;   // { slot, where, at }
const colo = (r) => /colo=([A-Z]{3})/.exec(r.where)?.[1] ?? null;
async function whereOf(env, slot) {
  try {
    const r = await box(env, slot).fetch('http://container/where?quick=1');
    const where = r.ok ? (await r.json()).where || '' : '';
    return /colo=[A-Z]{3}/.test(where) ? { slot, where } : null;
  } catch { return null; }
}
export async function pickSlot(env, { now = Date.now, names = SLOTS, keepMs = 60_000, memo = cacheMemo, hint = null } = {}) {
  if (picked && now() - picked.at < keepMs) return picked;
  const last = (names.includes(hint) && hint) || picked?.slot || await memo.get();
  let ok = [];
  if (last && names.includes(last)) {
    const r = await whereOf(env, last);
    if (r && colo(r) === PREFER[0]) { picked = { ...r, at: now() }; return picked; }   // still in Tokyo: nobody else woken
    if (r) ok.push(r);
  }
  ok = ok.concat((await Promise.all(names.filter((n) => n !== last).map((n) => whereOf(env, n)))).filter(Boolean));
  const best = PREFER.map((c) => ok.find((r) => colo(r) === c)).find(Boolean) || ok[0];
  if (!best) return null;
  picked = { ...best, at: now() };
  if (best.slot !== last) await memo.set(best.slot);
  return picked;
}
export function forgetPick() { picked = null; }

export function describeSlots(rows) {
  const L = ['Relay container slots (each runs somewhere in Asia-Pacific). With PERP_RELAY_SLOT = "auto" the engine uses the one in Tokyo (colo=NRT) by itself:'];
  if (rows['small-0']) L.push('  (small-0 = TEST: the cheaper container, 1 CPU + 256 MB; never picked by "auto". Look at its city and CPU before switching.)');
  for (const [slot, r] of Object.entries(rows)) {
    L.push(`  ${slot}: ${r.error ? `FAILED ${r.error}` : `${r.where || '?'}, round trip to Binance ${r.clock?.rttMs ?? '?'} ms${r.relay?.clients ? `, relaying to ${r.relay.clients} client(s)` : ''}${r.relay?.messages ? ` (Binance ${r.relay.messages} msgs, sent ${r.relay.sent ?? '?'}, newer best replaced ${r.relay.merged ?? '?'}, packed with a trade ${r.relay.packed ?? 0}, trades skipped ${r.relay.skipped ?? '?'}, max buffer ${r.relay.maxBuffered ?? '?'} B)` : ''}${r.rest?.calls || r.rest?.refused || r.rest?.limited ? `\n      REST (PR #70): ${r.rest.calls} calls to Binance, ${r.rest.refused} refused (not allowed), ${r.rest.limited} over the limit, Binance weight used ${r.rest.lastWeight ?? '?'}/min` : ''}${r.relay?.health?.cpuPct != null ? `\n      container: CPU ${r.relay.health.cpuPct}% of a core, timer delay up to ${r.relay.health.loopLagMs} ms, reads ${r.relay.health.ratePerS} Binance msgs/s, best bid/ask ${r.relay.health.ageMs ?? '?'} ms old when read` : ''}`}`);
  }
  return L.join('\n');
}

// PR #219: the stability test's keeper object, next to Tokyo (same hint as the engine and the relay).
const stabilityBox = (env) => env.ENGINEBOX.getByName(STAB_NAME, { locationHint: 'apac-ne' });

export default {
  // PR #219: every 10 minutes, a look at the stability test from outside. It starts the test after the deploy and
  // restarts the keeper's 30 s looks if they ever stop. Does nothing after the test's end date.
  // PR #231: the same 10-minute round also runs the Rust engine test (rust-box.js): it looks at the copies, keeps one
  // in Tokyo, stops the others and writes the page (R2 lookups/rusttest/). It stops everything by itself at its end date.
  async scheduled(event, env, ctx) {
    if (env.ENGINEBOX && Date.now() < STAB_UNTIL + 3_600_000) ctx.waitUntil(stabilityBox(env).fetch(new Request('http://container/stability?look=1')).catch(() => null));
    if (env.RUSTBOX && Date.now() < RUST_UNTIL + 86_400_000) ctx.waitUntil(rustRound(env).catch((e) => console.log('rust test round failed', e?.message || e)));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    // The relay: the engine's WebSocket goes to the container named by ?slot= (PR #52).
    if (url.pathname === '/perp') {
      let slot = url.searchParams.get('slot');
      if (slot !== 'auto' && !known(env, slot)) return new Response('unknown slot', { status: 400 });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
      // PR #210: a signals-room tap only on the small relay (the engine's), never on a big slot or "auto".
      if (url.searchParams.get('tap') === '1' && !(env.SMALL && SMALL_SLOTS.includes(slot))) return new Response('tap: small slots only', { status: 400 });
      if (slot === 'auto') {
        const p = await pickSlot(env, { hint: url.searchParams.get('last') });
        if (!p) return new Response('no relay slot answered', { status: 503 });
        slot = p.slot;
        url.searchParams.set('slot', slot);   // the container names itself in its hello message
        request = new Request(url, request);
      }
      return box(env, slot).fetch(request);
    }
    // PR #70: Binance REST through a container (public market data only, GET only; the container keeps
    // the allow-list). Same slot as the perp relay: ?slot=relay-N, or "auto" (the default) = Tokyo first.
    // Also works in a browser, e.g. /rest/fapi/v1/openInterest?symbol=BTCUSDT.
    if (url.pathname.startsWith('/rest/')) {
      if (request.method !== 'GET') return new Response('GET only', { status: 405 });
      let slot = url.searchParams.get('slot') || 'auto';
      url.searchParams.delete('slot');   // not passed to Binance
      if (slot !== 'auto' && !known(env, slot)) return new Response('unknown slot', { status: 400 });
      if (slot === 'auto') {
        const p = await pickSlot(env);
        if (!p) return new Response('no relay slot answered', { status: 503 });
        slot = p.slot;
      }
      const r = await box(env, slot).fetch(new Request(`http://container${url.pathname}${url.search}`));
      const out = new Response(r.body, r);
      out.headers.set('x-relay-slot', slot);
      return out;
    }
    // PR #176: restart a small relay slot that does not run in Tokyo (see SmallBox.reroll: does nothing in Tokyo, capped).
    if (url.pathname === '/reroll') {
      const slot = url.searchParams.get('slot');
      if (!env.SMALL || !SMALL_SLOTS.includes(slot)) return Response.json({ done: false, reason: 'only small slots re-roll ("auto" already picks Tokyo among the big ones)' }, { status: 400 });
      return box(env, slot).fetch(new Request('http://container/reroll', { method: 'POST' }));
    }
    // PR #180: the hop to a small relay slot and back (the container answers "ok"), timed by the engine's slot search.
    // Small slots only (they run anyway while the engine is connected); nothing reaches Binance.
    if (url.pathname === '/hop') {
      const slot = url.searchParams.get('slot');
      if (!env.SMALL || !SMALL_SLOTS.includes(slot)) return new Response('small slots only', { status: 400 });
      return box(env, slot).fetch(new Request('http://container/hop'));
    }
    // PR #203: the Binance perp race test on the small relay (see SmallBox.startRace). /race = result; /race?start=1 = new run.
    if (url.pathname === '/race') {
      if (!env.SMALL) return new Response('no small relay', { status: 400 });
      return box(env, 'small-0').fetch(new Request(`http://container/race${url.search}`));
    }
    // PR #219: the engine stability test (engine-box.js). /stability = result in plain words (?json=1 raw), ?look=1 = look now.
    // PR #231: the Rust engine test's page (written every 10 min by the cron); ?json=1 = raw numbers.
    if (url.pathname === '/rusttest') {
      if (!env.ARCHIVE) return new Response('no archive here', { status: 400 });
      const o = await env.ARCHIVE.get(`${RUST_PREFIX}${url.searchParams.get('json') === '1' ? 'latest.json' : 'latest.txt'}`);
      return o ? new Response(o.body, { headers: { 'content-type': o.httpMetadata?.contentType || 'text/plain; charset=utf-8' } }) : new Response('Rust engine test: no page yet (it starts within 10 minutes of the deploy).', { status: 404 });
    }
    if (url.pathname === '/stability') {
      if (!env.ENGINEBOX) return new Response('no stability test here', { status: 400 });
      return stabilityBox(env).fetch(new Request(`http://container/stability${url.search}`));
    }
    if (url.pathname === '/slots') {
      const r = await slots(env);
      if (url.searchParams.get('json')) return Response.json(r);
      const p = picked && Date.now() - picked.at < 60_000 ? `\n"auto" (the engine's setting) last picked ${picked.slot} (${picked.where}).` : '';
      return new Response(describeSlots(r) + p, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (url.pathname !== '/') return new Response('not found', { status: 404 });
    const r = await runProbe(env);
    if (url.searchParams.get('json')) return Response.json(r);
    return new Response(describe(r), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
};
