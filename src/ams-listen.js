// ams-listen.js (PR #187): a small READ-ONLY listener in Amsterdam, to measure the time advantage Binance gives us over
// the price Propr's server sees. Thierry (9 Dec 2026): "Our 100 ms lead on Propr, how can we exploit that?", "we could
// place our engine in Amsterdam and still get the Binance perp price in Tokyo?", "Can you measure it exactly? Does this
// allow you to measure the CF internal hop time?".
//
// MEASUREMENT ONLY. Propr's rules ban latency arbitrage and tick sniping (trading on a faster feed against its price).
// This object holds no key, places no order and is not on the trading path: it is its own Durable Object, in Europe,
// and the engine (Tokyo) neither calls it nor waits for it.
//
// What it does, for LISTEN_MIN minutes at the start of every hour until LISTEN_UNTIL, 11 Dec 06:00 UTC (both code constants: no new
// setting, dts-bot is at Cloudflare's 128-setting cap):
//   - opens the Binance perp through the same Tokyo relay the engine uses (dts-probe, slot PERP_RELAY_SLOT): each
//     message crosses Cloudflare's own network Tokyo -> Amsterdam;
//   - opens Hyperliquid's public WebSocket directly, as Propr's server (in Europe, likely Amsterdam/Frankfurt) would;
//   - every 10 s times the hop to the relay box in Tokyo and back (dts-probe /hop: Cloudflare's internal round trip);
//   - every minute times Propr's public health check from here (~16 ms from Amsterdam, ~240 ms from Tokyo);
//   - (Thierry 9 Dec: "we also have a small advantage on this same HL price, right?") ALSO receives Hyperliquid through
//     a twin of this object in Tokyo (tokyoName(k), hint apac-ne, the first slot that lands in NRT): it opens Hyperliquid there and forwards each best
//     bid/ask over Cloudflare's network, stamped with its Tokyo arrival time. The same Hyperliquid update (same block
//     time and prices) then reaches Amsterdam twice: direct (Propr's likely path) and through Tokyo + Cloudflare (ours).
//     The difference, update by update, says which path is faster and by how much.
// Every message is stamped with this object's clock on arrival (ms). From that it reports:
//   1. the Cloudflare hop Tokyo <-> Amsterdam: round trip (exact) and round trip / 2;
//   2. how old Binance perp and Hyperliquid data are when they reach Amsterdam (arrival - the exchange's own time;
//      the clocks of two different machines, so a few ms either way: UNVERIFIED accuracy);
//   3. the lead of Binance over Hyperliquid as seen HERE: after Binance's mid moves 3 bp within 1 s, how long until
//      Hyperliquid's mid has made half that move (the method of the 9 Dec lead-lag study);
//   4. raw arrival stamps (Binance trade id + times, Hyperliquid best bid/ask) to the archive, so each Binance trade
//      can be matched with the engine's own arrival time in Tokyo: the one-way hop, trade by trade.
// Propr has no price feed, so "Hyperliquid arriving in Amsterdam" stands in for the price Propr's server holds.
//
// Safety: the relay box serves the engine too. If the relay reports its CPU above RELAY_BUSY_PCT of its share, this
// listener drops ITS relay socket at once (the engine's own socket is untouched) and says so in the summary.
// Cost (estimate, unverified): ~8 h of listening in all (48 windows x 10 min) -> well under $0.50, then nothing. Keeping it
// longer = one PR moving LISTEN_UNTIL (Thierry's decision). The archive adds ~10 MB a day while it runs.
import { DurableObject } from 'cloudflare:workers';
import { binancePerpSocket } from './binance-ws.js';
import { hyperliquidSocket } from './hyperliquid-ws.js';
import { proprPings } from './slot-search.js';
import { whereAmI } from './probes.js';
import { Socket } from './socket.js';

export const LISTEN_MIN = 10;                                       // minutes per hourly window
export const LISTEN_UNTIL = Date.parse('2026-12-11T06:00:00Z');      // ~2 days of 10-min windows (~8 h listening), then it stops by itself
export const LISTEN_HINT = 'weur';
export const LISTEN_SLOTS = [1, 2, 3, 4, 5, 6];                     // the first that lands in WANT_COLO is kept
export const WANT_COLO = 'AMS';
export const HOP_EVERY_MS = 10_000;
export const PROPR_EVERY_MS = 60_000;
export const MOVE_BP = 3;                                          // a Binance move this big within MOVE_WINDOW_MS = one event
export const MOVE_WINDOW_MS = 1000;
export const FOLLOW_MS = 2000;                                     // Hyperliquid not halfway after this = "no follow"
export const RELAY_BUSY_PCT = 60;
// PR #189: OFF. On 9 Dec 07:00 UTC (a busy hour) the relay box reached 70% of its CPU with our second socket on it, the
// guard dropped it at 07:08, and Binance data reached Amsterdam up to ~0.9 s late (p90): too close to the engine's own
// feed. Binance-in-Amsterdam is now worked out from the engine's own Tokyo arrival times (archive) + the measured
// Tokyo -> Amsterdam hop, offline. The relay box only answers the light /hop ping every 10 s. true = back on.
export const LISTEN_BINANCE = false;
export const OUT_PREFIX = 'lookups/amslead/';
export const RAW_PREFIX = 'research/amslead/';
export const STATE_KEY = 'lookups/amslead/slot.json';
export const listenerName = (k) => `amslead@${LISTEN_HINT}~${k}`;
export const tokyoName = (k) => `amslead-hl@apac-ne~${k}`;
export const TOKYO_COLO = 'NRT';                                    // PR #188: the twin must sit where the engine sits (slot 1 landed in KIX)
export const TOKYO_HINT = 'apac-ne';
export const MATCH_KEEP = 5000;                                     // Hyperliquid updates kept for matching the two paths

// ---------- pure parts (tested in Node) ----------

export function pct(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
}
export const spread = (v) => ({ n: v.length, p10: pct(v, 10), p50: pct(v, 50), p90: pct(v, 90), p99: pct(v, 99), min: v.length ? Math.min(...v) : null });

// The event study. b(mid, at) on each Binance mid, h(mid, at) on each Hyperliquid mid (arrival times here).
// An anchor (Binance mid, Hyperliquid mid, time) is re-set when older than windowMs or after each event. When Binance
// has moved >= moveBp from the anchor: if Hyperliquid has ALREADY made half of it, "hlFirst"; otherwise we wait for
// Hyperliquid's return since the anchor to reach half of Binance's, up to followMs: lag = then - Binance's event time.
export class LeadMeter {
  constructor({ moveBp = MOVE_BP, windowMs = MOVE_WINDOW_MS, followMs = FOLLOW_MS } = {}) {
    Object.assign(this, { moveBp, windowMs, followMs });
    this.lags = []; this.hlFirst = 0; this.noFollow = 0; this.events = 0;
    this.anchor = null; this.pending = null; this.hl = null;
  }
  setAnchor(b, at) { this.anchor = this.hl != null ? { b, h: this.hl, at } : null; }
  expire(at) { if (this.pending && at - this.pending.t0 > this.followMs) { this.noFollow++; this.pending = null; } }
  b(mid, at) {
    this.expire(at);
    if (this.pending) return;
    if (!this.anchor || at - this.anchor.at > this.windowMs) { this.setAnchor(mid, at); return; }
    const rb = (mid - this.anchor.b) / this.anchor.b * 1e4;
    if (Math.abs(rb) < this.moveBp) return;
    this.events++;
    const rh = (this.hl - this.anchor.h) / this.anchor.h * 1e4;
    if (Math.sign(rh) === Math.sign(rb) && Math.abs(rh) >= Math.abs(rb) / 2) { this.hlFirst++; this.setAnchor(mid, at); return; }
    this.pending = { t0: at, rb, h0: this.anchor.h };
    this.anchor = null;
  }
  h(mid, at) {
    this.hl = mid;
    this.expire(at);
    const p = this.pending;
    if (!p) return;
    const rh = (mid - p.h0) / p.h0 * 1e4;
    if (Math.sign(rh) === Math.sign(p.rb) && Math.abs(rh) >= Math.abs(p.rb) / 2) { this.lags.push(at - p.t0); this.pending = null; }
  }
  result() { return { events: this.events, followed: this.lags.length, hlFirst: this.hlFirst, noFollow: this.noFollow, lagMs: spread(this.lags) }; }
}

// The collector for one window: feed it events, read summary(). raw = CSV lines for the archive.
export class Window {
  constructor({ startedAt = Date.now(), slot = null, where = null } = {}) {
    Object.assign(this, { startedAt, slot, where });
    this.ages = { binTrade: [], binBbo: [], hlBbo: [], hlTrade: [] };
    this.hop = []; this.propr = []; this.hlPing = [];
    this.lead = new LeadMeter();
    this.raw = ['kind,id,exch_ms,arrive_ms,bid,ask,price'];
    this.relay = { where: null, slot: null, busyStop: null, cpuMaxPct: null };
    this.counts = { binance: 0, hyperliquid: 0, hlViaTokyo: 0 };
    this.tokyo = { where: null };
    this.hlTokyoAge = []; this.hlViaTokyoAge = []; this.tokyoHop = []; this.pathGap = [];
    this.seenHl = new Map();   // key (block time|bid|ask) -> { direct, via } arrival here
  }
  // The same Hyperliquid update by both paths: gap = via Tokyo - direct (negative = Tokyo + Cloudflare is faster).
  match(key, path, at) {
    let m = this.seenHl.get(key);
    if (!m) {
      m = {}; this.seenHl.set(key, m);
      if (this.seenHl.size > MATCH_KEEP) this.seenHl.delete(this.seenHl.keys().next().value);
    }
    if (m[path] != null) return;
    m[path] = at;
    if (m.direct != null && m.via != null) this.pathGap.push(m.via - m.direct);
  }
  // From the Tokyo twin: { k: 'hello', where } or { k: 'hb', t (Hyperliquid block time), at (Tokyo arrival), bid, ask }.
  onTokyo(m, at) {
    if (m?.k === 'hello') { this.tokyo.where = m.where; return; }
    if (m?.k !== 'hb') return;
    this.counts.hlViaTokyo++;
    if (m.t) { this.hlTokyoAge.push(m.at - m.t); this.hlViaTokyoAge.push(at - m.t); }
    if (m.at) this.tokyoHop.push(at - m.at);
    this.raw.push(`hv,,${m.t ?? ''},${at},${m.bid},${m.ask},${m.at}`);
    if (m.t) this.match(`${m.t}|${m.bid}|${m.ask}`, 'via', at);
  }
  onBinance(e) {
    if (e.kind === 'perpRelay') { this.relay.where = e.where; this.relay.slot = e.slot; return; }
    if (e.kind === 'perpRelayHealth') {
      const busy = e.cpuPct != null && e.vcpu ? Math.round(e.cpuPct / e.vcpu) : null;
      if (busy != null) this.relay.cpuMaxPct = Math.max(this.relay.cpuMaxPct ?? 0, busy);
      if (e.where) this.relay.where = e.where;
      return busy != null && busy > RELAY_BUSY_PCT ? 'busy' : null;
    }
    this.counts.binance++;
    if (e.kind === 'perpTrade') {
      if (e.exchTs) this.ages.binTrade.push(e.at - e.exchTs);
      this.raw.push(`bt,${e.id ?? ''},${e.exchTs ?? ''},${e.at},,,${e.price}`);
    } else if (e.kind === 'perpBbo') {
      if (e.exchTs) this.ages.binBbo.push(e.at - e.exchTs);
      this.raw.push(`bb,,${e.exchTs ?? ''},${e.at},${e.bid},${e.ask},`);
      this.lead.b((e.bid + e.ask) / 2, e.at);
    }
    return null;
  }
  onHyperliquid(e) {
    if (e.kind === 'hlPong') { this.hlPing.push(e.rttMs); return; }
    if (e.kind === 'hlBbo') {
      this.counts.hyperliquid++;
      if (e.exchTs) this.ages.hlBbo.push(e.at - e.exchTs);
      this.raw.push(`hb,,${e.exchTs ?? ''},${e.at},${e.bid},${e.ask},`);
      this.lead.h((e.bid + e.ask) / 2, e.at);
      if (e.exchTs) this.match(`${e.exchTs}|${e.bid}|${e.ask}`, 'direct', e.at);
    } else if (e.kind === 'hlTrade') {
      this.counts.hyperliquid++;
      if (e.exchTs) this.ages.hlTrade.push(e.at - e.exchTs);
    }
  }
  summary(endedAt = Date.now()) {
    const ages = Object.fromEntries(Object.entries(this.ages).map(([k, v]) => [k, spread(v)]));
    return { startedAt: this.startedAt, endedAt, slot: this.slot, where: this.where, relay: this.relay, counts: this.counts,
      tokyo: { where: this.tokyo.where, hlAgeThere: spread(this.hlTokyoAge), hlViaTokyoAgeHere: spread(this.hlViaTokyoAge), oneWayMs: spread(this.tokyoHop), gapViaMinusDirect: spread(this.pathGap), viaFaster: this.pathGap.filter((g) => g < 0).length },
      hopRttMs: spread(this.hop), proprRttMs: spread(this.propr), hlPingMs: spread(this.hlPing), ages, lead: this.lead.result() };
  }
}

const ms = (v) => (v == null ? '?' : `${Math.round(v)} ms`);
const sec = (v) => (v == null ? '?' : `${(v / 1000).toFixed(2)} s`);
// The plain-words answer saved to lookups/amslead/ (read by Claude through the Cloudflare connector).
export function describeWindow(s) {
  const a = s.ages, l = s.lead, hop = s.hopRttMs;
  const L = [`Amsterdam listener (read-only, no orders) · ${new Date(s.startedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC, ${Math.round((s.endedAt - s.startedAt) / 60000)} min`,
    `Runs in: ${s.where || '?'} (slot ${s.slot ?? '?'}); Binance perp relay: ${s.relay.slot || '?'} in ${s.relay.where || '?'}`,
    '',
    `1. Cloudflare hop Amsterdam <-> Tokyo relay box: round trip p50 ${ms(hop.p50)} (min ${ms(hop.min)}, p90 ${ms(hop.p90)}, ${hop.n} tries) -> one way about ${ms(hop.p50 != null ? hop.p50 / 2 : null)}`,
    `2. Data age on arrival here (arrival - exchange time; two clocks, a few ms either way):`,
    `   Binance perp trades p50 ${ms(a.binTrade.p50)} (p90 ${ms(a.binTrade.p90)}, p99 ${ms(a.binTrade.p99)}, n ${a.binTrade.n})`,
    `   Binance perp best bid/ask p50 ${ms(a.binBbo.p50)} (p90 ${ms(a.binBbo.p90)})`,
    `   Hyperliquid best bid/ask p50 ${ms(a.hlBbo.p50)} (p90 ${ms(a.hlBbo.p90)}, p99 ${ms(a.hlBbo.p99)}, n ${a.hlBbo.n})`,
    `   Hyperliquid trades p50 ${ms(a.hlTrade.p50)} (p90 ${ms(a.hlTrade.p90)})`,
    `3. Lead of Binance over Hyperliquid, seen here (Binance mid ${MOVE_BP} bp in 1 s -> Hyperliquid halfway):`,
    ...(s.counts.binance === 0 ? ['   (Binance through the relay is off here since PR #189: worked out offline from the Tokyo archive + the hop)'] : []),
    `   ${l.events} moves: Hyperliquid followed ${l.followed} (median ${sec(l.lagMs.p50)}, p10 ${sec(l.lagMs.p10)}, p90 ${sec(l.lagMs.p90)}), was first ${l.hlFirst}, no follow in ${FOLLOW_MS / 1000} s ${l.noFollow}`,
    `4. Hyperliquid by two paths (same update, matched ${s.tokyo.gapViaMinusDirect.n} times; Tokyo twin in ${s.tokyo.where || '?'}):`,
    `   age when it reaches Tokyo p50 ${ms(s.tokyo.hlAgeThere.p50)}; Tokyo -> Amsterdam over Cloudflare one way p50 ${ms(s.tokyo.oneWayMs.p50)} (two clocks)`,
    `   via Tokyo + Cloudflare minus direct to Amsterdam: p50 ${ms(s.tokyo.gapViaMinusDirect.p50)} (p10 ${ms(s.tokyo.gapViaMinusDirect.p10)}, p90 ${ms(s.tokyo.gapViaMinusDirect.p90)}); our path first ${s.tokyo.viaFaster} of ${s.tokyo.gapViaMinusDirect.n} (negative = our path faster)`,
    `5. Round trips from here: Propr p50 ${ms(s.proprRttMs.p50)} (n ${s.proprRttMs.n}); Hyperliquid WS ping p50 ${ms(s.hlPingMs.p50)}`,
    `Messages: Binance ${s.counts.binance}, Hyperliquid ${s.counts.hyperliquid}. Relay CPU max ${s.relay.cpuMaxPct ?? '?'}% of its share${s.relay.busyStop ? ` · relay socket DROPPED at ${s.relay.busyStop} (relay busy, to protect the engine)` : ''}`,
    'Propr publishes no price: "Hyperliquid arriving here" stands in for Propr\'s own price (unverified).'];
  return L.join('\n');
}

export async function gzip(text) {
  const cs = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(cs).arrayBuffer());
}

// ---------- the front door's hourly kick (worker.js scheduled, first run of the hour) ----------
// Picks the slot that landed in Amsterdam once (kept in the archive), then starts this hour's window. Never throws.
export async function kickListener(env, now = Date.now()) {
  if (!env.LISTENER || !env.ARCHIVE || now >= LISTEN_UNTIL) return { skipped: true };
  const stub = (k) => env.LISTENER.get(env.LISTENER.idFromName(listenerName(k)), { locationHint: LISTEN_HINT });
  let state = await env.ARCHIVE.get(STATE_KEY).then((o) => (o ? o.json() : null)).catch(() => null);
  if (!state?.slot) {
    const seen = [];
    for (const k of LISTEN_SLOTS) {
      const w = await stub(k).fetch('https://listener/where').then((r) => r.json()).catch(() => ({}));
      seen.push({ slot: k, where: w.where || null });
      if (new RegExp(`colo=${WANT_COLO}\\b`).test(w.where || '')) break;
    }
    const pick = seen.find((x) => new RegExp(`colo=${WANT_COLO}\\b`).test(x.where || '')) || seen[0];
    state = { slot: pick.slot, where: pick.where, seen, at: now };
    await env.ARCHIVE.put(STATE_KEY, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
  }
  // PR #188: the Tokyo twin's slot, chosen once like Amsterdam's: the first that lands in Tokyo (NRT), where the engine runs.
  if (!state.tokyoSlot) {
    const tstub = (k) => env.LISTENER.get(env.LISTENER.idFromName(tokyoName(k)), { locationHint: TOKYO_HINT });
    const seen = [];
    for (const k of LISTEN_SLOTS) {
      const w = await tstub(k).fetch('https://listener/where').then((x) => x.json()).catch(() => ({}));
      seen.push({ slot: k, where: w.where || null });
      if (new RegExp(`colo=${TOKYO_COLO}\\b`).test(w.where || '')) break;
    }
    const pick = seen.find((x) => new RegExp(`colo=${TOKYO_COLO}\\b`).test(x.where || '')) || seen[0];
    state = { ...state, tokyoSlot: pick.slot, tokyoWhere: pick.where, tokyoSeen: seen };
    await env.ARCHIVE.put(STATE_KEY, JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
  }
  const r = await stub(state.slot).fetch(`https://listener/start?slot=${state.slot}&tokyo=${state.tokyoSlot}`, { method: 'POST' }).then((x) => x.json()).catch((e) => ({ error: String(e?.message || e) }));
  return { slot: state.slot, where: state.where, ...r };
}

// ---------- the Durable Object ----------
export class Listener extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/where') return Response.json({ where: await whereAmI() });
    if (url.pathname === '/status') return Response.json(this.win ? this.win.summary() : { running: false });
    if (url.pathname === '/hlrelay') return this.hlRelay();
    if (url.pathname === '/start' && request.method === 'POST') {
      if (this.win) return Response.json({ running: true, since: this.win.startedAt });
      await this.begin(Number(url.searchParams.get('slot')) || null, Number(url.searchParams.get('tokyo')) || 1);
      return Response.json({ started: true, until: this.endAt });
    }
    return new Response('not found', { status: 404 });
  }

  async begin(slot, tokyoSlot = 1) {
    const env = this.env, now = Date.now();
    this.win = new Window({ startedAt: now, slot, where: await whereAmI() });
    this.endAt = now + LISTEN_MIN * 60_000;
    const win = this.win;
    this.socks = [];
    if (LISTEN_BINANCE && env.PERP_RELAY && env.PERP_RELAY_SLOT && env.PERP_RELAY_SLOT !== 'off') {
      const relaySock = binancePerpSocket({ relayFetch: (u, i) => env.PERP_RELAY.fetch(u, i), slot: env.PERP_RELAY_SLOT, onEvent: (e) => {
        if (win.onBinance(e) === 'busy' && !win.relay.busyStop) { win.relay.busyStop = new Date().toISOString().slice(11, 19); relaySock.stop(); }
      } });
      this.socks.push(relaySock);
    }
    this.socks.push(hyperliquidSocket({ onEvent: (e) => win.onHyperliquid(e) }));
    // Hyperliquid through the Tokyo twin (a WebSocket to that object: Cloudflare's network all the way).
    const tokyo = env.LISTENER.get(env.LISTENER.idFromName(tokyoName(tokyoSlot)), { locationHint: TOKYO_HINT });
    this.socks.push(new Socket({ name: 'hyperliquid via Tokyo', url: 'https://listener/hlrelay', fetchFn: (u, i) => tokyo.fetch(u, i), silentMs: 15_000,
      onText(text, at) { let m; try { m = JSON.parse(text); } catch { return; } win.onTokyo(m, at); } }));
    for (const s of this.socks) s.start();
    let lastHop = 0, lastPropr = 0;
    this.timer = setInterval(() => {
      const t = Date.now();
      for (const s of this.socks) s.watch(t);
      if (env.PERP_RELAY && t - lastHop >= HOP_EVERY_MS) {
        lastHop = t;
        const t0 = Date.now();
        env.PERP_RELAY.fetch(`https://dts-probe/hop?slot=${encodeURIComponent(env.PERP_RELAY_SLOT)}`)
          .then(async (r) => { await r.arrayBuffer(); if (r.ok) win.hop.push(Date.now() - t0); }).catch(() => {});
      }
      if (t - lastPropr >= PROPR_EVERY_MS) {
        lastPropr = t;
        proprPings(env, { n: 1 }).then((p) => { if (p?.propr?.best != null) win.propr.push(p.propr.best); }).catch(() => {});
      }
    }, 100);
    await this.ctx.storage.setAlarm(this.endAt);
  }

  // The Tokyo twin: Hyperliquid's best bid/ask, opened HERE (Tokyo), each forwarded with our Tokyo arrival time, for as
  // long as the Amsterdam listener keeps the socket open (it closes it at the end of its window). Read-only.
  async hlRelay() {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const where = await whereAmI();
    const send = (o) => { try { server.send(JSON.stringify(o)); } catch { /* closed */ } };
    send({ k: 'hello', where });
    const hl = hyperliquidSocket({ onEvent: (e) => { if (e.kind === 'hlBbo') send({ k: 'hb', t: e.exchTs, at: e.at, bid: e.bid, ask: e.ask }); } });
    hl.start();
    const tick = setInterval(() => hl.watch(Date.now()), 1000);
    const stop = () => { clearInterval(tick); hl.stop(); };
    server.addEventListener('close', stop); server.addEventListener('error', stop);
    setTimeout(() => { stop(); try { server.close(1000, 'window over'); } catch { /* closed */ } }, (LISTEN_MIN + 2) * 60_000);   // never forgotten open
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() { await this.finish(); }

  async finish() {
    const win = this.win;
    if (this.timer) clearInterval(this.timer);
    for (const s of this.socks || []) s.stop();
    this.win = null; this.socks = []; this.timer = null;
    if (!win || !this.env.ARCHIVE) return;
    const s = win.summary(), iso = new Date(s.startedAt).toISOString(), day = iso.slice(0, 10), hhmm = iso.slice(11, 16).replace(':', '');
    const text = `${describeWindow(s)}\n\n${JSON.stringify(s)}\n`;
    const meta = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } };
    await Promise.all([
      this.env.ARCHIVE.put(`${OUT_PREFIX}latest.txt`, text, meta),
      this.env.ARCHIVE.put(`${OUT_PREFIX}${day}/${hhmm}.txt`, text, meta),
      gzip(win.raw.join('\n')).then((b) => this.env.ARCHIVE.put(`${RAW_PREFIX}${day}/${hhmm}.csv.gz`, b, { httpMetadata: { contentType: 'text/csv', contentEncoding: 'gzip' } })),
    ]).catch((e) => console.log(JSON.stringify({ event: 'amslead.save_failed', error: String(e?.message || e).slice(0, 200) })));
    console.log(JSON.stringify({ event: 'amslead.window', hop: s.hopRttMs.p50, binAge: s.ages.binTrade.p50, hlAge: s.ages.hlBbo.p50, lead: s.lead.lagMs.p50, events: s.lead.events, hlGap: s.tokyo.gapViaMinusDirect.p50 }));
  }
}
