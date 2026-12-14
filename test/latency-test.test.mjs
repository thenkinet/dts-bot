// The latency test with real orders (src/latency-test.js) against a fake Paradex: timings per leg,
// refusals, clean-up of anything left open, and the Engine's and Telegram's safety refusals.
// Nothing here reaches Paradex.
import assert from 'node:assert/strict';
import { runLatencyTest, describeLatencyTest, describeHeaders, LATENCY_TEST_MAX_CYCLES, RETAIL_TEST_MAX_CYCLES } from '../src/latency-test.js';
import { Paradex } from '../src/paradex-client.js';
import { Feed } from '../src/feed.js';
const { default: worker, Engine } = await import('../src/worker.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A fake clock: every call to the fake exchange moves time on; feed updates arrive at set delays.
function fakeVenue({ ackMs = 20, seenMs = 30, restMs = 35, cancelAckMs = 15, goneMs = 25, feed = true, cancelLost = 0, minNotional = '10', ahead = null, placeOneWay = 6, cancelOneWay = 5, leanSeenMs = null, leanGoneMs = null } = {}) {
  let clock = 1_796_000_000_000;
  const listeners = new Set();
  const leanListeners = new Set();   // PR #215: the orders-only connection
  const emitLean = (o, at) => { for (const fn of [...leanListeners]) fn(o, at); };
  const orders = new Map();
  const log = [];
  const timers = [];
  const emit = (o, at) => { for (const fn of [...listeners]) fn(o, at); };
  const later = (ms, fn) => timers.push({ at: clock + ms, fn });
  const run = () => { timers.sort((a, b) => a.at - b.at); while (timers.length) { const x = timers.shift(); x.fn(); } };
  let n = 0, lost = cancelLost;
  const px = {
    market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: minNotional }),
    bestPrices: async () => ({ bid: '90000', ask: '90001' }),
    placeOrder: async (o) => {
      log.push(['place', o]);
      const id = `o${++n}`, t0 = clock;
      const created_at = ahead == null ? undefined : t0 + placeOneWay + ahead;   // Paradex's clock runs `ahead` ms ahead of ours
      orders.set(id, { id, client_id: o.clientId, status: 'NEW', created_at });
      if (feed) {
        later(seenMs, () => emit({ id, client_id: o.clientId, status: 'NEW', created_at }, t0 + seenMs));
        if (leanSeenMs != null) later(leanSeenMs, () => emitLean({ id, client_id: o.clientId, status: 'NEW', created_at }, t0 + leanSeenMs));
        later(restMs, () => { orders.get(id).status = 'OPEN'; emit({ id, client_id: o.clientId, status: 'OPEN', created_at }, t0 + restMs); });
      }
      clock += ackMs; queueMicrotask(run);
      return { id, created_at };
    },
    cancelOrder: async (id) => {
      log.push(['cancel', id]);
      const t0 = clock; clock += cancelAckMs;
      if (lost > 0) { lost--; queueMicrotask(run); return {}; }                 // Paradex answered, but the order stays open
      const o = orders.get(id); o.status = 'CLOSED';
      if (ahead != null) o.last_updated_at = t0 + cancelOneWay + ahead;
      if (feed) {
        later(goneMs - cancelAckMs, () => emit({ id, client_id: o.client_id, status: 'CLOSED', last_updated_at: o.last_updated_at }, t0 + goneMs));
        if (leanGoneMs != null) later(leanGoneMs - cancelAckMs, () => emitLean({ id, client_id: o.client_id, status: 'CLOSED', last_updated_at: o.last_updated_at }, t0 + leanGoneMs));
        queueMicrotask(run);
      }
      return {};
    },
    ensureLogin: async () => { log.push(['login']); },
    getOrder: async (id) => { log.push(['get', id]); return orders.get(id); },
  };
  const listen = feed ? (fn) => { listeners.add(fn); return () => listeners.delete(fn); } : null;
  const serverTime = ahead == null ? null : async () => clock + ahead;
  const listenLean = (fn) => { leanListeners.add(fn); return () => leanListeners.delete(fn); };
  return { px, listen, listenLean, leanListeners, log, orders, listeners, serverTime, now: () => clock, sleep: async () => {}, setTimer: (f, ms) => later(ms, f) };
}

await t('Latency test: each cycle places a post-only BUY 10% below, times every leg, cancels it before the next', async () => {
  const v = fakeVenue();
  const r = await runLatencyTest({ px: v.px, market: 'BTC-USD-PERP', cycles: 3, listen: v.listen, maxSize: '0.0004', now: v.now, sleep: v.sleep, setTimer: v.setTimer });
  assert.equal(r.cycles, 3);
  assert.equal(r.price, '81000');
  assert.ok(Number(r.size) * 81000 >= 10, 'at least the minimum order');
  assert.deepEqual(r.stats.placeAck, { n: 3, min: 20, p50: 20, p95: 20, p99: 20, max: 20 });
  assert.deepEqual(r.stats.placeSeen, { n: 3, min: 30, p50: 30, p95: 30, p99: 30, max: 30 });
  assert.deepEqual(r.stats.placeResting, { n: 3, min: 35, p50: 35, p95: 35, p99: 35, max: 35 });
  assert.deepEqual(r.stats.cancelAck, { n: 3, min: 15, p50: 15, p95: 15, p99: 15, max: 15 });
  assert.deepEqual(r.stats.cancelGone, { n: 3, min: 25, p50: 25, p95: 25, p99: 25, max: 25 });
  assert.deepEqual(r.leftOpen, []);
  const places = v.log.filter(([k]) => k === 'place').map(([, o]) => o);
  for (const o of places) assert.deepEqual({ side: o.side, type: o.type, instruction: o.instruction, price: o.price }, { side: 'BUY', type: 'LIMIT', instruction: 'POST_ONLY', price: '81000' });
  assert.deepEqual(v.log.map(([k]) => k), ['login', 'place', 'cancel', 'place', 'cancel', 'place', 'cancel'], 'one order at a time');
  assert.equal(v.listeners.size, 0, 'no listener left behind');
  const text = describeLatencyTest(r);
  assert.match(text, /place -> resting\s+3\s+35\s+35\s+35\s+35\s+35/);
  assert.equal(r.stats.placeStamp.n, 0, 'no server time: no one-way legs');
  assert.ok(!/Paradex's clock/.test(text));
  assert.match(text, /All test orders are cancelled and confirmed closed/);
  assert.match(text, /Not included: our order signing, ~\d+ ms per order/);
});

await t('PR #214: one-way legs on Paradex\'s clock: send -> stamp and stamp -> private WS, clock gap taken out', async () => {
  // Paradex's clock 50 ms ahead of ours; order stamped 6 ms after we sent it, seen on our feed 30 ms after sending
  // (so 24 ms after the stamp); cancel stamped 5 ms after sending, seen gone 25 ms after (20 ms after the stamp).
  const v = fakeVenue({ ahead: 50 });
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 12, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer, serverTime: v.serverTime });
  assert.deepEqual(r.stats.placeStamp, { n: 12, min: 6, p50: 6, p95: 6, p99: 6, max: 6 });
  assert.deepEqual(r.stats.cancelStamp, { n: 12, min: 5, p50: 5, p95: 5, p99: 5, max: 5 });
  assert.deepEqual(r.stats.stampToSeen, { n: 12, min: 24, p50: 24, p95: 24, p99: 24, max: 24 });
  assert.deepEqual(r.stats.cancelStampToGone, { n: 12, min: 20, p50: 20, p95: 20, p99: 20, max: 20 });
  assert.deepEqual(r.clockGap, { n: 2, offsetMs: 50, errMs: 0, spreadMs: 0 }, 'measured before cycle 1 and cycle 11');
  assert.equal(r.legs.placeAck.length, 12, 'every single timing kept for the archive');
  const text = describeLatencyTest(r);
  assert.match(text, /send -> Paradex place stamp \*\s+12\s+6\s+6\s+6\s+6\s+6/);
  assert.match(text, /Paradex cancel -> private WS \*\s+12\s+20/);
  assert.match(text, /Paradex runs 50 ms ahead of ours \(measured 2x/);
  // A failing server-time call: the test still runs, without the one-way legs.
  const w = fakeVenue({ ahead: 50 });
  const r2 = await runLatencyTest({ px: w.px, market: 'M', cycles: 2, listen: w.listen, now: w.now, sleep: w.sleep, setTimer: w.setTimer, serverTime: async () => { throw new Error('down'); } });
  assert.equal(r2.cycles, 2); assert.equal(r2.stats.placeStamp.n, 0); assert.equal(r2.clockGap, null);
});

await t('PR #215: a lean orders-only connection: the same events timed on both, and how far ahead the lean one is', async () => {
  // Main feed: seen 30 ms after sending, gone 25 ms after the cancel. Lean: 21 and 18 ms. Paradex 50 ms ahead.
  const v = fakeVenue({ ahead: 50, leanSeenMs: 21, leanGoneMs: 18 });
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 4, listen: v.listen, listenLean: v.listenLean, now: v.now, sleep: v.sleep, setTimer: v.setTimer, serverTime: v.serverTime });
  assert.equal(r.stats.leanSeen.p50, 21); assert.equal(r.stats.leanGone.p50, 18);
  assert.equal(r.stats.stampToLean.p50, 15, '21 - 6 (stamped 6 ms after sending)');
  assert.equal(r.stats.cancelStampToLean.p50, 13, '18 - 5');
  assert.deepEqual([r.stats.leanAheadPlace.n, r.stats.leanAheadPlace.p50, r.stats.leanAheadCancel.p50], [4, 9, 7]);
  assert.equal(v.leanListeners.size, 0, 'no lean listener left behind');
  const text = describeLatencyTest(r);
  assert.match(text, /place -> seen on lean WS\s+4\s+21/);
  assert.match(text, /lean WS ahead of main \(place\)\s+4\s+9/);
  assert.match(text, /Lean WS = a second connection with our orders only/);
  // Without the lean connection: none of these rows.
  const w = fakeVenue({ ahead: 50 });
  const r2 = await runLatencyTest({ px: w.px, market: 'M', cycles: 2, listen: w.listen, now: w.now, sleep: w.sleep, setTimer: w.setTimer, serverTime: w.serverTime });
  assert.equal(r2.stats.leanSeen.n, 0); assert.ok(!/lean WS/.test(describeLatencyTest(r2)));
  // A lean connection that never delivers: the test still ends, main legs complete.
  const x = fakeVenue({ ahead: 50 });
  const r3 = await runLatencyTest({ px: x.px, market: 'M', cycles: 2, listen: x.listen, listenLean: x.listenLean, now: x.now, sleep: x.sleep, setTimer: x.setTimer, serverTime: x.serverTime, timeoutMs: 100 });
  assert.equal(r3.stats.placeSeen.n, 2); assert.equal(r3.stats.leanSeen.n, 0); assert.deepEqual(r3.leftOpen, []);
});

await t('PR #215: leanSocket subscribes to our orders channel only, passes orders on, gives up if Paradex never confirms', async () => {
  const { leanSocket } = await import('../src/engine-routes.js');
  const made = [];
  const fakeSocket = (confirm) => (opts) => {
    const s = { opts, stats: {}, started: false, stopped: false, start() { this.started = true; if (confirm) this.stats.subs = { [opts.only[0]]: 'ok' }; }, stop() { this.stopped = true; } };
    made.push(s); return s;
  };
  const px = { ensureLogin: async () => {}, jwt: 'j' };
  const ok = await leanSocket({ PARADEX_ENV: 'prod' }, px, 'BTC-USD-PERP', { socket: fakeSocket(true), sleep: async () => {} });
  assert.deepEqual(made[0].opts.only, ['orders.BTC-USD-PERP']);
  assert.equal(await made[0].opts.getJwt(), 'j');
  const got = []; const off = ok.listen((o, at) => got.push([o.id, at]));
  made[0].opts.onData('orders', { id: 'a' }, 7); made[0].opts.onData('fills', { id: 'b' }, 8);
  assert.deepEqual(got, [['a', 7]], 'orders only'); off();
  ok.stop(); assert.equal(made[0].stopped, true);
  const no = await leanSocket({}, px, 'M', { socket: fakeSocket(false), sleep: async () => {}, waitMs: 200 });
  assert.equal(no.listen, null); assert.equal(made[1].stopped, true, 'an unconfirmed connection is closed');
});

await t('Latency test: at most 50 cycles; refuses an empty book and a size above MAX_POSITION', async () => {
  const v = fakeVenue();
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 50, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer });
  assert.equal(r.cycles, LATENCY_TEST_MAX_CYCLES);
  const big = fakeVenue({ minNotional: '100' });
  const r2 = await runLatencyTest({ px: big.px, market: 'M', listen: big.listen, maxSize: '0.0004', now: big.now, sleep: big.sleep, setTimer: big.setTimer });
  assert.match(r2.refused, /above MAX_POSITION 0.0004/);
  assert.equal(big.log.length, 0, 'nothing placed');
  const empty = fakeVenue(); empty.px.bestPrices = async () => ({});
  assert.match((await runLatencyTest({ px: empty.px, market: 'M', listen: empty.listen })).refused, /empty/);
});

await t('Latency test: an order never seen closed is cancelled again and read back at the end', async () => {
  const v = fakeVenue({ cancelLost: 1 });
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 2, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer, timeoutMs: 100 });
  assert.equal(r.stats.cancelGone.n, 1, 'the first cancel was lost');
  assert.deepEqual(r.leftOpen, [], 'clean-up closed it');
  assert.ok(v.log.some(([k, id]) => k === 'get' && id === 'o1'));
  assert.equal(v.orders.get('o1').status, 'CLOSED');
});

await t('Latency test: an order still open after clean-up is reported, with /killall', async () => {
  const v = fakeVenue({ cancelLost: 9 });
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 1, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer, timeoutMs: 100 });
  assert.deepEqual(r.leftOpen, ['o1']);
  assert.match(describeLatencyTest(r), /STILL OPEN: o1\. Run \/killall/);
});

await t('Latency test: a halt between cycles stops it; a failed order stops it; no feed = REST legs only', async () => {
  const v = fakeVenue();
  let calls = 0;
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 5, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer, stop: async () => (++calls > 2 ? 'the bot was halted' : null) });
  assert.equal(r.cycles, 2);
  assert.match(r.errors[0], /stopped before cycle 3: the bot was halted/);
  const bad = fakeVenue(); bad.px.placeOrder = async () => { throw new Error('rejected'); };
  const r2 = await runLatencyTest({ px: bad.px, market: 'M', cycles: 3, listen: bad.listen, now: bad.now, sleep: bad.sleep, setTimer: bad.setTimer });
  assert.equal(r2.cycles, 0); assert.match(r2.errors[0], /place 1: rejected/);
  const off = fakeVenue({ feed: false });
  const r3 = await runLatencyTest({ px: off.px, market: 'M', cycles: 2, listen: null, now: off.now, sleep: off.sleep, setTimer: off.setTimer });
  assert.equal(r3.stats.placeAck.n, 2); assert.equal(r3.stats.placeSeen.n, 0);
  assert.deepEqual(r3.leftOpen, [], 'confirmed closed by reading it back');
  assert.match(describeLatencyTest(r3), /only the REST legs are timed/);
});

await t('Retail mode (PR #68): at most 5 cycles, each adds an IOC at the same far price; spaced; the bump is reported', async () => {
  const v = fakeVenue({ restMs: 310, seenMs: 305 });
  const sleeps = [];
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 9, listen: v.listen, now: v.now, sleep: async (ms) => { sleeps.push(ms); }, setTimer: v.setTimer,
    retail: true, ioc: true, spacingMs: 500, gapMs: 3000, account: 'Retail subaccount' });
  assert.equal(r.cycles, RETAIL_TEST_MAX_CYCLES);
  const places = v.log.filter(([k]) => k === 'place').map(([, o]) => o);
  assert.equal(places.length, 2 * RETAIL_TEST_MAX_CYCLES);
  assert.deepEqual(places.map((o) => o.instruction).slice(0, 4), ['POST_ONLY', 'IOC', 'POST_ONLY', 'IOC']);
  for (const o of places) assert.deepEqual([o.side, o.price], ['BUY', '81000'], 'every order 10% below the bid: cannot fill');
  assert.equal(r.stats.iocAck.n, RETAIL_TEST_MAX_CYCLES);
  assert.ok(sleeps.filter((x) => x === 500).length >= 2 * RETAIL_TEST_MAX_CYCLES, 'a pause before each cancel and each IOC');
  assert.deepEqual(r.leftOpen, [], 'IOCs that the venue never reported closed are read back and closed');
  const text = describeLatencyTest(r);
  assert.match(text, /RETAIL latency test \(interactive token, 300 ms speed bump expected\).*Retail subaccount/);
  assert.match(text, /IOC -> ack/); assert.match(text, /Speed bump visible: the order rested after ~310 ms/);
});

await t('PR #71: Retail test keeps Paradex reply headers per call kind and says whether any count the rate limit', async () => {
  // The client keeps private reply headers only while headerLog is set; secrets never shown.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => new Response(JSON.stringify({ id: '1234567890123', status: 'OPEN' }), { status: init.method === 'POST' ? 201 : 200,
    headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '29', 'set-cookie': 'secret=1' } });
  try {
    const px = new Paradex({ env: 'testnet', account: '0x1', privateKey: '0x2', interactive: true });
    px.jwt = 'j'; px.jwtAt = Date.now(); px.chainId = '1';
    await px.getOrder('1234567890123');
    assert.equal(px.headerLog, undefined, 'off unless asked');
    px.headerLog = {};
    await px.getOrder('1234567890123'); await px.cancelOrder('1234567890123');
    assert.deepEqual(Object.keys(px.headerLog).sort(), ['DELETE /orders/{id}', 'GET /orders/{id}']);
    assert.equal(px.headerLog['DELETE /orders/{id}'].headers['x-ratelimit-remaining'], '29');
    const lines = describeHeaders(px.headerLog).join('\n');
    assert.match(lines, /DELETE \/orders\/\{id\} \(HTTP 200\): x-ratelimit-remaining = 29/);
    assert.match(lines, /Limit-like headers found/);
    assert.ok(!lines.includes('secret'), 'cookie values never shown');
  } finally { globalThis.fetch = realFetch; }
  const none = describeHeaders({ 'POST /orders': { status: 201, headers: { date: 'x', 'content-type': 'y', 'cf-ray': 'z' } } }).join('\n');
  assert.match(none, /POST \/orders \(HTTP 201\): none\. Seen: cf-ray, content-type, date/);
  assert.match(none, /No rate-limit headers.*Paradex support/s);
  assert.deepEqual(describeHeaders(null), []);
  // In the run: a Retail test hands px a log, returns it, and turns it off again; a Pro test doesn't.
  const v = fakeVenue({ restMs: 310, seenMs: 305 });
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 1, listen: v.listen, now: v.now, sleep: v.sleep, setTimer: v.setTimer, retail: true, ioc: true });
  assert.deepEqual(r.headers, {}); assert.equal(v.px.headerLog, null);
  const p = fakeVenue();
  const rp = await runLatencyTest({ px: p.px, market: 'M', cycles: 1, listen: p.listen, now: p.now, sleep: p.sleep, setTimer: p.setTimer });
  assert.equal(rp.headers, null); assert.ok(!/reply headers/.test(describeLatencyTest(rp)));
});

await t('Retail mode on a subaccount our feed cannot see: orders are read back over REST', async () => {
  const v = fakeVenue({ feed: false });
  const orig = v.px.placeOrder;
  v.px.placeOrder = async (o) => { const r = await orig(o); const x = v.orders.get(r.id); x.status = o.instruction === 'IOC' ? 'CLOSED' : 'OPEN'; return r; };
  const r = await runLatencyTest({ px: v.px, market: 'M', cycles: 2, listen: null, now: v.now, sleep: v.sleep, setTimer: v.setTimer, retail: true, ioc: true, pollMs: 20 });
  assert.equal(r.polled, true);
  assert.equal(r.stats.placeResting.n, 2); assert.equal(r.stats.cancelGone.n, 2); assert.equal(r.stats.iocDone.n, 2);
  assert.deepEqual(r.leftOpen, []);
  assert.match(describeLatencyTest(r), /read back over REST/);
  assert.match(describeLatencyTest(r), /No speed bump seen/, 'a fake venue with no bump is flagged');
});

await t('Signing an order takes milliseconds in JavaScript; the figure shown is in the right range', async () => {
  const { bench } = await import('./bench-sign.mjs');
  const { SIGN_MS_OFFLINE } = await import('../src/latency-test.js');
  const ms = bench({ n: 5 }).perOrderMs;
  assert.ok(ms > 0 && ms < 500, `${ms} ms`);
  assert.ok(SIGN_MS_OFFLINE > 0);
});

await t('Feed: our order updates reach a listener after our own order list; a broken listener is ignored', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  const got = [];
  const off = f.listenOrders((o, at) => got.push([o.id, at]));
  f.listenOrders(() => { throw new Error('boom'); });
  f.onParadex('orders', { id: 'x', market: 'BTC-USD-PERP', status: 'OPEN', side: 'BUY', price: '1', size: '1', remaining_size: '1' }, 5);
  assert.deepEqual(got, [['x', 5]]);
  off();
  assert.equal(f.orderListeners.size, 1);
});

// ---------- the Engine and Telegram refuse unless everything is safe ----------
function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
}
const control = (halted) => ({ idFromName: () => 'a', get: () => ({ fetch: async () => Response.json({ halted }) }) });
const keys = { PARADEX_ACCOUNT: '0xabc', PARADEX_PRIVATE_KEY: '0xdef' };
const engineEnv = (extra) => ({ PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.0004', CONTROL: control(null), ...keys, ...extra });
const post = (e, body = {}) => e.fetch(new Request('https://engine/latencytest', { method: 'POST', body: JSON.stringify(body) })).then((r) => r.json());
const engineWith = (env, storage = fakeStorage()) => new Engine({ storage, id: { toString: () => 'x' }, waitUntil: () => {} }, env);

await t('Engine /latencytest refuses: off by default, no keys, a signal in flight, already running', async () => {
  assert.match((await post(engineWith(engineEnv({})))).refused, /LATENCY_TEST is not "on"/);
  assert.match((await post(engineWith(engineEnv({ LATENCY_TEST: 'on', PARADEX_ACCOUNT: 'later' })))).refused, /no Paradex keys/);
  assert.match((await post(engineWith(engineEnv({ LATENCY_TEST: 'on' }), fakeStorage({ inflight: { id: 1 } })))).refused, /signal is being executed/);
  assert.match((await post(engineWith(engineEnv({ LATENCY_TEST: 'on' }), fakeStorage({ queue: [{}] })))).refused, /signal is being executed/);
  const e = engineWith(engineEnv({ LATENCY_TEST: 'on' }));
  e._latencyTest = Promise.resolve();
  assert.match((await post(e)).refused, /already running/);
});

// Telegram: "/latencytest" only explains; "/latencytest go" asks the engine.
const sent = [];
const engineCalls = [];
globalThis.fetch = async (url, init = {}) => { sent.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true, result: true }); };

// While paused: only the test's own orders go out; any halt request sent after it starts stops it.
const ctlSeq = (answers) => { let i = 0; return { idFromName: () => 'a', get: () => ({ fetch: async () => Response.json(answers(i++)) }) }; };
const runOn = async (CONTROL, cycles) => {
  const v = fakeVenue({ feed: false });
  const e = engineWith(engineEnv({ LATENCY_TEST: 'on', TELEGRAM_CHAT_ID: '1', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', CONTROL }));
  e.px = () => v.px;
  const r = await post(e, { cycles });
  await e._latencyTest;
  return { r, v };
};

await t('Paused bot: the latency test still runs (its own test orders only) and says so', async () => {
  sent.length = 0;
  const { r, v } = await runOn(ctlSeq(() => ({ halted: { at: 1, by: 'new pause flag (starts paused)' }, lastHaltAt: 0 })), 2);
  assert.equal(r.started, true); assert.equal(r.paused, true);
  assert.deepEqual(v.log.map(([k]) => k).filter((k) => k === 'place' || k === 'cancel'), ['place', 'cancel', 'place', 'cancel']);
  for (const [, o] of v.log.filter(([k]) => k === 'place')) assert.deepEqual([o.instruction, o.side], ['POST_ONLY', 'BUY']);
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /Latency test: 2\/2 cycles/);
});

await t('Paused bot: a /killall sent during the test stops it before the next order', async () => {
  sent.length = 0;
  // read 0 = the start, read 1 = before cycle 1, then a halt request arrives (lastHaltAt moves on).
  const { v } = await runOn(ctlSeq((i) => ({ halted: { at: 1 }, lastHaltAt: i >= 2 ? 999 : 5 })), 3);
  assert.equal(v.log.filter(([k]) => k === 'place').length, 1, 'one test order, then stopped');
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /stopped before cycle 2: a halt \(\/killall\) was sent/);
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /All test orders are cancelled and confirmed closed/);
});

await t('Running bot: a halt during the test stops it too', async () => {
  const { v } = await runOn(ctlSeq((i) => ({ halted: i >= 2 ? { at: 9 } : null, lastHaltAt: 0 })), 3);
  assert.equal(v.log.filter(([k]) => k === 'place').length, 1);
});

await t('Engine /latencytest with retail: a Retail client (subaccount keys when set), IOC legs, at most 5 cycles', async () => {
  sent.length = 0;
  const v = fakeVenue({ feed: false });
  const e = engineWith(engineEnv({ LATENCY_TEST: 'on', TELEGRAM_CHAT_ID: '1', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', CONTROL: ctlSeq(() => ({ halted: { at: 1 }, lastHaltAt: 0 })),
    PARADEX_RETAIL_ACCOUNT: '0xr', PARADEX_RETAIL_PRIVATE_KEY: '0xrk' }));
  let asked = null;
  e.px = () => { throw new Error('the Pro client must not be used'); };
  e.pxRetail = (sub) => { asked = sub; return v.px; };
  const r = await post(e, { cycles: 9, retail: true });
  await e._latencyTest;
  assert.equal(r.retail, true); assert.equal(r.sub, true); assert.equal(r.cycles, 5); assert.equal(asked, true);
  assert.ok(v.log.some(([k, o]) => k === 'place' && o.instruction === 'IOC'));
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /RETAIL latency test.*Retail subaccount/);
  // No subaccount keys: the main account, with a Retail token
  const { Paradex } = await import('../src/paradex-client.js');
  const main = engineWith(engineEnv({ LATENCY_TEST: 'on' }));
  const c = main.pxRetail(false);
  assert.ok(c instanceof Paradex); assert.equal(c.interactive, true); assert.equal(c.account, '0xabc');
  const sub = engineWith(engineEnv({ LATENCY_TEST: 'on', PARADEX_RETAIL_ACCOUNT: '0xr', PARADEX_RETAIL_PRIVATE_KEY: '0x5' })).pxRetail(true);
  assert.equal(sub.account, '0xr'); assert.equal(sub.interactive, true);
  assert.equal(main.px().interactive, false, 'the normal client stays Pro');
});

await t('Pause flag: every halt request is counted, even when already paused; the pause itself is unchanged', async () => {
  const { Control } = await import('../src/worker.js');
  const m = new Map();
  const c = new Control({ storage: { get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); }, delete: async (k) => m.delete(k) } }, {});
  const first = await (await c.fetch(new Request('https://control/'))).json();
  assert.ok(first.halted); assert.equal(first.lastHaltAt, 0);
  const h = await (await c.fetch(new Request('https://control/halt?by=telegram'))).json();
  assert.ok(h.lastHaltAt > 0);
  assert.equal(h.halted.at, first.halted.at, 'already paused: same pause');
});

const secretFor = async (admin) => { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dts-telegram-webhook:${admin}`)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join(''); };
const linked = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.0004', MAX_DAILY_LOSS: '10', TELEGRAM_BOT_TOKEN: 'bot1', TELEGRAM_ON: 'on', SIGNAL_SECRET: 's'.repeat(20), ADMIN_TOKEN: 'a'.repeat(20),
  TELEGRAM_CHAT_ID: '111', TELEGRAM_USER_IDS: '222', ...keys,
  ENGINE: { idFromName: () => 'e', get: () => ({ fetch: async (u, init) => { engineCalls.push({ url: String(u), body: init?.body ? JSON.parse(init.body) : null }); return Response.json(String(u).endsWith('/latencytest') ? { started: true, cycles: 7, feed: true } : {}); } }) } };
const lt = () => engineCalls.filter((c) => c.url.endsWith('/latencytest'));
const tg = async (text, from = 222) => worker.fetch(new Request('https://dts-bot.example.workers.dev/telegram', { method: 'POST',
  headers: { 'X-Telegram-Bot-Api-Secret-Token': await secretFor(linked.ADMIN_TOKEN) },
  body: JSON.stringify({ message: { text, chat: { id: 111 }, from: { id: from } } }) }), linked);

await t('Telegram /latencytest explains and runs nothing; "/latencytest go 7" starts it; a stranger is ignored', async () => {
  sent.length = 0; engineCalls.length = 0;
  await tg('/latencytest');
  assert.deepEqual(lt(), [], 'no order without "go"');
  assert.match(sent.find((c) => c.url.endsWith('/sendMessage')).body.text, /REAL orders.*\/latencytest go/s);
  sent.length = 0;
  await tg('/latencytest go 7');
  assert.equal(lt().length, 1);
  assert.deepEqual(lt()[0].body, { cycles: 7, retail: false });
  assert.match(sent.find((c) => c.url.endsWith('/sendMessage')).body.text, /Latency test started: 7 cycles/);
  // PR #68: "/latencytest retail" explains; "/latencytest retail go 4" asks the engine for the Retail version
  sent.length = 0; engineCalls.length = 0;
  await tg('/latencytest retail');
  assert.deepEqual(lt(), []);
  assert.match(sent.find((c) => c.url.endsWith('/sendMessage')).body.text, /RETAIL latency test.*300 ms speed bump.*main account.*\/latencytest retail go/s);
  await tg('/latencytest retail go 4');
  assert.deepEqual(lt()[0].body, { cycles: 4, retail: true });
  engineCalls.length = 0;
  await tg('/latencytest go', 999);
  assert.equal(lt().length, 0, 'only the allowed users');
});

console.log(fails ? `\n${fails} FAILED` : '\nall latency-test tests passed');
process.exit(fails ? 1 : 0);
