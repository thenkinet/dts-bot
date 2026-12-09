// archive/source-clock.js: each venue's clock vs ours, one line a minute, copied every hour (PR #195).
//
// Thierry (9 Dec 2026) asked to line up the clocks of every venue we analyze. The engine measures them once a minute
// (src/clock-watch.js) and keeps the rows 48 h under h1k: (CLOCK_COLS). Each venue lands next to its other datasets:
//   venue binance     / market BTCUSDT-PERP / dataset clock
//   venue paradex     / market BTC-USD-PERP / dataset clock
//   venue hyperliquid / market BTC-PERP     / dataset clock   (no server-time call: age and burst share only)
// To use: delay = (at - t) + offset_ms of the nearest minute; a venue's own stamp on our clock = t - offset_ms.
import { H1_CLOCK_PREFIX } from '../recorder.js';
import { CLOCK_COLS } from '../clock-watch.js';
import { CLOCK } from './schemas.js';
import { contextMarkets } from './source-context.js';

const HOUR = 3_600_000;
const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));
const OWN = ['t', 'offsetMs', 'errMs', 'rttMs', 'ageMs', 'delayMs', 'sameStampPct'];   // CLOCK after venue, market

// [[key, { cols, rows }], ...] -> { venue: { lines, minutes } }.
export function clockLines(items, markets) {
  const out = {};
  for (const [, v] of items) {
    const cols = v?.cols || CLOCK_COLS, iv = cols.indexOf('venue'), ix = OWN.map((c) => cols.indexOf(c));
    for (const r of v?.rows || []) {
      const venue = String(r[iv] ?? '');
      if (!markets[venue]) continue;
      const o = (out[venue] ||= { lines: [], minutes: 0 });
      o.minutes++;   // one row a minute per venue
      o.lines.push([venue, markets[venue], ...ix.map((i) => (i < 0 ? '' : cell(r[i])))].join(','));
    }
  }
  return out;
}

export const clockSource = {
  id: 'venue-clock',
  kind: 'recorder',
  enabled: (env) => env.H1_FEED === 'on',
  keepHours: (env) => Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS) || 48),
  // An hour is 3 x 60 short lines: read in one go.
  async collect(hour, { readRange, env }) {
    const markets = contextMarkets(env || {});
    const by = clockLines(await readRange(H1_CLOCK_PREFIX, hour, hour + HOUR), markets);
    const out = {};
    for (const [venue, { lines, minutes }] of Object.entries(by)) {
      if (lines.length) out[`${venue}-clock`] = { venue, market: markets[venue], dataset: 'clock', cols: CLOCK, lines, minutes };
    }
    return out;
  },
  quality(out) { return Object.fromEntries(Object.entries(out).map(([k, d]) => [k, d.lines?.length || 0])); },
};
