// replay.mjs: run a market session through the H1 modules with a fake clock, no network, and print
// what /feed would say. Read-only, like H1 itself.
//
//   node test/replay.mjs              a synthetic 5-minute session: Binance moves first, Paradex's
//                                     best price follows 25 ms later, its book (50 ms channel) after
//   node test/replay.mjs file.jsonl   replay recorded messages, one JSON per line:
//                                     {"at": ms, "src": "paradex", "channel": "bbo.BTC-USD-PERP", "data": {...}}
//                                     {"at": ms, "src": "binance", "data": {"s": "BTCUSDT", "b": ..., "a": ...}}
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Observer, h1Config } from '../src/recorder.js';
import { describeFeed } from '../src/reports/feed.js';
import { family } from '../src/paradex-ws.js';

const cfg = h1Config({ H1_FEED: 'on', MARKET: 'BTC-USD-PERP' });

function synthetic({ minutes = 5, leadMs = 25 } = {}) {
  let x = 11; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const ev = [];
  let px = 97_000, t = 1_000_000;
  const end = t + minutes * 60_000;
  ev.push({ at: t, src: 'binance', data: { s: 'USDCUSDT', b: '0.9998', a: '0.9999' } });
  while (t < end) {
    t += 20 + Math.floor(rnd() * 200);
    px *= 1 + (rnd() - 0.5) * 2e-4;
    const p = Math.round(px * 10) / 10;
    ev.push({ at: t, src: 'binance', data: { s: 'BTCUSDT', b: String(p - 0.01), a: String(p + 0.01) } });
    // Paradex trades a little above spot (basis), on a 0.1 tick, 25 ms later.
    const q = Math.round(p * 1.0002 * 10) / 10;
    ev.push({ at: t + leadMs, src: 'paradex', channel: 'bbo.BTC-USD-PERP', data: { bid: String(q - 0.5), ask: String(q + 0.5), bid_size: '0.3', ask_size: '0.3', last_updated_at: t + leadMs - 3 } });
    const at = Math.ceil((t + leadMs) / 50) * 50;   // the book channel goes out every 50 ms
    const lv = (side, base, dir) => [0, 1, 2, 3, 4].map((i) => ({ side, price: String(Math.round((base + dir * i) * 10) / 10), size: '0.2' }));
    ev.push({ at, src: 'paradex', channel: 'order_book.BTC-USD-PERP.snapshot@15@50ms', data: { update_type: 's', seq_no: t, last_updated_at: at - 2, deletes: [], updates: [], inserts: [...lv('BUY', q - 0.5, -1), ...lv('SELL', q + 0.5, 1)] } });
    if (rnd() < 0.2) ev.push({ at: t + leadMs + 1, src: 'paradex', channel: 'trades.BTC-USD-PERP', data: { id: String(t), price: String(q), size: '0.01', side: rnd() < 0.5 ? 'BUY' : 'SELL', created_at: t + leadMs } });
  }
  return ev.sort((a, b) => a.at - b.at);
}

export async function replay(events) {
  let clock = events[0]?.at ?? 0;
  const saved = [];
  const obs = new Observer(cfg, { now: () => clock, save: (e) => saved.push(e), fetchFn: async () => ({ status: 503 }), setTimer: () => {}, every: () => 0, stopEvery: () => {} });
  let nextSnap = clock - (clock % cfg.snapshotMs) + cfg.snapshotMs;
  for (const e of events) {
    while (nextSnap <= e.at) { clock = nextSnap; obs.tick(clock); nextSnap += cfg.snapshotMs; }
    clock = e.at;
    if (e.src === 'paradex') obs.feed.onParadex(family(e.channel), e.data, e.at);
    else obs.feed.onBinance({ kind: 'bbo', symbol: e.data.s, bid: Number(e.data.b), ask: Number(e.data.a), at: e.at });
  }
  obs.flush();
  await new Promise((r) => setImmediate(r));   // saves are asynchronous
  const st = obs.status(), lags = obs.leadLag({ windowMs: Infinity });
  obs.stop();
  return { obs, st, lags, saved };
}

const file = process.argv[2];
const events = file ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : synthetic();
const { st, lags, saved } = await replay(events);
console.log(describeFeed(st, lags));
console.log(`\n${events.length} messages replayed, ${saved.length} minute(s) saved, ${saved.reduce((n, s) => n + Object.values(s).reduce((m, v) => m + (v.rows?.length || 0), 0), 0)} rows.`);

if (!file) {
  assert.ok(Math.abs(lags.binanceVsBbo.lagMs - 25) <= 5, `Binance should lead Paradex best by ~25 ms, got ${lags.binanceVsBbo.lagMs}`);
  assert.ok(lags.binanceVsFair.lagMs >= 25, 'the 50 ms book follows later still');
  // Paradex is 2 bp above spot in USDT; 1 USD = 1 USDT = 1 USDC (PR #64): the gap stays ~2 bp.
  assert.ok(Math.abs(st.gapBps.fairVsBinance - 2) < 0.5, `gap ~2 bp, got ${st.gapBps.fairVsBinance}`);
  assert.ok(saved.length >= 4 && saved.every((s) => Object.keys(s).some((k) => k.startsWith('h1s:'))));
  console.log('\nreplay checks passed');
}
