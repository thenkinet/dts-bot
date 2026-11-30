// How long /replay takes on the engine: 12 h of saved 100 ms rows and trades, 5 settings side by side,
// read 10 minutes at a time. Run: node test/bench-replay.mjs [hours]
import { replayStored, replayVariants, describeReplay } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';
import { BASE_ENV } from './quote-replay.mjs';

export function fakeStore(hours, t0 = 1_800_000_000_000) {
  let x = 3; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const rows = new Map(), trades = new Map();
  let px = 90_000;
  for (let m = 0; m < hours * 60; m++) {
    const mt = t0 + m * 60_000, rr = [], tr = [];
    for (let i = 0; i < 600; i++) {
      const t = mt + i * 100; px *= 1 + (rnd() - 0.5) * 1e-4;
      const r = Object.fromEntries(SNAPSHOT_COLS.map((c) => [c, null]));
      Object.assign(r, { t, bid: px * 0.9992, ask: px * 1.0008, fair: px, binanceUsd: px * 0.9997, perpUsd: px * 0.99975, retailBid: px - 0.6, retailAsk: px + 0.6,
        perpBuy: rnd() * 0.3, perpSell: rnd() * 0.3 });   // PR #67: Binance perp flow
      rr.push(SNAPSHOT_COLS.map((c) => r[c]));
      if (rnd() < 0.1) { const side = rnd() < 0.5 ? 1 : -1; tr.push([t, t, px * (1 + side * 8e-4), 0.001, side, rnd() < 0.3 ? 1 : 0]); }   // PR #69: rpi column
    }
    rows.set(mt, { cols: SNAPSHOT_COLS, rows: rr }); trades.set(mt, { rows: tr });
  }
  const readMinutes = async (kind, a, b) => [...(kind === 'rows' ? rows : trades)].filter(([k]) => k >= a && k < b).map(([, v]) => v);
  return { readMinutes, from: t0, to: t0 + hours * 3_600_000 };
}

if (process.argv[1]?.endsWith('bench-replay.mjs')) {
  const hours = Number(process.argv[2] || 12);
  const s = fakeStore(hours);
  const t = performance.now();
  const out = await replayStored({ ...s, variants: replayVariants(BASE_ENV) });
  console.log(describeReplay(out));
  console.log(`\n${hours} h, ${out.runs.length} settings: ${Math.round(performance.now() - t)} ms, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
  // PR #67: /flow over the same hours (5 trend settings + 7 maker settings, 3 of them RPI from PR #69)
  const { flowStored, makerFlowVariants, describeFlow } = await import('../src/flow.js');
  const { QuoteReplay, rowsToEvents, tradesToEvents } = await import('../src/replay-quotes.js');
  const t2 = performance.now();
  const fo = await flowStored({ ...s, env: BASE_ENV, makerVariants: makerFlowVariants(BASE_ENV), QuoteReplay, rowsToEvents, tradesToEvents });
  console.log(`\n${describeFlow(fo)}\n\n/flow ${hours} h: ${Math.round(performance.now() - t2)} ms`);
}
