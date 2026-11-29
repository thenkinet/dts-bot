// latency-test.js: the full order cycle, timed with real orders. RUN ONLY BY THIERRY, from Telegram
// (/latencytest go). Claude never runs it.
//
// One cycle: place a tiny post-only BUY far below the market (so it cannot fill), see it appear on
// our private orders feed, cancel it, see it leave. Each leg is timed on the engine's clock:
//   place -> ack       the REST answer to the order (Paradex accepted it)
//   place -> seen      the first update on our orders WebSocket for that order (Paradex says it exists)
//   place -> resting   the update saying it is OPEN, i.e. in the book
//   cancel -> ack      the REST answer to the cancel
//   cancel -> gone     the update saying it is CLOSED
// Safety: post-only, minimum size, 10% below the best bid (like /check), one order at a time, every
// order cancelled before the next is placed, and anything left open cancelled and checked at the end.
import { floorToTick, ceilToStep } from './paradex-client.js';

export const LATENCY_TEST_MAX_CYCLES = 10;
// Our own order signing (JavaScript), measured offline with test/bench-sign.mjs (Node 22, 2026-11-29):
// about 23-27 ms before PR #56, about 4 ms after (fast Pedersen tables, constant parts hashed once).
// Cloudflare's clock stands still during computation, so the timings below leave it out: add it.
export const SIGN_MS_OFFLINE = 4;
const OPEN = new Set(['OPEN']);

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

// Waits for an update on our orders feed that matches. listen(fn) registers fn(order, at) and returns
// a function that unregisters it. Resolves with the arrival time, or null after timeoutMs.
function waitFor(listen, match, { timeoutMs, setTimer }) {
  return new Promise((resolve) => {
    let done = false, off = () => {};
    const finish = (v) => { if (!done) { done = true; off(); resolve(v); } };
    off = listen((o, at) => { if (match(o)) finish(at); });
    setTimer(() => finish(null), timeoutMs);
  });
}

// px: the Paradex client (with keys). listen: see waitFor, or null when our orders feed is off (then
// only the REST legs are timed). maxSize: the size limit (MAX_POSITION); the test refuses above it.
// stop: optional async check before each order; a truthy answer (e.g. the bot was halted) ends the test.
export async function runLatencyTest({ px, market, cycles = 5, listen, maxSize, stop = async () => null, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), setTimer = (f, ms) => setTimeout(f, ms), timeoutMs = 5000, gapMs = 1000 }) {
  const n = Math.max(1, Math.min(LATENCY_TEST_MAX_CYCLES, Math.floor(Number(cycles) || 5)));
  const spec = await px.market(market);
  const top = await px.bestPrices(market);
  const anchor = Number(top.bid || top.ask);
  if (!(anchor > 0)) return { refused: 'the order book is empty' };
  const price = floorToTick(anchor * 0.9, spec.price_tick_size);
  const minSize = Number(spec.min_notional || 0) > 0 ? (Number(spec.min_notional) * 1.05) / Number(price) : Number(spec.order_size_increment);
  const size = ceilToStep(Math.max(minSize, Number(spec.order_size_increment)), spec.order_size_increment);
  if (maxSize != null && Number(size) > Number(maxSize)) return { refused: `minimum size ${size} is above MAX_POSITION ${maxSize}` };

  // Log in first, so the first cycle doesn't carry the login's round trips.
  if (px.ensureLogin) await px.ensureLogin();
  const legs = { placeAck: [], placeSeen: [], placeResting: [], cancelAck: [], cancelGone: [] };
  const open = new Map();    // id -> clientId, orders not yet confirmed closed
  const errors = [];
  const watch = listen ? (match) => waitFor(listen, match, { timeoutMs, setTimer }) : () => Promise.resolve(null);
  try {
    for (let i = 0; i < n; i++) {
      const why = await stop();
      if (why) { errors.push(`stopped before cycle ${i + 1}: ${why}`); break; }
      const clientId = `dts-lat-${now()}-${i}`;
      const isMine = (o) => o?.client_id === clientId;
      const seen = watch((o) => isMine(o));
      const resting = watch((o) => isMine(o) && OPEN.has(o.status));
      const t0 = now();
      let r;
      try {
        r = await px.placeOrder({ market, side: 'BUY', type: 'LIMIT', size, price, instruction: 'POST_ONLY', clientId });
      } catch (e) { errors.push(`place ${i + 1}: ${String(e.message || e).slice(0, 100)}`); break; }
      const tAck = now();
      open.set(r.id, clientId);
      legs.placeAck.push(tAck - t0);
      const [tSeen, tResting] = await Promise.all([seen, resting]);
      if (tSeen != null) legs.placeSeen.push(tSeen - t0);
      if (tResting != null) legs.placeResting.push(tResting - t0);

      const gone = watch((o) => (o?.id === r.id || isMine(o)) && o.status === 'CLOSED');
      const c0 = now();
      try { await px.cancelOrder(r.id); } catch (e) { errors.push(`cancel ${i + 1}: ${String(e.message || e).slice(0, 100)}`); }
      legs.cancelAck.push(now() - c0);
      const tGone = await gone;
      if (tGone != null) { legs.cancelGone.push(tGone - c0); open.delete(r.id); }
      if (i < n - 1) await sleep(gapMs);
    }
  } finally {
    // Anything not seen closed: cancel again and read it back.
    for (const id of [...open.keys()]) {
      try {
        const o = await px.getOrder(id);
        if (o?.status !== 'CLOSED') await px.cancelOrder(id);
        const again = await px.getOrder(id);
        if (again?.status === 'CLOSED') open.delete(id);
      } catch (e) { errors.push(`clean-up ${id}: ${String(e.message || e).slice(0, 80)}`); }
    }
  }
  const stats = Object.fromEntries(Object.entries(legs).map(([k, a]) => [k, { n: a.length, p50: pct(a, 0.5), p99: pct(a, 0.99), max: a.length ? Math.max(...a) : null }]));
  return { cycles: legs.placeAck.length, asked: n, size, price, feed: Boolean(listen), stats, errors, leftOpen: [...open.keys()] };
}

// The answer in Telegram.
export function describeLatencyTest(r) {
  if (r.refused) return `Latency test refused: ${r.refused}`;
  const f = (x) => (x == null ? '-' : String(Math.round(x)));
  const row = (label, s) => `${label.padEnd(17)}${[f(s.p50), f(s.p99), f(s.max)].map((x) => x.padStart(6)).join('')}${s.n < r.cycles ? `  (${s.n}/${r.cycles})` : ''}`;
  const lines = [
    `Latency test: ${r.cycles}/${r.asked} cycles, post-only BUY ${r.size} @ ${r.price} (10% below, cannot fill)`,
    `${'ms'.padEnd(17)}${['p50', 'p99', 'max'].map((x) => x.padStart(6)).join('')}`,
    row('place -> ack', r.stats.placeAck),
    row('place -> seen', r.stats.placeSeen),
    row('place -> resting', r.stats.placeResting),
    row('cancel -> ack', r.stats.cancelAck),
    row('cancel -> gone', r.stats.cancelGone),
  ];
  lines.push(`Not included: our order signing, ~${SIGN_MS_OFFLINE} ms per order (measured offline; Cloudflare's clock doesn't count computation).`);
  if (!r.feed) lines.push('Our orders feed is off: only the REST legs are timed.');
  if (r.errors.length) lines.push(`Errors: ${r.errors.join('; ')}`);
  lines.push(r.leftOpen.length ? `⚠️ STILL OPEN: ${r.leftOpen.join(', ')}. Run /killall.` : 'All test orders are cancelled and confirmed closed.');
  return lines.join('\n');
}
