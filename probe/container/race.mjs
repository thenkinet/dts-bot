// PR #203: the Binance perp "race" test. Read-only, time-boxed, off the engine's path.
//
// Question (Thierry, 12 Dec): Binance runs several servers behind fstream.binance.com. If we open 4 connections
// to the same stream and keep the first copy of each update, how much earlier do we get the price, and does it
// make the feed more reliable?
//
// How: for a set time (60 min by default) this opens RACE_SOCKETS connections to the perp best bid/ask stream and
// as many to the perp trade stream, beside (never instead of) the live relay. Each update has Binance's own number
// (u on best bid/ask, a on trades), so the same update can be matched across connections. For each update we note
// when each connection delivered it (this container's monotonic clock, 0.1 ms steps) and how far each one was
// behind the first. Nothing is sent to the engine; the result is a small summary the SmallBox saves to R2.
//
// Safety: it stops itself if the relay gets busy (CPU over RACE_STOP_BUSY_PCT of its share), so the live feed
// always comes first. The connections are public market data only; no key, no account.
import WebSocketLib from 'ws';

export const RACE_SOCKETS = 4;
export const RACE_MINUTES = 60;
export const RACE_MAX_MINUTES = 120;
export const RACE_STOP_BUSY_PCT = 60;     // relay CPU over 60% of its share = stop the test
const DONE_AFTER_MS = 3000;              // an update not seen on every connection 3 s later counts as missing there
const BIN_MS = 0.1, BINS = 2000;         // delay histogram: 0.1 ms steps up to 200 ms, the rest counted above
const KINDS = { bookTicker: { path: '/public/ws/', id: /"u":(\d+)/ }, aggTrade: { path: '/market/ws/', id: /"a":(\d+)/ } };

export const hist = () => ({ bins: new Uint32Array(BINS), over: 0, n: 0, max: 0 });
export function addTo(h, ms) {
  h.n++; if (ms > h.max) h.max = ms;
  const b = Math.floor(ms / BIN_MS);
  if (b >= BINS) h.over++; else h.bins[b]++;
}
// Percentile from the histogram (upper edge of the bin; "over" values report the max).
export function pct(h, q) {
  if (!h.n) return null;
  const want = Math.ceil(q * h.n);
  let seen = 0;
  for (let b = 0; b < BINS; b++) { seen += h.bins[b]; if (seen >= want) return Math.round((b + 1) * BIN_MS * 10) / 10; }
  return Math.round(h.max * 10) / 10;
}
const sum = (h) => ({ n: h.n, p50: pct(h, 0.5), p90: pct(h, 0.9), p99: pct(h, 0.99), p999: pct(h, 0.999), max: Math.round(h.max * 10) / 10 });

// One race. fstream = Binance's base address; busy() = the relay's busy % now (null = unknown).
export function createRace({ fstream, symbol = 'btcusdt', sockets = RACE_SOCKETS, minutes = RACE_MINUTES, busy = () => null,
  cpuPct = () => null, vcpu = 1, where = () => null, WS = WebSocketLib, now = () => performance.now(), wall = () => Date.now() }) {
  const K = sockets;
  const kinds = {};
  const state = { status: 'running', startedAt: wall(), endsAt: wall() + minutes * 60_000, minutes, sockets: K, stopped: null, cpuBefore: cpuPct(), cpuSamples: [] };
  const timers = [];
  for (const [kind, spec] of Object.entries(KINDS)) {
    const k = kinds[kind] = {
      pending: new Map(), updates: 0, complete: 0,
      per: Array.from({ length: K }, () => ({ ip: null, msgs: 0, wins: 0, missing: 0, drops: 0, delay: hist(), ws: null })),
      oneSocket: hist(), bestOf2: hist(), bestOf3: hist(),
    };
    const open = (i) => {
      if (state.status !== 'running') return;
      const ws = new WS(`${fstream}${spec.path}${symbol}@${kind}`, { perMessageDeflate: false });
      k.per[i].ws = ws;
      ws.on('open', () => { k.per[i].ip = ws._socket?.remoteAddress ?? k.per[i].ip; });
      ws.on('message', (data) => {
        const t = now();
        const m = spec.id.exec(String(data));
        if (!m) return;
        const p = k.per[i]; p.msgs++;
        let e = k.pending.get(m[1]);
        if (!e) { e = { first: t, firstAt: t, times: new Array(K).fill(null), seen: 0 }; k.pending.set(m[1], e); k.updates++; }
        if (e.times[i] != null) return;   // a repeat on the same connection: ignored
        e.times[i] = t; e.seen++;
        if (t < e.first) e.first = t;
        if (e.seen === K) finish(k, m[1], e);
      });
      const lost = () => {
        if (k.per[i].ws !== ws) return;
        k.per[i].ws = null; k.per[i].drops++;
        if (state.status === 'running') timers.push(setTimeout(() => open(i), 1000));
      };
      ws.on('close', lost);
      ws.on('error', () => { lost(); try { ws.terminate(); } catch { /* gone */ } });
    };
    for (let i = 0; i < K; i++) open(i);
  }

  function finish(k, id, e) {
    k.pending.delete(id); k.complete++;
    const got = [];
    e.times.forEach((t, i) => {
      if (t == null) { k.per[i].missing++; return; }
      const d = t - e.first;
      addTo(k.per[i].delay, d); addTo(k.oneSocket, d); got.push(t);
      if (d === 0) k.per[i].wins++;
    });
    // Best of the first 2 (and 3) connections only: is 2 enough?
    const best = (n) => { const ts = e.times.slice(0, n).filter((t) => t != null); return ts.length ? Math.min(...ts) - e.first : null; };
    const b2 = best(2), b3 = best(3);
    if (b2 != null) addTo(k.bestOf2, b2);
    if (b3 != null) addTo(k.bestOf3, b3);
  }

  // Every 0.5 s: updates older than 3 s are closed (missing where not seen). Every 10 s: CPU check.
  timers.push(setInterval(() => {
    const t = now();
    for (const k of Object.values(kinds)) for (const [id, e] of k.pending) if (t - e.firstAt > DONE_AFTER_MS) finish(k, id, e);
    if (wall() >= state.endsAt) stop('time up');
  }, 500));
  timers.push(setInterval(() => {
    const c = cpuPct(); if (c != null) state.cpuSamples.push(c);
    const b = busy();
    if (b != null && b > RACE_STOP_BUSY_PCT) stop(`relay busy ${b}% (limit ${RACE_STOP_BUSY_PCT}%)`);
  }, 10_000));
  for (const t of timers) t.unref?.();

  function stop(why = 'stopped') {
    if (state.status !== 'running') return;
    state.status = 'done'; state.stopped = why; state.endedAt = wall();
    for (const t of timers) { clearTimeout(t); clearInterval(t); }
    for (const k of Object.values(kinds)) {
      for (const [id, e] of k.pending) finish(k, id, e);
      for (const p of k.per) { const ws = p.ws; p.ws = null; try { ws?.close(); } catch { /* closed */ } }
    }
  }

  function result() {
    const out = { status: state.status, startedAt: new Date(state.startedAt).toISOString(), endedAt: state.endedAt ? new Date(state.endedAt).toISOString() : null,
      minutesPlanned: state.minutes, stopped: state.stopped, sockets: K, where: where(), kinds: {} };
    const cs = state.cpuSamples;
    out.cpu = { vcpu, beforePctOfCore: state.cpuBefore, duringAvgPctOfCore: cs.length ? Math.round(cs.reduce((a, b) => a + b, 0) / cs.length) : null, duringMaxPctOfCore: cs.length ? Math.max(...cs) : null };
    for (const [kind, k] of Object.entries(kinds)) {
      out.kinds[kind] = {
        updates: k.updates, matched: k.complete,
        // How far one connection alone is behind the fastest of all K (pooled over every connection), in ms.
        oneSocketBehindMs: sum(k.oneSocket), bestOf2BehindMs: sum(k.bestOf2), bestOf3BehindMs: sum(k.bestOf3),
        perSocket: k.per.map((p) => ({ ip: p.ip, msgs: p.msgs, firstPct: k.complete ? Math.round(100 * p.wins / k.complete) : null, missing: p.missing, drops: p.drops, behindMs: sum(p.delay) })),
      };
    }
    return out;
  }

  return { stop, result, get running() { return state.status === 'running'; } };
}

// Plain-words summary for the look-up file.
export function describeRace(r) {
  if (!r) return 'No race test has run yet.';
  const L = [`Binance perp race test: ${r.sockets} connections per stream, ${r.startedAt} to ${r.endedAt ?? 'now'} (${r.status}${r.stopped ? `: ${r.stopped}` : ''}). Relay ${r.where ?? '?'}.`];
  for (const [kind, k] of Object.entries(r.kinds)) {
    const o = k.oneSocketBehindMs;
    L.push(`${kind === 'bookTicker' ? 'Best bid/ask' : 'Trades'}: ${k.matched} updates. One connection alone is behind the fastest of ${r.sockets} by median ${o.p50} ms, p90 ${o.p90}, p99 ${o.p99}, p99.9 ${o.p999}, max ${o.max} ms. Best of 2: p99 ${k.bestOf2BehindMs.p99} ms; best of 3: p99 ${k.bestOf3BehindMs.p99} ms.`);
    k.perSocket.forEach((p, i) => L.push(`  connection ${i + 1} (${p.ip ?? '?'}): first ${p.firstPct}% of the time, missed ${p.missing}, dropped ${p.drops}, behind p50 ${p.behindMs.p50} / p99 ${p.behindMs.p99} ms`));
  }
  L.push(`Relay CPU (% of one core, share ${r.cpu.vcpu}): before ${r.cpu.beforePctOfCore ?? '?'}%, during average ${r.cpu.duringAvgPctOfCore ?? '?'}% (max ${r.cpu.duringMaxPctOfCore ?? '?'}%).`);
  return L.join('\n');
}
