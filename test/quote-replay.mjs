// quote-replay.mjs: step 2's quoting (maker.js) run over a market session with a fake clock, on the
// paper order book. No network, no keys, no orders.
//
//   node test/quote-replay.mjs                     a synthetic 30-minute session (below), with checks
//   node test/quote-replay.mjs rows.csv trades.csv replay rows exported by /h1/export (100 ms rows) and
//                                                  /h1/export?trades=1 (Paradex trades), same hours
//   add KEY=VALUE pairs to try other settings, e.g. QUOTE_MIN_HALF_BPS=5 QUOTE_FAST_CANCEL_BPS=off
//
// The synthetic session: the Binance perp walks (about 1 bp per second) and jumps 4-10 bp about every
// 30 s. Paradex follows 150 ms later at a 3 bp premium; its API book is 16 bp wide. Ordinary takers trade
// at random at Paradex's touch; after each jump, fast traders hit stale quotes in the jump's direction
// 20-150 ms after Binance moved (the moment a quote that was not pulled gets picked off).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Maker, describeMaker } from '../src/maker.js';
import { quoteConfig } from '../src/quoter.js';
import { PaperOms } from '../src/paper-oms.js';
import { SNAPSHOT_COLS } from '../src/feed.js';

// The settings in wrangler.toml's [vars], so a replay runs what the engine runs; KEY=VALUE overrides them.
export function wranglerVars() {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const vars = toml.split(/^\[vars\]$/m)[1]?.split(/^\[/m)[0] || '';
  return Object.fromEntries([...vars.matchAll(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"/gm)].map((m) => [m[1], m[2]]));
}
export const BASE_ENV = { ...wranglerVars(), QUOTING: 'shadow' };

// A deterministic session as a time-ordered list of events:
//   { at, kind: 'ref', px }                       Binance reference price (perp mid, USD)
//   { at, kind: 'paradex', level, bid, ask, vamp } Paradex's level (Retail mid), API best bid/ask, API VAMP
//   { at, kind: 'trade', px, sz, side, informed }  a Paradex trade (side = the taker's)
export function synthetic({ minutes = 30, seed = 7, lagMs = 150, premiumBps = 3, apiHalfBps = 8, jumpEveryS = 30, tradeRate = 1 } = {}) {
  let x = seed; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const gauss = () => { let s = 0; for (let i = 0; i < 12; i++) s += rnd(); return s - 6; };
  const ev = [], t0 = 1_800_000_000_000, end = t0 + minutes * 60_000;
  let px = 90_000;
  const path = [];   // [t, px] every 20 ms
  for (let t = t0; t <= end; t += 20) {
    px *= 1 + (1e-4 * gauss() * Math.sqrt(0.02));               // ~1 bp per sqrt(s)
    if (rnd() < 0.02 / jumpEveryS) {                              // a jump, spread over ~60 ms
      const size = (4 + 6 * rnd()) * (rnd() < 0.5 ? -1 : 1) * 1e-4;
      for (let k = 1; k <= 3; k++) { path.push([t, px]); ev.push({ at: t, kind: 'ref', px }); px *= 1 + size / 3; t += 20; }
      ev.push({ at: t, kind: 'jump', dir: Math.sign(size) });
      // fast traders: 3 hits in the jump's direction, 20-150 ms after Binance moved
      for (let k = 0; k < 3; k++) {
        const at = t + 20 + Math.floor(rnd() * 130), newLevel = px * (1 + premiumBps / 1e4);
        ev.push({ at, kind: 'trade', px: Math.round(newLevel * (1 - Math.sign(size) * 1e-4) * 10) / 10, sz: 0.001, side: size < 0 ? 'SELL' : 'BUY', informed: true });
      }
    }
    path.push([t, px]); ev.push({ at: t, kind: 'ref', px });
  }
  // Paradex, lagMs behind, every 50 ms
  let j = 0;
  for (let t = t0 + lagMs; t <= end; t += 50) {
    while (j + 1 < path.length && path[j + 1][0] <= t - lagMs) j++;
    const level = path[j][1] * (1 + premiumBps / 1e4);
    const bid = Math.floor(level * (1 - apiHalfBps / 1e4) * 10) / 10, ask = Math.ceil(level * (1 + apiHalfBps / 1e4) * 10) / 10;
    ev.push({ at: t, kind: 'paradex', level, bid, ask, vamp: level * (1 + 0.5e-4 * gauss()) });
    if (rnd() < tradeRate * 0.05) {                               // ordinary takers at the touch
      const side = rnd() < 0.5 ? 'BUY' : 'SELL';
      ev.push({ at: t + 1, kind: 'trade', px: side === 'BUY' ? ask : bid, sz: 0.0005 + 0.002 * rnd(), side, informed: false });
    }
  }
  return ev.sort((a, b) => a.at - b.at || (a.kind === 'trade') - (b.kind === 'trade'));
}

// Rows exported by /h1/export (CSV) and its trades (CSV) as the same events.
export function fromCsv(rowsText, tradesText = '') {
  const parse = (txt) => { const [h, ...ls] = txt.trim().split('\n'); const cols = h.split(','); return ls.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v === '' ? null : Number(v)]))); };
  const ev = [];
  for (const r of parse(rowsText)) {
    const ref = r.perpUsd ?? r.binanceUsd;
    if (ref) ev.push({ at: r.t, kind: 'ref', px: ref, src: r.perpUsd ? 'perp' : 'spot' });
    const level = r.retailBid && r.retailAsk ? (r.retailBid + r.retailAsk) / 2 : r.fair;
    if (r.bid && r.ask) ev.push({ at: r.t, kind: 'paradex', level, bid: r.bid, ask: r.ask, vamp: r.fair, retailVamp: r.retailVamp });
  }
  if (tradesText.trim()) for (const r of parse(tradesText)) ev.push({ at: r.at, kind: 'trade', px: r.price, sz: r.size, side: r.side > 0 ? 'BUY' : 'SELL' });
  return ev.sort((a, b) => a.at - b.at);
}
export { SNAPSHOT_COLS };

// Run the Maker over the events. env: wrangler-style settings. Returns the Maker's status plus a few
// measures the summary table needs.
export function runSession(events, env = {}, { signal = () => null } = {}) {
  const cfg = quoteConfig({ ...BASE_ENV, ...env });
  if (env.QUOTE_FAST_CANCEL_BPS === 'off') cfg.fastBps = Infinity;
  let clock = events[0]?.at ?? 0;
  const s = { ref: null, refAt: null, px: null, pxAt: null };
  const market = {
    gate: (t) => {
      const reasons = [];
      if (s.pxAt == null || t - s.pxAt > 2000) reasons.push('Paradex best/book stale');
      if (s.refAt == null || t - s.refAt > 2000) reasons.push('no fresh Binance price (perp and spot both stale)');
      return { ok: !reasons.length, reasons, reference: s.ref ? { src: s.ref.src, price: s.ref.px } : null };
    },
    snapshot: () => ({
      reference: s.ref ? { src: s.ref.src || 'perp', price: s.ref.px } : null,
      apiVamp: s.px?.vamp ?? null, apiBid: s.px?.bid ?? null, apiAsk: s.px?.ask ?? null,
      apiSpreadBps: s.px ? ((s.px.ask - s.px.bid) / ((s.px.ask + s.px.bid) / 2)) * 1e4 : null,
      retailMid: s.px?.level ?? null, retailVamp: s.px?.retailVamp ?? s.px?.level ?? null,
    }),
  };
  const oms = new PaperOms({ now: () => clock, makerFeeBps: cfg.makerFeeBps });
  const fills = [];
  const maker = new Maker(cfg, { market, oms, now: () => clock, signal });
  const onFill = oms.onFill;
  oms.onFill = (f) => { fills.push({ ...f, centre: maker.stats.lastPx }); onFill(f); };
  let nextTick = clock - (clock % 100) + 100, informed = 0, informedHit = 0;
  for (const e of events) {
    while (nextTick <= e.at) { clock = nextTick; maker.tick(clock); nextTick += 100; }
    clock = e.at;
    if (e.kind === 'ref') { s.ref = e; s.refAt = e.at; maker.onReference(e.at, e.px); }
    else if (e.kind === 'paradex') { s.px = e; s.pxAt = e.at; }
    else if (e.kind === 'trade') { const n = oms.onTrade(e).length; if (e.informed) { informed++; if (n) informedHit++; } }
  }
  // Adverse fills: the centre 1 s after a fill is past our fill price against us.
  const centreAt = (t) => { let c = null; for (const e of events) { if (e.at > t) break; if (e.kind === 'ref') c = e.px; } return c; };
  const markout = fills.map((f) => {
    const later = centreAt(f.at + 1000), now = centreAt(f.at);
    if (!later || !now) return 0;
    return ((f.side === 'BUY' ? later - now : now - later) / now) * 1e4;   // bp, + = good for us
  });
  const st = maker.status(clock);
  return { st, cfg, fills, informed, informedHit, markoutBps: markout.length ? markout.reduce((a, b) => a + b, 0) / markout.length : null, minutes: (clock - events[0].at) / 60_000 };
}

export function summaryLine(label, r) {
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const c = r.st.counts;
  return [label.padEnd(20), String(c.fills).padStart(6), n(r.markoutBps, 2).padStart(9), `${r.informedHit}/${r.informed}`.padStart(9),
    n(r.st.pnl, 3).padStart(9), n((c.placed + c.cancelled) / Math.max(1e-9, r.minutes), 0).padStart(8), n(r.st.avgHalfBps).padStart(7)].join(' ');
}
export const SUMMARY_HEAD = `${'setting'.padEnd(20)} ${'fills'.padStart(6)} ${'markout'.padStart(9)} ${'picked'.padStart(9)} ${'PnL $'.padStart(9)} ${'ord/min'.padStart(8)} ${'half'.padStart(7)}`;

// CLI
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), files = args.filter((a) => !a.includes('=')), env = Object.fromEntries(args.filter((a) => a.includes('=')).map((a) => a.split('=')));
  const events = files.length ? fromCsv(readFileSync(files[0], 'utf8'), files[1] ? readFileSync(files[1], 'utf8') : '') : synthetic();
  const r = runSession(events, env);
  console.log(describeMaker(r.st));
  console.log(`\n${events.length} events, ${r.minutes.toFixed(1)} min replayed. markout = average bp the price moved for us 1 s after each fill (negative = picked off).`);
  console.log(SUMMARY_HEAD); console.log(summaryLine('these settings', r));
}
