// PR #59, robustness before quoting. Replay-style: stand-in WebSocket servers (fake-ws.mjs), a fake
// clock and fake timers, so drops, silences and outages play out in milliseconds.
//   1. Every WebSocket (Paradex, Paradex Retail book, the 3 Binance spot streams, the perp relay)
//      reconnects by itself after a drop, after going silent, and after a handshake that never answers.
//   2. Stale-feed alarms: the quote gate closes the moment a needed feed is stale; Telegram is told
//      once, and once more when it is back; a flapping feed does not spam.
//   3. Relay down: the reference price falls back to Binance spot (plus the last perp gap), and back.
import assert from 'node:assert/strict';
import { fakeFetch, FakeWs } from './fake-ws.mjs';
import { Socket } from '../src/socket.js';
import { Observer, h1Config } from '../src/recorder.js';
import { describeFeed } from '../src/reports/feed.js';
import { FeedHealth, FEEDS, bookProblem, ALERT_AFTER_MS, RECOVER_AFTER_MS, REALERT_AFTER_MS, START_GRACE_MS } from '../src/health.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

// A fake clock with timers: advance(ms) moves time and runs every timer that falls due, in order.
function clock(start = 1_000_000) {
  let now = start; const timers = [];
  const c = {
    now: () => now,
    setTimer: (fn, ms) => { timers.push({ at: now + ms, fn }); },
    async advance(ms, { every = null, onStep = null } = {}) {
      const end = now + ms, step = every || ms;
      while (now < end) {
        now = Math.min(end, now + step);
        for (;;) {
          timers.sort((a, b) => a.at - b.at);
          if (!timers.length || timers[0].at > now) break;
          timers.shift().fn();
          await flush();
        }
        onStep?.(now);
        await flush();
      }
    },
    pending: () => timers.length,
  };
  return c;
}

// The same messages each feed sends live (JSON forms; Paradex's binary SBE is covered in sbe.test.mjs).
const msg = {
  bbo: (bid = 100_000, ask = 100_001) => ({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'bbo.BTC-USD-PERP', data: { bid: String(bid), ask: String(ask), bid_size: '1', ask_size: '1', last_updated_at: 1 } } }),
  book: (ch = 'order_book.BTC-USD-PERP.snapshot@15@50ms', mid = 100_000) => ({ jsonrpc: '2.0', method: 'subscription', params: { channel: ch, data: { update_type: 's', inserts: [{ side: 'BUY', price: String(mid - 1), size: '1' }, { side: 'SELL', price: String(mid + 1), size: '1' }], last_updated_at: 1 } } }),
  spot: (bid = 100_000, ask = 100_002) => ({ u: 1, s: 'BTCUSDT', b: String(bid), B: '1', a: String(ask), A: '1' }),
  spotTrade: () => ({ e: 'aggTrade', E: 1, T: 1, s: 'BTCUSDT', p: '100001', q: '0.01', m: false }),
  usdc: () => ({ u: 1, s: 'USDCUSDT', b: '1', B: '1', a: '1', A: '1' }),
  perp: (bid = 100_050, ask = 100_052) => ({ e: 'bookTicker', s: 'BTCUSDT', b: String(bid), B: '1', a: String(ask), A: '1', E: 1, T: 1 }),
};

// A whole engine feed: the Observer with every connection on stand-ins. Returns helpers to find each one.
async function rig({ alerts = [] } = {}) {
  const c = clock(), net = fakeFetch(), relay = fakeFetch();
  const cfg = h1Config({ H1_FEED: 'on', PERP_RELAY_SLOT: 'auto' });
  const o = new Observer(cfg, { fetchFn: net, relayFetch: relay, now: c.now, setTimer: c.setTimer, every: () => 0, stopEvery: () => {}, onAlert: (x) => alerts.push(x) });
  o.start();
  await flush();
  const ws = {
    paradex: () => net.sockets.findLast((s) => s.url.includes('paradex') && !s.url.includes('/system/time') && !retailOf(s)),   // PR #195: not the clock read
    retail: () => net.sockets.findLast(retailOf),
    spot: () => net.find('btcusdt@bookTicker'), spotTrade: () => net.find('btcusdt@aggTrade'), usdc: () => net.find('usdcusdt@bookTicker'),
    perp: () => relay.find('dts-probe/perp'),
  };
  // Every live feed sends one message (the retail connection is told apart by what it subscribed).
  const pump = (skip = []) => {
    if (!skip.includes('paradex')) { ws.paradex()?.emit(msg.bbo()); ws.paradex()?.emit(msg.book()); }
    if (!skip.includes('retail')) ws.retail()?.emit(msg.book('order_book.BTC-USD-PERP.interactive@15@100ms'));
    if (!skip.includes('spot')) { ws.spot()?.emit(msg.spot()); ws.spotTrade()?.emit(msg.spotTrade()); }
    if (!skip.includes('usdc')) ws.usdc()?.emit(msg.usdc());
    if (!skip.includes('perp')) ws.perp()?.emit(msg.perp());
  };
  // Time passes in 100 ms steps (the Observer's tick), every feed but `skip` sending each step.
  const run = (ms, skip = []) => c.advance(ms, { every: 100, onStep: (now) => { pump(skip); o.tick(now); } });
  return { c, net, relay, o, ws, pump, run, alerts };
}
const retailOf = (s) => s.sent?.some((m) => String(m.params?.channel).includes('interactive'));

// ---------- 1. Reconnects ----------

await t('Socket: a dropped connection reconnects by itself, and old events are ignored', async () => {
  const c = clock(), f = fakeFetch(); const got = [];
  const s = new Socket({ name: 'x', url: 'https://x/ws', fetchFn: f, now: c.now, setTimer: c.setTimer, onText: (x) => got.push(x) });
  await s.start();
  const first = f.sockets[0];
  first.emit('a');
  first.drop(1006);
  assert.equal(s.state, 'retrying'); assert.equal(s.stats.drops, 1);
  await c.advance(1000);
  assert.equal(s.state, 'open'); assert.equal(f.sockets.length, 2); assert.equal(s.stats.connects, 2);
  // A late close or message from the old connection must not touch the new one.
  first.drop(1000); first.emit('old');
  assert.equal(s.state, 'open'); assert.deepEqual(got, ['a']);
  f.sockets[1].emit('b');
  assert.deepEqual(got, ['a', 'b']);
});

await t('Socket: an open but silent connection is dropped after silentMs and reopened', async () => {
  const c = clock(), f = fakeFetch();
  const s = new Socket({ name: 'x', url: 'https://x/ws', fetchFn: f, now: c.now, setTimer: c.setTimer, silentMs: 10_000 });
  await s.start();
  f.sockets[0].emit('hello');
  await c.advance(9_000); assert.equal(s.watch(c.now()), null, 'still within 10 s');
  await c.advance(1_500);
  assert.match(s.watch(c.now()), /^silent 11 s$/);
  assert.equal(s.state, 'retrying'); assert.equal(f.sockets[0].closed, 1000, 'the silent one is closed');
  await c.advance(1000);
  assert.equal(s.state, 'open'); assert.equal(f.sockets.length, 2);
  // Without silentMs (the default), silence is left alone.
  const quiet = new Socket({ name: 'q', url: 'https://q/ws', fetchFn: fakeFetch(), now: c.now, setTimer: c.setTimer });
  await quiet.start(); await c.advance(600_000);
  assert.equal(quiet.watch(c.now()), null); assert.equal(quiet.state, 'open');
});

await t('Socket: a handshake that never answers is given up after 15 s; its late answer is closed', async () => {
  const c = clock(); let release; const late = new FakeWs('https://x/ws');
  let n = 0;
  const f = async () => { n++; if (n === 1) return new Promise((r) => { release = () => r({ status: 101, webSocket: late }); }); return { status: 101, webSocket: new FakeWs('https://x/ws') }; };
  const s = new Socket({ name: 'x', url: 'https://x/ws', fetchFn: f, now: c.now, setTimer: c.setTimer });
  s.start();
  await c.advance(14_000); assert.equal(s.watch(c.now()), null); assert.equal(s.state, 'connecting');
  await c.advance(2_000);
  assert.match(s.watch(c.now()), /no handshake answer/);
  await c.advance(1_000);
  assert.equal(s.state, 'open'); assert.equal(n, 2);
  release(); await flush();
  assert.equal(late.closed, 1000, 'the late connection is closed, not used');
  assert.equal(s.state, 'open'); assert.equal(s.stats.connects, 1);
});

await t('Socket: the retry pause resets only once data flows (accept-then-close is not hammered)', async () => {
  const c = clock(), f = fakeFetch(), waits = [];
  const s = new Socket({ name: 'x', url: 'https://x/ws', fetchFn: f, now: c.now, setTimer: (fn, ms) => { waits.push(ms); c.setTimer(fn, ms); } });
  await s.start();
  for (let i = 0; i < 4; i++) { f.sockets.at(-1).drop(); await c.advance(waits.at(-1)); }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000], 'opens then closes at once: the pause keeps growing');
  f.sockets.at(-1).emit('data'); f.sockets.at(-1).drop();
  assert.equal(waits.at(-1), 1000, 'after real data, back to 1 s');
});

await t('Engine feed: each of the 5 WebSockets reconnects by itself after a drop, and its data flows again', async () => {
  const r = await rig();
  await r.run(1000);
  const names = r.o.sockets.map((s) => s.name);
  assert.deepEqual(names, ['paradex', 'paradex retail book', 'binance btcusdt@bookTicker', 'binance btcusdt@aggTrade', 'binance perp (relay auto)']);   // PR #64: no USDC/USDT stream
  for (const s of r.o.sockets) assert.equal(s.state, 'open', s.name);
  const which = { paradex: r.ws.paradex, 'paradex retail book': r.ws.retail, 'binance btcusdt@bookTicker': r.ws.spot, 'binance btcusdt@aggTrade': r.ws.spotTrade, 'binance perp (relay auto)': r.ws.perp };
  for (const s of r.o.sockets) {
    const before = which[s.name](), msgs = s.stats.messages;
    before.drop(1006);
    assert.equal(s.state, 'retrying', s.name);
    await r.run(1200);
    const after = which[s.name]();
    assert.notEqual(after, before, `${s.name}: a new connection`);
    assert.equal(s.state, 'open', s.name);
    assert.ok(s.stats.messages > msgs, `${s.name}: data again`);
    assert.equal(s.stats.drops, 1, s.name);
  }
  // Paradex subscribes again on the new connection (same channels as the first time).
  const subs = (w) => w.sent.filter((m) => m.method === 'subscribe').map((m) => m.params.channel).sort();
  assert.deepEqual(subs(r.ws.paradex()), subs(r.net.sockets.find((s) => s.url.includes('paradex') && !retailOf(s))));
  assert.deepEqual(subs(r.ws.retail()), ['markets_summary.BTC-USD-PERP', 'order_book.BTC-USD-PERP.interactive@15@100ms', 'trades.BTC-USD-PERP']);
  assert.equal(r.alerts.length, 0, 'a drop that heals within a second or two sends no alert');
});

await t('Engine feed: a silent connection (open, no data) is dropped and reopened by the 100 ms tick', async () => {
  const r = await rig();
  await r.run(1000);
  const old = r.ws.perp();
  await r.run(10_500, ['perp']);                // the relay stays connected but sends nothing
  assert.equal(old.closed, 1000, 'silent relay connection closed after 10 s');
  await r.run(1_000, ['perp']);                 // first retry 1 s later
  assert.notEqual(r.ws.perp(), old, 'and a new one opened');
  const s = r.o.sockets.find((x) => x.name.includes('perp'));
  assert.equal(s.state, 'open'); assert.equal(s.stats.drops, 1);
  const old2 = r.ws.paradex();
  await r.run(16_500, ['paradex']);
  assert.notEqual(r.ws.paradex(), old2, 'Paradex too, after 15 s');
});

// ---------- 2. Stale-feed alarms and the quote gate ----------

await t('Quote gate: closed until Paradex and a Binance price are both fresh; closes the moment Paradex is stale', async () => {
  const r = await rig();
  assert.equal(r.o.quoteGate().ok, false, 'nothing received yet');
  await r.run(500);
  let g = r.o.quoteGate();
  assert.equal(g.ok, true); assert.equal(g.reference.src, 'perp');
  await r.run(FEEDS.paradex.staleMs + 100, ['paradex']);
  g = r.o.quoteGate();
  assert.equal(g.ok, false); assert.deepEqual(g.reasons, ['Paradex connection stale']);
  await r.run(200);
  assert.equal(r.o.quoteGate().ok, true, 'open again as soon as Paradex is fresh');
  await r.run(2_200, ['spot', 'perp']);
  g = r.o.quoteGate();
  assert.equal(g.ok, false); assert.match(g.reasons[0], /Binance perp, Hyperliquid and Binance spot all stale/);
  // Retail is for information: quoting does not depend on it.
  await r.run(6_000, ['retail']);
  assert.equal(r.o.quoteGate().ok, true);
});

await t('Alarm: one Telegram message after 10 s stale, nothing more while it lasts, one when back', async () => {
  const r = await rig();
  await r.run(START_GRACE_MS);
  assert.equal(r.alerts.length, 0);
  await r.run(FEEDS.paradex.staleMs + ALERT_AFTER_MS - 500, ['paradex']);
  assert.equal(r.alerts.length, 0, 'not yet');
  await r.run(1_000, ['paradex']);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /FEED STALE: Paradex connection, nothing for 1\d s \(limit 3 s\)/);
  assert.match(r.alerts[0], /Quoting: BLOCKED \(Paradex connection stale\)/);
  await r.run(120_000, ['paradex']);
  assert.equal(r.alerts.length, 1, 'no repeat while it stays down');
  // Meanwhile the silent connection was dropped and retried, with a growing pause (at most 30 s).
  const p = r.o.sockets[0];
  assert.ok(p.stats.drops >= 3, `retried while silent (${p.stats.drops})`);
  // Paradex sends again: the next reconnect (within 30 s) picks it up, then 30 s fresh before "back".
  let waited = 0;
  while (!r.o.health.check(r.c.now()).paradex.fresh && waited < 31_000) { await r.run(500); waited += 500; }
  assert.ok(waited <= 30_500, `fresh again within the 30 s retry pause (${waited} ms)`);
  await r.run(RECOVER_AFTER_MS - 1_000);
  assert.equal(r.alerts.length, 1, 'back, but not yet for 30 s');
  await r.run(1_500);
  assert.equal(r.alerts.length, 2);
  assert.match(r.alerts[1], /FEED BACK: Paradex connection is live again \(was down about 2 min \d+ s\)/);
  assert.match(r.alerts[1], /Quoting: allowed, reference Binance perp\./);
});

await t('Alarm: short blips send nothing; a flapping feed waits 60 s before alerting again', async () => {
  const r = await rig();
  await r.run(START_GRACE_MS);
  for (let i = 0; i < 20; i++) { await r.run(8_000, ['spot']); await r.run(500); }   // 20 blips of 8 s
  assert.equal(r.alerts.length, 0, 'under 2 + 10 s each: silent');
  await r.run(13_000, ['spot']);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /FEED STALE: Binance spot/);
  assert.match(r.alerts[0], /Quoting: allowed, reference Binance perp\./, 'spot alone down: still quoting on the perp');
  await r.run(RECOVER_AFTER_MS + 100);
  assert.equal(r.alerts.length, 2);
  // Down again within 10 minutes: the alert now waits 60 s, not 10.
  await r.run(30_000, ['spot']);
  assert.equal(r.alerts.length, 2);
  await r.run(REALERT_AFTER_MS - 30_000 + FEEDS.spot.staleMs + 500, ['spot']);
  assert.equal(r.alerts.length, 3);
});

await t('Alarm: after a restart, feeds get 30 s to connect; one that never connects is reported', async () => {
  const r = await rig();
  await r.run(START_GRACE_MS - 1000, ['perp']);
  assert.equal(r.alerts.length, 0);
  await r.run(2_000, ['perp']);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /FEED STALE: Binance perp \(relay\), nothing for ever \(never connected\)/);
  assert.match(r.alerts[0], /reference Binance spot \(no perp gap known yet\)/);
});

await t('Alarm: two feeds going down together come in one message', async () => {
  const alerts = [];
  const lastAt = { a: -1000, b: 0 }, now = { t: 0 };   // Paradex's limit is 1 s longer: both go stale together
  const h = new FeedHealth({ keys: ['paradex', 'spot'], lastAt: (k) => (k === 'paradex' ? lastAt.a : lastAt.b), reference: () => null, onAlert: (x) => alerts.push(x), startedAt: -60_000 });
  for (now.t = 0; now.t <= 13_000; now.t += 100) h.evaluate(now.t);
  await flush();
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Paradex connection[\s\S]*Binance spot/);
  assert.match(alerts[0], /BLOCKED \(Paradex connection stale; no fresh reference price/);
});

// ---------- 3. Relay down: perp -> spot and back ----------

await t('Relay down: reference falls back to spot plus the last perp gap, and back to the perp', async () => {
  const r = await rig();
  await r.run(START_GRACE_MS);   // perp 100051, spot 100001: gap about +5 bp, learned while both are fresh
  let ref = r.o.feed.reference(r.c.now());
  assert.equal(ref.src, 'perp'); assert.equal(ref.price, 100_051);
  await r.run(3_000, ['perp']);
  ref = r.o.feed.reference(r.c.now());
  assert.equal(ref.src, 'spot');
  assert.ok(Math.abs(ref.price - 100_051) < 0.01, `spot + gap stands in for the perp without a jump (${ref.price})`);
  assert.ok(Math.abs(ref.basisBps - (50 / 100_001) * 10_000) < 0.01);
  assert.equal(r.o.quoteGate().ok, true, 'still quoting, on spot');
  await r.run(ALERT_AFTER_MS, ['perp']);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0], /FEED STALE: Binance perp \(relay\)[\s\S]*Quoting: allowed, reference Binance spot \+ last perp gap\./);
  // The /feed text shows the health block and where the reference comes from.
  const text = describeFeed(r.o.status(), null, null);
  assert.match(text, /Feed health[\s\S]*❌ Binance perp \(relay\)[\s\S]*✅ Binance spot/);
  assert.match(text, /Reference price 100051\.0 USD from Binance spot \+5\.0 bp \(last perp gap\)/);
  // The relay comes back (the container restarted; the socket reconnects on its own).
  await r.run(2_000);
  ref = r.o.feed.reference(r.c.now());
  assert.equal(ref.src, 'perp');
  await r.run(RECOVER_AFTER_MS);
  assert.equal(r.alerts.length, 2);
  assert.match(r.alerts[1], /FEED BACK: Binance perp \(relay\)[\s\S]*reference Binance perp\./);
});

await t('Relay down for good: after an hour without the perp, spot is used as it is', async () => {
  const r = await rig();
  await r.run(2_000);
  const f = r.o.feed;
  const later = r.c.now() + 3_600_000 + 1000;
  f.binance.at = later;   // spot fresh an hour later, perp long gone
  assert.equal(f.reference(later).src, 'spot-raw');
  f.binance.at = later - 5_000;
  assert.equal(f.reference(later), null, 'neither fresh: no reference, so no quoting');
});

await t('PR #205: a wrong-looking Paradex API book closes the quote gate (crossed, locked, one-sided); a normal book does not', async () => {
  assert.equal(bookProblem(99.9, 100.1), null);
  assert.match(bookProblem(100.1, 100), /crossed \(best bid 100.1 >= best ask 100\)/);
  assert.match(bookProblem(100, 100), /crossed/, 'locked counts too');
  assert.match(bookProblem(100, null), /one-sided \(no asks\)/);
  assert.match(bookProblem(null, 100), /one-sided \(no bids\)/);
  let bad = null;
  const h = new FeedHealth({ keys: ['paradex'], lastAt: () => 0, reference: () => ({ src: 'perp', price: 100 }), blockers: () => [bad], startedAt: 0 });
  assert.equal(h.gate(100).ok, true);
  bad = bookProblem(101, 100);
  const g = h.gate(100);
  assert.equal(g.ok, false); assert.match(g.reasons.join(), /Paradex API book crossed/);
  bad = bookProblem(99, 100);
  assert.equal(h.gate(200).ok, true, 'quoting comes back on the first check after the book looks right');
});

if (fails) { console.log(`\n${fails} robustness test(s) FAILED`); process.exit(1); }
console.log('\nall robustness tests passed');
