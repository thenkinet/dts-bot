// PR #61: Paradex releases (GET /v1/system/state) and the quiet-market heartbeat. Replay-style: stand-in
// WebSockets (fake-ws.mjs), a fake clock, and a scripted Paradex state. No network, no order.
import assert from 'node:assert/strict';
import { fakeFetch } from './fake-ws.mjs';
import { Observer, h1Config } from '../src/recorder.js';
import { describeFeed } from '../src/reports/feed.js';
import { ParadexState, inReleaseWindow, SETTLE_MS } from '../src/paradex-state.js';
import { WINDOW_ALERT_AFTER_MS } from '../src/health.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

// Sunday 2026-11-29 12:00 UTC: outside the weekday release window, unless a test picks another time.
const SUNDAY_NOON = Date.UTC(2026, 10, 29, 12, 0, 0);
const MONDAY_0420 = Date.UTC(2026, 10, 30, 4, 20, 0);

function clock(start) {
  let now = start; const timers = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => { timers.push({ at: now + ms, fn }); },
    async advance(ms, every, onStep) {
      const end = now + ms;
      while (now < end) {
        now = Math.min(end, now + every);
        for (;;) {
          timers.sort((a, b) => a.at - b.at);
          if (!timers.length || timers[0].at > now) break;
          timers.shift().fn(); await flush();
        }
        onStep(now); await flush();
      }
    },
  };
}

const msg = {
  bbo: () => ({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'bbo.BTC-USD-PERP', data: { bid: '100000', ask: '100001', bid_size: '1', ask_size: '1', last_updated_at: 1 } } }),
  book: (ch) => ({ jsonrpc: '2.0', method: 'subscription', params: { channel: ch, data: { update_type: 's', inserts: [{ side: 'BUY', price: '99999', size: '1' }, { side: 'SELL', price: '100001', size: '1' }], last_updated_at: 1 } } }),
  summary: () => ({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'markets_summary.BTC-USD-PERP', data: { mark_price: '100000', underlying_price: '100000', last_traded_price: '100000', funding_rate: '0', created_at: 1 } } }),
  spot: () => ({ u: 1, s: 'BTCUSDT', b: '100000', B: '1', a: '100002', A: '1' }),
  trade: () => ({ e: 'aggTrade', E: 1, T: 1, s: 'BTCUSDT', p: '100001', q: '0.01', m: false }),
  usdc: () => ({ u: 1, s: 'USDCUSDT', b: '1', B: '1', a: '1', A: '1' }),
  perp: () => ({ e: 'bookTicker', s: 'BTCUSDT', b: '100050', B: '1', a: '100052', A: '1', E: 1, T: 1 }),
};
const retailOf = (s) => s.sent?.some((m) => String(m.params?.channel).includes('interactive'));

// The whole engine feed on stand-ins. state.s is what Paradex's /system/state answers (or an Error).
async function rig({ start = SUNDAY_NOON, withState = true } = {}) {
  const c = clock(start), net = fakeFetch(), relay = fakeFetch(), alerts = [], state = { s: 'ok', reads: 0 };
  const cfg = h1Config({ H1_FEED: 'on', PERP_RELAY_SLOT: 'auto' });
  const o = new Observer(cfg, { fetchFn: net, relayFetch: relay, now: c.now, setTimer: c.setTimer, every: () => 0, stopEvery: () => {},
    onAlert: (x) => alerts.push(x),
    readState: withState ? async () => { state.reads++; if (state.s instanceof Error) throw state.s; return state.s; } : null });
  o.start(); await flush();
  const px = () => net.sockets.findLast((s) => s.url.includes('paradex') && !s.url.includes('/system/time') && !retailOf(s));   // PR #194: not the clock read
  const rt = () => net.sockets.findLast(retailOf);
  // mode: 'live' (book changes), 'still' (only the market summary: a quiet market), 'none' (silent)
  const mode = { paradex: 'live', retail: 'live' };
  const pump = () => {
    if (mode.paradex === 'live') { px()?.emit(msg.bbo()); px()?.emit(msg.book('order_book.BTC-USD-PERP.snapshot@15@50ms')); }
    if (mode.paradex !== 'none') px()?.emit(msg.summary());
    if (mode.retail === 'live') rt()?.emit(msg.book('order_book.BTC-USD-PERP.interactive@15@100ms'));
    if (mode.retail !== 'none') rt()?.emit(msg.summary());
    net.find('btcusdt@bookTicker')?.emit(msg.spot()); net.find('btcusdt@aggTrade')?.emit(msg.trade()); net.find('usdcusdt@bookTicker')?.emit(msg.usdc());
    relay.find('dts-probe/perp')?.emit(msg.perp());
  };
  // 100 ms steps; the market summary comes once a second (as live), the rest every step.
  let n = 0;
  const run = (ms) => c.advance(ms, 100, (now) => {
    n++;
    const save = { ...mode };
    if (n % 10) { if (mode.paradex === 'still') mode.paradex = 'none'; if (mode.retail === 'still') mode.retail = 'none'; }
    pump(); Object.assign(mode, save);
    o.tick(now);
  });
  return { c, o, run, mode, state, alerts, px, rt };
}

// ---------- Release window and the state machine ----------

await t('Release window: weekdays 04:15-05:00 UTC only', () => {
  assert.equal(inReleaseWindow(Date.UTC(2026, 10, 30, 4, 30)), true, 'Monday 04:30');
  assert.equal(inReleaseWindow(Date.UTC(2026, 11, 4, 4, 15)), true, 'Friday 04:15');
  assert.equal(inReleaseWindow(Date.UTC(2026, 10, 30, 5, 0)), false, '05:00 is out');
  assert.equal(inReleaseWindow(Date.UTC(2026, 10, 30, 4, 14)), false);
  assert.equal(inReleaseWindow(Date.UTC(2026, 10, 29, 4, 30)), false, 'Sunday');
  assert.equal(inReleaseWindow(Date.UTC(2026, 11, 5, 4, 30)), false, 'Saturday');
});

await t('State: reads every 5 s, every 1 s in the window; a failed read keeps the last state', async () => {
  let now = SUNDAY_NOON, answer = 'ok', reads = 0;
  const s = new ParadexState({ read: async () => { reads++; if (answer instanceof Error) throw answer; return answer; }, now: () => now });
  for (; now < SUNDAY_NOON + 20_000; now += 100) await s.maybePoll(now);
  assert.equal(reads, 4, '0, 5, 10, 15 s');
  assert.equal(s.status, 'ok'); assert.equal(s.blocking(now), null);
  reads = 0; now = MONDAY_0420;
  for (const end = now + 10_000; now < end; now += 100) await s.maybePoll(now);
  assert.equal(reads, 10, 'once a second in the window');
  answer = new Error('HTTP 502');
  for (const end = now + 3_000; now < end; now += 100) await s.maybePoll(now);
  assert.equal(s.status, 'ok', 'a failed read changes nothing'); assert.equal(s.blocking(now), null);
  assert.equal(s.stats.errors, 3); assert.equal(s.stats.lastError, 'HTTP 502');
  assert.match(s.view(now + 40_000).status, /ok \(unread for \d+ s\)/);
  // Upper case is read the same (the docs use both).
  answer = 'CANCEL_ONLY'; now += 1000; await s.maybePoll(now);
  assert.equal(s.blocking(now), 'Paradex cancel_only');
});

await t('Release: quoting stops at cancel_only, stays out in post_only, resumes 60 s after ok; 2 Telegram messages', async () => {
  const r = await rig({ start: MONDAY_0420 + 10 * 60_000 });   // 04:30 UTC, Monday
  await r.run(31_000);
  assert.equal(r.o.quoteGate().ok, true);
  r.state.s = 'cancel_only'; r.mode.paradex = 'none'; r.mode.retail = 'none';   // Paradex goes quiet too
  await r.run(1_100);
  let g = r.o.quoteGate();
  assert.equal(g.ok, false); assert.ok(g.reasons.includes('Paradex cancel_only'), g.reasons.join());
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /PARADEX CANCEL_ONLY \(since 04:3\d UTC\)\. Quoting stopped/);
  await r.run(150_000);
  r.state.s = 'post_only'; r.mode.paradex = 'live'; r.mode.retail = 'live';
  await r.run(90_000);
  g = r.o.quoteGate();
  assert.equal(g.ok, false); assert.deepEqual(g.reasons, ['Paradex post_only'], 'feeds fine again, but post_only keeps us out');
  r.state.s = 'ok';
  await r.run(2_000);
  g = r.o.quoteGate();
  assert.equal(g.ok, false); assert.match(g.reasons[0], /Paradex back to ok, settling \(\d+ s left\)/);
  await r.run(SETTLE_MS - 1_500);
  assert.equal(r.alerts.length, 1, 'no stale-feed alarm during the release; no message until settled');
  await r.run(1_000);
  assert.equal(r.o.quoteGate().ok, true, 'quoting resumes');
  assert.equal(r.alerts.length, 2);
  assert.match(r.alerts[1], /PARADEX OK again since 04:3\d UTC \(cancel_only 2 min 3\d s, post_only 1 min 3\d s; 4 min \d+ s in all\)\. Settled 60 s: quoting resumes\./);
  const text = describeFeed(r.o.status(), null, null);
  assert.match(text, /Paradex state: ok; last release 04:3\d-04:3\d UTC \(cancel_only → post_only\)/);
});

await t('Release: a feed that stays dead after Paradex is back is still reported', async () => {
  const r = await rig();
  await r.run(31_000);
  r.state.s = 'maintenance'; r.mode.paradex = 'none';
  await r.run(120_000);
  assert.equal(r.alerts.length, 1); assert.match(r.alerts[0], /PARADEX MAINTENANCE/);
  r.state.s = 'ok';                                     // Paradex says ok, but our connection stays silent
  await r.run(SETTLE_MS + 14_000);
  assert.ok(r.alerts.some((a) => /FEED STALE: Paradex connection/.test(a)), r.alerts.join('\n---\n'));
});

await t('Release window: without a state change, a Paradex silence waits 5 min before alerting (quoting still blocked)', async () => {
  const r = await rig({ start: MONDAY_0420, withState: false });
  await r.run(31_000);
  r.mode.paradex = 'none';
  await r.run(60_000);
  assert.equal(r.o.quoteGate().ok, false);
  assert.equal(r.alerts.length, 0, 'in the window: no alert after 1 min');
  await r.run(WINDOW_ALERT_AFTER_MS);
  assert.equal(r.alerts.length, 1);
});

// ---------- Quiet market: the heartbeat ----------

await t('Quiet market: a still book with the market summary flowing stays fresh; no block, no alert, no reconnect', async () => {
  const r = await rig({ withState: false });
  await r.run(31_000);
  r.mode.paradex = 'still'; r.mode.retail = 'still';   // no book or bbo change for 2 minutes, summary once a second
  await r.run(120_000);
  assert.equal(r.o.quoteGate().ok, true);
  assert.equal(r.alerts.length, 0);
  for (const s of r.o.sockets.slice(0, 2)) assert.equal(s.stats.drops, 0, `${s.name} not reconnected`);
  const h = r.o.health.check(r.c.now());
  assert.ok(h.paradex.fresh && h.retail.fresh);
  // The longest quiet gap on the connections is about the summary's 1 s.
  const st = r.o.status();
  assert.ok(st.sockets[0].gaps.maxMs <= 1000, `${st.sockets[0].gaps.maxMs}`);
  assert.match(describeFeed(st, null, null), /paradex: \d+ msgs, longest quiet 1\.0 s \(>1 s 0×, >3 s 0×, >15 s 0×\)/);
  // The Retail connection's summary does not overwrite the main one's data.
  assert.equal(r.o.feed.summary.mark, 100000);
});

await t('Quiet market: a connection with nothing at all (not even the summary) is stale after 3 s', async () => {
  const r = await rig({ withState: false });
  await r.run(31_000);
  r.mode.paradex = 'none';
  await r.run(2_500);
  assert.equal(r.o.quoteGate().ok, true, 'within 3 s');
  await r.run(1_000);
  assert.deepEqual(r.o.quoteGate().reasons, ['Paradex connection stale']);
});

await t('Gaps: a silence on one connection is counted, a reconnect is not a gap', async () => {
  const r = await rig({ withState: false });
  await r.run(2_000);
  r.mode.paradex = 'none'; await r.run(4_000); r.mode.paradex = 'live'; await r.run(1_000);
  const g = r.o.sockets[0].stats.gaps;
  assert.ok(g.maxMs >= 4_000 && g.maxMs < 4_200, `${g.maxMs}`);
  assert.equal(g.over3s, 1); assert.equal(g.over15s, 0);
});

// ---------- The engine: guard, signals, disaster stop ----------

const calls = [];
globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return new Response('{}', { status: 503 }); };
const { Engine } = await import('../src/worker.js');
function storage() {
  const m = new Map(); let alarm = null;
  return { m, get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); }, list: async () => new Map(),
    getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; } };
}
const env = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.0004', MAX_DAILY_LOSS: '0', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_CHAT_ID: '1',
  PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later' };
const tgTexts = () => calls.filter((c) => c.url.includes('api.telegram.org')).map((c) => c.body.text);

await t('Engine: no new order while Paradex is not ok (guard), the latency test refuses', async () => {
  const e = new Engine({ storage: storage(), id: { toString: () => 'x' } }, env);
  e._h1 = { paradexState: { blocking: () => 'Paradex cancel_only', status: 'cancel_only' } };
  assert.equal(await e.guard(), 'Paradex cancel_only: no new orders');
  const keyed = new Engine({ storage: storage(), id: { toString: () => 'y' } }, { ...env, LATENCY_TEST: 'on', PARADEX_ACCOUNT: '0x1234', PARADEX_PRIVATE_KEY: '0xabcd' });
  keyed._h1 = e._h1;
  const r = await keyed.fetch(new Request('https://engine/latencytest', { method: 'POST', body: '{}' }));
  assert.equal((await r.json()).refused, 'Paradex cancel_only (Paradex release): try again once it is ok');
});

await t('Engine: a signal waits during a release (one note), runs after, or is dropped after 20 min', async () => {
  calls.length = 0;
  const st = storage();
  const e = new Engine({ storage: st, id: { toString: () => 'x' } }, env);
  let down = 'Paradex post_only';
  e._h1 = { paradexState: { blocking: () => down, get status() { return down ? 'post_only' : 'ok'; } } };
  await st.put('queue', [{ id: 'sig1', side: 'long' }]);
  await e.step();
  let q = await st.get('queue');
  assert.equal(q.length, 1); assert.ok(q[0].heldAt > 0);
  assert.ok(!(await st.get('inflight')), 'not started');
  assert.equal(tgTexts().filter((x) => /sig1 \(long\) waits: Paradex post_only/.test(x)).length, 1);
  assert.ok((await st.getAlarm()) > Date.now(), 're-checked soon');
  await e.step();
  assert.equal(tgTexts().filter((x) => /waits/.test(x)).length, 1, 'said once');
  // Waited too long: dropped, with a message.
  await st.put('queue', [{ id: 'sig1', side: 'long', heldAt: Date.now() - 21 * 60_000 }]);
  await e.step();
  assert.deepEqual(await st.get('queue'), []);
  assert.ok(tgTexts().some((x) => /sig1 \(long\) dropped: Paradex has not been ok for 20 min/.test(x)));
  // Paradex ok again: the signal goes ahead (here it stops on missing keys, which shows it started).
  down = null;
  await st.put('queue', [{ id: 'sig2', side: 'flat', heldAt: Date.now() - 60_000 }]);
  await e.step();
  assert.ok(tgTexts().some((x) => /sig2 refused: missing settings/.test(x)));
});

await t('Engine: the minute check leaves the disaster stop alone during a release', async () => {
  calls.length = 0;
  const e = new Engine({ storage: storage(), id: { toString: () => 'x' } }, env);
  let synced = 0;
  e.px = () => ({ openOrders: async () => { synced++; return []; }, positions: async () => { synced++; return []; }, market: async () => ({}), orderbook: async () => { throw new Error('x'); }, marketSummary: async () => { throw new Error('x'); } });
  e._h1 = { paradexState: { blocking: () => 'Paradex cancel_only', status: 'cancel_only' } };
  await e.reconcile();
  assert.equal(synced, 0, 'no stop read or placed while cancel_only');
  assert.ok(!tgTexts().some((x) => /DISASTER STOP FAILED/.test(x)));
  e._h1.paradexState.status = 'ok';
  await e.reconcile();
  assert.ok(synced > 0, 'checked again once ok');
});

if (fails) { console.log(`\n${fails} maintenance test(s) FAILED`); process.exit(1); }
console.log('\nall maintenance tests passed');
