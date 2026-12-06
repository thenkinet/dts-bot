// archive/source-context.js: open interest and funding of every perp venue we hear, copied every hour (PR #167).
//
// Thierry (6 Dec 2026): Hyperliquid "+ open interest and funding, exactly like Binance futures", so both (and Paradex)
// are recorded the same way. The engine keeps one row per change (at most one a second per venue) under h1x:
// (feed.js CTX_COLS): Hyperliquid from its live asset context, the Binance perp read through the relay every
// BINANCE_CONTEXT_S (Binance has no WebSocket for open interest), Paradex from its market summary. Each venue lands in
// its own folder, dataset "context", same columns (schemas.js CONTEXT), so the three stack into one table:
//   venue binance     / market BTCUSDT-PERP / dataset context
//   venue hyperliquid / market BTC-PERP     / dataset context
//   venue paradex     / market BTC-USD-PERP / dataset context
import { H1_CTX_PREFIX } from '../recorder.js';
import { CTX_COLS } from '../feed.js';
import { CONTEXT } from './schemas.js';

const HOUR = 3_600_000;
const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));
const OWN = ['t', 'at', 'openInterest', 'funding', 'funding8h', 'mark', 'index', 'premium'];   // CONTEXT after venue, market

// The market name of each venue (as the other sources name them).
export function contextMarkets(env) {
  const coin = String(env.MARKET || 'BTC').split('-')[0];
  return {
    binance: `${env.BINANCE_SYMBOL || `${coin}USDT`}-PERP`,
    hyperliquid: `${env.HL_COIN || coin}-PERP`,
    paradex: env.MARKET || 'BTC-USD-PERP',
  };
}

// [[key, { cols, rows }], ...] -> { venue: { lines, minutes } }.
export function contextLines(items, markets) {
  const out = {};
  for (const [k, v] of items) {
    const cols = v?.cols || CTX_COLS, iv = cols.indexOf('venue'), ix = OWN.map((c) => cols.indexOf(c));
    const counted = new Set();
    for (const r of v?.rows || []) {
      const venue = String(r[iv] ?? '');
      if (!markets[venue]) continue;
      const o = (out[venue] ||= { lines: [], minutes: 0 });
      if (!counted.has(venue) && !String(k).includes(':', String(k).indexOf(':') + 1)) { o.minutes++; counted.add(venue); }
      o.lines.push([venue, markets[venue], ...ix.map((i) => (i < 0 ? '' : cell(r[i])))].join(','));
    }
  }
  return out;
}

export const contextSource = {
  id: 'venue-context',
  kind: 'recorder',
  enabled: (env) => env.H1_HYPERLIQUID === 'on' || Number(env.BINANCE_CONTEXT_S ?? 10) > 0,
  keepHours: (env) => Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS) || 48),
  // An hour is ~3 x 3,600 short lines at most (~0.5 MB of text): read in one go.
  async collect(hour, { readRange, env }) {
    const markets = contextMarkets(env || {});
    const by = contextLines(await readRange(H1_CTX_PREFIX, hour, hour + HOUR), markets);
    const out = {};
    for (const [venue, { lines, minutes }] of Object.entries(by)) {
      if (lines.length) out[`${venue}-context`] = { venue, market: markets[venue], dataset: 'context', cols: CONTEXT, lines, minutes };
    }
    return out;
  },
  quality(out) {
    return Object.fromEntries(Object.entries(out).map(([k, d]) => [k, d.lines?.length || 0]));
  },
};
