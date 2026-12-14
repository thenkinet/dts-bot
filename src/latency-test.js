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
//
// Retail mode (PR #68, "/latencytest retail go"): the same cycle sent with a Retail ("interactive") login
// token, where Paradex adds a 300 ms speed bump to every order and cancel (docs: Retail and Pro Orders).
// Each cycle then also sends one IOC BUY at the same far price: it cannot fill and simply expires, which
// times the order type the Retail trend follower would use. Fewer cycles (Paradex's Retail limits are
// 3 orders a second and 30 a minute; going over switches the account to Pro behaviour) and a pause
// between actions. When our orders feed cannot see the account (a separate Retail subaccount), each
// order is read back every pollMs instead.
import { floorToTick, ceilToStep } from './paradex-client.js';
import { measure } from './clock-watch.js';

// PR #214 (Thierry 14 Dec: "a table like Polymarket's"): up to 50 Pro cycles (Pro limit 800/s, so no budget issue),
// min/p50/p95/p99/max per leg, and the one-way legs read on Paradex's own clock:
//   send -> Paradex place stamp    the order's created_at, minus our send time (clock gap taken out)
//   send -> Paradex cancel stamp   the CLOSED update's last_updated_at, minus our cancel time
//   Paradex place -> private WS     our arrival of the first orders-feed update, minus created_at
//   Paradex cancel -> private WS    our arrival of the CLOSED update, minus its last_updated_at
// The clock gap (Paradex minus ours) is measured NTP-style on /system/time before the first cycle and every 10
// cycles (best of 3); its error (half the best round trip, ~3-4 ms) is shown with the table.
export const LATENCY_TEST_MAX_CYCLES = 50;
export const CLOCK_EVERY_CYCLES = 10;
// PR #215 (Thierry 14 Dec: "why is Paradex slow to answer back?"): listenLean = a second, orders-only WebSocket (no book,
// no trades) opened for the test only. The same order events timed on both connections show how much of the ~37 ms
// "Paradex stamp -> our private WS" is our own connection (book frames ahead of ours on one link) and how much is Paradex.
export const RETAIL_TEST_MAX_CYCLES = 5;   // 3 orders a cycle (post-only, cancel, IOC) stays far under 30 a minute
// Our own order signing (JavaScript), measured offline with test/bench-sign.mjs (Node 22, 2026-11-29):
// about 23-27 ms before PR #56, about 4 ms after (fast Pedersen tables, constant parts hashed once).
// Cloudflare's clock stands still during computation, so the timings below leave it out: add it.
export const SIGN_MS_OFFLINE = 4;
const OPEN = new Set(['OPEN']);

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const r1 = (x) => Math.round(x * 10) / 10;
export const legStats = (a) => ({ n: a.length, min: a.length ? Math.min(...a) : null, p50: pct(a, 0.5), p95: pct(a, 0.95), p99: pct(a, 0.99), max: a.length ? Math.max(...a) : null });
const stampOf = (x) => { const v = Number(x); return Number.isFinite(v) && v > 1e12 ? v : null; };   // a ms stamp, or null

// Waits for an update on our orders feed that matches. listen(fn) registers fn(order, at) and returns
// a function that unregisters it. Resolves with { at: arrival time, o: the update }, or null after timeoutMs.
function waitFor(listen, match, { timeoutMs, setTimer }) {
  return new Promise((resolve) => {
    let done = false, off = () => {};
    const finish = (v) => { if (!done) { done = true; off(); resolve(v); } };
    off = listen((o, at) => { if (match(o)) finish({ at, o }); });
    setTimer(() => finish(null), timeoutMs);
  });
}

// Reads an order back every pollMs until match(order) or timeoutMs; resolves with { at, o }, or null.
async function pollFor(px, id, match, { pollMs, timeoutMs, now, sleep }) {
  const end = now() + timeoutMs;
  while (now() < end) {
    try { const o = await px.getOrder(id); if (match(o)) return { at: now(), o }; } catch { /* not visible yet */ }
    await sleep(pollMs);
  }
  return null;
}

// px: the Paradex client (with keys). listen: see waitFor, or null when our orders feed is off (then
// only the REST legs are timed, unless pollMs is set: then each order is read back every pollMs).
// maxSize: the size limit (MAX_POSITION); the test refuses above it.
// stop: optional async check before each order; a truthy answer (e.g. the bot was halted) ends the test.
// retail: label and limits of Retail mode (px must hold an interactive token); ioc: also time an IOC that
// cannot fill; spacingMs: pause before each cancel and IOC (Retail: 3 orders a second at most).
export async function runLatencyTest({ px, market, cycles = 5, listen, maxSize, stop = async () => null, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), setTimer = (f, ms) => setTimeout(f, ms), timeoutMs = 5000, gapMs = 1000,
  retail = false, ioc = false, spacingMs = 0, pollMs = null, account = null, serverTime = null, listenLean = null }) {
  const n = Math.max(1, Math.min(retail ? RETAIL_TEST_MAX_CYCLES : LATENCY_TEST_MAX_CYCLES, Math.floor(Number(cycles) || 5)));
  const poll = !listen && pollMs > 0 && px.getOrder ? (id, match) => pollFor(px, id, match, { pollMs, timeoutMs, now, sleep }) : null;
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
  if (retail) px.headerLog = {};   // PR #71: keep Paradex's reply headers (any rate-limit counters?)
  const legs = { placeAck: [], placeSeen: [], placeResting: [], cancelAck: [], cancelGone: [], iocAck: [], iocDone: [],
    placeStamp: [], cancelStamp: [], stampToSeen: [], cancelStampToGone: [],
    leanSeen: [], leanGone: [], stampToLean: [], cancelStampToLean: [], leanAheadPlace: [], leanAheadCancel: [] };
  // PR #214: Paradex clock minus ours (serverTime: async () => Paradex's /system/time in ms). Null = one-way legs skipped.
  let clock = null; const clocks = [];
  const reclock = async () => {
    if (!serverTime) return;
    const m = await measure(serverTime, now).catch(() => null);
    if (m) { clock = m; clocks.push(m); }
  };
  const open = new Map();    // id -> clientId, orders not yet confirmed closed
  const errors = [];
  const watch = listen ? (match) => waitFor(listen, match, { timeoutMs, setTimer }) : () => Promise.resolve(null);
  const lean = listenLean && listen && !poll ? (match) => waitFor(listenLean, match, { timeoutMs, setTimer }) : () => Promise.resolve(null);
  try {
    for (let i = 0; i < n; i++) {
      const why = await stop();
      if (why) { errors.push(`stopped before cycle ${i + 1}: ${why}`); break; }
      if (i % CLOCK_EVERY_CYCLES === 0) await reclock();
      const off = clock ? clock.offsetMs : null;   // venue stamp - off = the same moment on our clock
      const clientId = `dts-lat-${now()}-${i}`;
      const isMine = (o) => o?.client_id === clientId;
      const seen = watch((o) => isMine(o));
      const resting = watch((o) => isMine(o) && OPEN.has(o.status));
      const leanSeenP = lean((o) => isMine(o));
      const t0 = now();
      let r;
      try {
        r = await px.placeOrder({ market, side: 'BUY', type: 'LIMIT', size, price, instruction: 'POST_ONLY', clientId });
      } catch (e) { errors.push(`place ${i + 1}: ${String(e.message || e).slice(0, 100)}`); break; }
      const tAck = now();
      open.set(r.id, clientId);
      legs.placeAck.push(tAck - t0);
      const [wSeen, wResting, wLean] = poll
        ? [await poll(r.id, (o) => Boolean(o?.status)), await poll(r.id, (o) => OPEN.has(o?.status)), null]
        : await Promise.all([seen, resting, leanSeenP]);
      const tSeen = wSeen?.at ?? null, tResting = wResting?.at ?? null;
      if (tSeen != null) legs.placeSeen.push(tSeen - t0);
      if (tResting != null) legs.placeResting.push(tResting - t0);
      const created = stampOf(r.created_at) ?? stampOf(wSeen?.o?.created_at);
      if (off != null && created != null) {
        legs.placeStamp.push(r1(created - off - t0));
        if (tSeen != null && !poll) legs.stampToSeen.push(r1(tSeen - (created - off)));
        if (wLean) legs.stampToLean.push(r1(wLean.at - (created - off)));
      }
      if (wLean) {
        legs.leanSeen.push(wLean.at - t0);
        if (tSeen != null) legs.leanAheadPlace.push(tSeen - wLean.at);   // > 0: the lean connection had it first
      }

      if (spacingMs) await sleep(spacingMs);
      const gone = watch((o) => (o?.id === r.id || isMine(o)) && o.status === 'CLOSED');
      const leanGoneP = lean((o) => (o?.id === r.id || isMine(o)) && o.status === 'CLOSED');
      const c0 = now();
      try { await px.cancelOrder(r.id); } catch (e) { errors.push(`cancel ${i + 1}: ${String(e.message || e).slice(0, 100)}`); }
      legs.cancelAck.push(now() - c0);
      const [wGone, wLeanGone] = poll ? [await poll(r.id, (o) => o?.status === 'CLOSED'), null] : await Promise.all([gone, leanGoneP]);
      const tGone = wGone?.at ?? null;
      if (tGone != null) { legs.cancelGone.push(tGone - c0); open.delete(r.id); }
      const closedAt = stampOf(wGone?.o?.last_updated_at);
      if (off != null && closedAt != null) {
        legs.cancelStamp.push(r1(closedAt - off - c0));
        if (!poll && tGone != null) legs.cancelStampToGone.push(r1(tGone - (closedAt - off)));
        if (wLeanGone) legs.cancelStampToLean.push(r1(wLeanGone.at - (closedAt - off)));
      }
      if (wLeanGone) {
        legs.leanGone.push(wLeanGone.at - c0);
        if (tGone != null) legs.leanAheadCancel.push(tGone - wLeanGone.at);
      }

      // Retail: one IOC BUY at the same far price. It cannot fill; Paradex closes it at once (after the bump).
      if (ioc) {
        if (spacingMs) await sleep(spacingMs);
        const iocId = `dts-ioc-${now()}-${i}`;
        const done = watch((o) => o?.client_id === iocId && o.status === 'CLOSED');
        const i0 = now();
        let ri;
        try {
          ri = await px.placeOrder({ market, side: 'BUY', type: 'LIMIT', size, price, instruction: 'IOC', clientId: iocId });
        } catch (e) { errors.push(`IOC ${i + 1}: ${String(e.message || e).slice(0, 100)}`); break; }
        legs.iocAck.push(now() - i0);
        open.set(ri.id, iocId);
        const tDone = (poll ? await poll(ri.id, (o) => o?.status === 'CLOSED') : await done)?.at ?? null;
        if (tDone != null) { legs.iocDone.push(tDone - i0); open.delete(ri.id); }
      }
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
  const stats = Object.fromEntries(Object.entries(legs).map(([k, a]) => [k, legStats(a)]));
  const clockGap = clocks.length ? { n: clocks.length, offsetMs: pct(clocks.map((c) => c.offsetMs), 0.5), errMs: Math.max(...clocks.map((c) => c.errMs)),
    spreadMs: r1(Math.max(...clocks.map((c) => c.offsetMs)) - Math.min(...clocks.map((c) => c.offsetMs))) } : null;
  const headers = retail && px.headerLog ? px.headerLog : null;
  if (retail) px.headerLog = null;
  return { cycles: legs.placeAck.length, asked: n, size, price, feed: Boolean(listen), polled: Boolean(poll), retail, ioc, account, stats, clockGap, errors, leftOpen: [...open.keys()], headers, legs };
}

// PR #71: Paradex documents no way to read Retail rate-limit usage (3/s, 30/min, 500/h, 2,000/day per Paradex support). These
// lines show whether its replies carry limit-like headers anyway. Values only for limit-like names.
export const LIMIT_HEADER = /rate|limit|remaining|quota|bucket|retry|throttl|weight|usage|reset|credit/i;
const NEVER_SHOW = /cookie|authorization|token|signature/i;
export function describeHeaders(log) {
  const kinds = Object.keys(log || {});
  if (!kinds.length) return [];
  const order = (k) => (k.startsWith('POST /orders') ? 0 : k.startsWith('DELETE') ? 1 : 2);
  const out = ['Paradex reply headers (looking for a rate-limit counter):'];
  let found = 0;
  for (const k of kinds.sort((a, b) => order(a) - order(b) || a.localeCompare(b))) {
    const { status, headers = {} } = log[k];
    const names = Object.keys(headers).filter((h) => !NEVER_SHOW.test(h)).sort();
    const lim = names.filter((h) => LIMIT_HEADER.test(h));
    found += lim.length;
    out.push(lim.length
      ? `• ${k} (HTTP ${status}): ${lim.map((h) => `${h} = ${String(headers[h]).slice(0, 60)}`).join(', ')}`
      : `• ${k} (HTTP ${status}): none. Seen: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ` +${names.length - 12}` : ''}`);
  }
  out.push(found
    ? 'Limit-like headers found: send me this message and I will check what they count (orders, cancels, batches).'
    : 'No rate-limit headers: Retail usage can\'t be read from Paradex\'s replies. Remaining ways: Paradex support, or a limit probe on a separate Retail subaccount.');
  return out;
}

// The answer in Telegram.
export function describeLatencyTest(r) {
  if (r.refused) return `Latency test refused: ${r.refused}`;
  const f = (x) => (x == null ? '-' : String(Math.round(x)));
  const W = 31;
  const row = (label, s) => (s ? `${label.padEnd(W)}${String(s.n).padStart(4)}${[s.min, s.p50, s.p95, s.p99, s.max].map((x) => f(x).padStart(6)).join('')}` : null);
  const st = r.stats || {};
  const oneWay = [
    row('send -> Paradex place stamp *', st.placeStamp),
    row('send -> Paradex cancel stamp *', st.cancelStamp),
    row('Paradex place -> private WS *', st.stampToSeen),
    row('Paradex cancel -> private WS *', st.cancelStampToGone),
    row('Paradex place -> lean WS *', st.stampToLean),
    row('Paradex cancel -> lean WS *', st.cancelStampToLean),
  ].filter((x, i) => x && [st.placeStamp, st.cancelStamp, st.stampToSeen, st.cancelStampToGone, st.stampToLean, st.cancelStampToLean][i]?.n);
  const lines = [
    `${r.retail ? 'RETAIL latency test (interactive token, 300 ms speed bump expected)' : 'Latency test'}: ${r.cycles}/${r.asked} cycles, post-only BUY ${r.size} @ ${r.price} (10% below, cannot fill)${r.account ? `, ${r.account}` : ''}`,
    `${'ms'.padEnd(W)}${'n'.padStart(4)}${['min', 'p50', 'p95', 'p99', 'max'].map((x) => x.padStart(6)).join('')}`,
    row('POST /orders round trip (ack)', st.placeAck),
    row('place -> seen on private WS', st.placeSeen),
    row('place -> resting', st.placeResting),
    row('DELETE /orders round trip (ack)', st.cancelAck),
    row('cancel -> gone on private WS', st.cancelGone),
    ...(st.leanSeen?.n ? [row('place -> seen on lean WS', st.leanSeen), row('cancel -> gone on lean WS', st.leanGone)] : []),
    ...(r.ioc ? [row('IOC -> ack', st.iocAck), row('IOC -> closed', st.iocDone)] : []),
    ...oneWay,
  ].filter(Boolean);
  if (st.leanAheadPlace?.n) {
    lines.push(row('lean WS ahead of main (place)', st.leanAheadPlace), row('lean WS ahead of main (cancel)', st.leanAheadCancel));
    lines.push('Lean WS = a second connection with our orders only (no book, no trades), open for this test. "Ahead" > 0: it got the same update first.');
  }
  if (oneWay.length && r.clockGap) lines.push(`* one-way, on Paradex's clock: Paradex runs ${f(r.clockGap.offsetMs)} ms ahead of ours (measured ${r.clockGap.n}x, error about ±${f(r.clockGap.errMs)} ms, moved ${f(r.clockGap.spreadMs)} ms during the test).`);
  lines.push(`Not included: our order signing, ~${SIGN_MS_OFFLINE} ms per order (measured offline; Cloudflare's clock doesn't count computation).`);
  if (r.retail) {
    const rest = r.stats.placeResting?.p50;
    lines.push(rest == null ? 'Speed bump: not measured (no resting time).'
      : rest >= 250 ? `Speed bump visible: the order rested after ~${Math.round(rest)} ms (Pro: ~46 ms, 2026-11-29).`
        : `No speed bump seen: the order rested after ~${Math.round(rest)} ms. Check that Paradex classed it as Retail.`);
    if (r.ioc) lines.push('IOC: sent 10% below the bid, so it cannot fill; "closed" = Paradex expired it.');
    lines.push(...describeHeaders(r.headers));
  }
  if (r.polled) lines.push('Seen, resting and gone are read back over REST every few ms (our orders feed cannot see this account): about ±10 ms.');
  else if (!r.feed) lines.push('Our orders feed is off: only the REST legs are timed.');
  if (r.errors.length) lines.push(`Errors: ${r.errors.join('; ')}`);
  lines.push(r.leftOpen.length ? `⚠️ STILL OPEN: ${r.leftOpen.join(', ')}. Run /killall.` : 'All test orders are cancelled and confirmed closed.');
  return lines.join('\n');
}
