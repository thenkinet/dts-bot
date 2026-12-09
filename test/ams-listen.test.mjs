// PR #187: the read-only Amsterdam listener (ams-listen.js): event study, window summary, slot pick, read-only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LeadMeter, Window, describeWindow, kickListener, listenerName, tokyoName, pct, gzip, LISTEN_UNTIL, STATE_KEY } from '../src/ams-listen.js';

assert.equal(pct([5, 1, 3], 50), 3);
assert.equal(pct([], 50), null);

// Binance moves 4 bp at t=1000; Hyperliquid makes half at t=1700 -> lag 700 ms
{
  const m = new LeadMeter();
  m.h(100_000, 0); m.b(100_000, 0);
  m.b(100_040, 1000);
  m.h(100_010, 1300);   // a quarter: not yet
  m.h(100_021, 1700);   // past half
  const r = m.result();
  assert.equal(r.events, 1); assert.equal(r.followed, 1); assert.equal(r.lagMs.p50, 700);
}
// Hyperliquid already moved first -> hlFirst; never follows -> noFollow after 2 s; slow drift (> 1 s) -> no event
{
  const m = new LeadMeter();
  m.h(100_000, 0); m.b(100_000, 0);
  m.h(100_030, 500); m.b(100_040, 800);
  assert.equal(m.result().hlFirst, 1);
  m.b(100_040, 900);                 // fresh anchor
  m.b(100_000, 1000);                // -4 bp down, Hyperliquid flat
  m.h(100_030, 3500);                // too late
  assert.equal(m.result().noFollow, 1);
  const d = new LeadMeter();
  d.h(100_000, 0); d.b(100_000, 0); d.b(100_020, 900); d.b(100_040, 1500);
  assert.equal(d.result().events, 0);
}

// a window: ages, raw lines, relay busy guard, plain summary
{
  const w = new Window({ startedAt: 0, slot: 3, where: 'colo=AMS loc=NL' });
  w.onBinance({ kind: 'perpRelay', slot: 'small-0', where: 'NRT', at: 1 });
  w.onBinance({ kind: 'perpTrade', id: 7, price: 100_000, exchTs: 1000, at: 1120 });
  w.onBinance({ kind: 'perpBbo', bid: 99_999, ask: 100_001, exchTs: 1000, at: 1118 });
  w.onHyperliquid({ kind: 'hlBbo', bid: 99_998, ask: 100_002, exchTs: 900, at: 1230 });
  w.onHyperliquid({ kind: 'hlPong', rttMs: 9 });
  w.hop.push(240, 236); w.propr.push(16);
  assert.equal(w.onBinance({ kind: 'perpRelayHealth', cpuPct: 20, vcpu: 1 }), null);
  assert.equal(w.onBinance({ kind: 'perpRelayHealth', cpuPct: 70, vcpu: 1 }), 'busy');
  const s = w.summary(600_000);
  assert.equal(s.ages.binTrade.p50, 120); assert.equal(s.ages.hlBbo.p50, 330); assert.equal(s.relay.cpuMaxPct, 70);
  assert.ok(w.raw.includes('bt,7,1000,1120,,,100000'));
  const text = describeWindow(s);
  assert.match(text, /read-only, no orders/); assert.match(text, /one way about 120 ms/); assert.match(text, /colo=AMS/);
  assert.ok((await gzip('a,b\n1,2')).length > 10);
}

// Hyperliquid by two paths: the same update direct and via the Tokyo twin is matched; gap = via - direct
{
  const w = new Window({ startedAt: 0 });
  w.onTokyo({ k: 'hello', where: 'colo=NRT loc=JP' }, 1);
  w.onHyperliquid({ kind: 'hlBbo', bid: 1, ask: 2, exchTs: 1000, at: 1300 });          // direct first
  w.onTokyo({ k: 'hb', t: 1000, at: 1200, bid: 1, ask: 2 }, 1320);                     // via Tokyo 20 ms later
  w.onTokyo({ k: 'hb', t: 1100, at: 1290, bid: 1, ask: 3 }, 1400);                     // via first this time
  w.onHyperliquid({ kind: 'hlBbo', bid: 1, ask: 3, exchTs: 1100, at: 1410 });
  w.onHyperliquid({ kind: 'hlBbo', bid: 1, ask: 3, exchTs: 1100, at: 1500 });          // a repeat is not matched twice
  const t = w.summary(10).tokyo;
  assert.equal(t.where, 'colo=NRT loc=JP');
  assert.equal(t.gapViaMinusDirect.n, 2); assert.equal(t.viaFaster, 1);
  assert.equal(t.hlAgeThere.p50, 200); assert.equal(t.oneWayMs.min, 110);
  assert.match(describeWindow(w.summary(10)), /Hyperliquid by two paths/);
}

// the hourly kick: picks the first slot in Amsterdam once, keeps it, then starts; stops after LISTEN_UNTIL
{
  const store = new Map(), calls = [];
  const where = { [listenerName(1)]: 'colo=CDG loc=FR', [listenerName(2)]: 'colo=AMS loc=NL', [tokyoName(1)]: 'colo=KIX loc=JP', [tokyoName(2)]: 'colo=KIX loc=JP', [tokyoName(3)]: 'colo=NRT loc=JP' };
  const env = {
    ARCHIVE: { get: async (k) => (store.has(k) ? { json: async () => JSON.parse(store.get(k)) } : null), put: async (k, v) => { store.set(k, v); } },
    LISTENER: { idFromName: (n) => n, get: (id) => ({ fetch: async (u) => { calls.push([id, u]); return Response.json(u.endsWith('/where') ? { where: where[id] } : { started: true }); } }) },
  };
  const r = await kickListener(env, LISTEN_UNTIL - 1);
  assert.equal(r.slot, 2); assert.equal(r.started, true);
  assert.equal(JSON.parse(store.get(STATE_KEY)).slot, 2);
  assert.equal(JSON.parse(store.get(STATE_KEY)).tokyoSlot, 3, 'Tokyo twin: first slot in NRT');
  calls.length = 0;
  await kickListener(env, LISTEN_UNTIL - 1);
  assert.deepEqual(calls.map((c) => c[1]), ['https://listener/start?slot=2&tokyo=3'], 'slot kept: no second search');
  assert.deepEqual(await kickListener(env, LISTEN_UNTIL), { skipped: true });
}

// read-only: no order code, no key in the listener
{
  const src = readFileSync(new URL('../src/ams-listen.js', import.meta.url), 'utf8');
  for (const bad of ['placeOrder', 'cancelOrder', '/orders', 'PRIVATE_KEY', 'PROPR_API_KEY']) assert.ok(!src.includes(bad), `no ${bad}`);
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /class_name = "Listener"/); assert.match(toml, /new_sqlite_classes = \["Listener"\]/);
}
console.log('ams-listen tests passed');
// PR #189: the listener no longer opens its own socket on the relay box (the engine's)
{
  const { LISTEN_BINANCE } = await import('../src/ams-listen.js');
  assert.equal(LISTEN_BINANCE, false);
}
