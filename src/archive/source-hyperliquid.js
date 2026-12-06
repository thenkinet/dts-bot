// archive/source-hyperliquid.js: Hyperliquid's BTC perp, recorded live by our engine, copied every hour (PR #167).
//
// Thierry (6 Dec 2026): "add HyperLiquid price feed and archiving data, exactly like Binance futures". The engine
// hears Hyperliquid straight from Cloudflare (hyperliquid-ws.js) and keeps its rows H1_BINANCE_TRADES_KEEP_HOURS (48 h)
// under h1ht: (trades) and h1hb: (best bid/ask at each change). This adapter copies each hour to the archive:
//   venue hyperliquid / market BTC-PERP / dataset trades   (shared TRADES columns, id = Hyperliquid's tid)
//   venue hyperliquid / market BTC-PERP / dataset bbo      (BBO columns)
// Its open interest and funding are in source-context.js with the other venues'. Our own recording: main bucket.
import { H1_HL_TRADE_PREFIX, H1_HL_BBO_PREFIX } from '../recorder.js';
import { BIN_TRADE_COLS, HL_BBO_COLS } from '../feed.js';
import { TRADES, BBO } from './schemas.js';

const HOUR = 3_600_000;
const SLICE = 10 * 60_000;
const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));

// [[key, { cols, rows }], ...] -> CSV lines in `want` order after venue and market (columns mapped by name).
// own: the engine's column names in the order of `want`.
export function rowLines(items, venue, market, own, fallbackCols) {
  const lines = [];
  let minutes = 0;
  for (const [k, v] of items) {
    if (!String(k).includes(':', String(k).indexOf(':') + 1)) minutes++;   // extra keys of a busy minute don't count
    const cols = v?.cols || fallbackCols, ix = own.map((c) => (c == null ? -1 : cols.indexOf(c)));
    for (const r of v?.rows || []) lines.push([venue, market, ...ix.map((i) => (i < 0 ? '' : cell(r[i])))].join(','));
  }
  return { lines, minutes };
}

export const HL_PREFIXES = [H1_HL_TRADE_PREFIX, H1_HL_BBO_PREFIX];

export const hyperliquidSource = {
  id: 'hyperliquid-live',
  kind: 'recorder',
  enabled: (env) => env.H1_HYPERLIQUID === 'on',
  market: (env) => `${env.HL_COIN || String(env.MARKET || 'BTC').split('-')[0]}-PERP`,
  keepHours: (env) => Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS) || 48),
  async collect(hour, { readRange, market }) {
    const out = {};
    // TRADES = venue, market, t, at, price, size, side, rpi (blank: no RPI on Hyperliquid), id
    const sets = [['trades', H1_HL_TRADE_PREFIX, TRADES, ['t', 'at', 'price', 'size', 'side', null, 'id'], BIN_TRADE_COLS],
      ['bbo', H1_HL_BBO_PREFIX, BBO, ['t', 'at', 'bid', 'ask', 'bidSize', 'askSize'], HL_BBO_COLS]];
    for (const [name, prefix, cols, own, fallback] of sets) {
      out[name] = { venue: 'hyperliquid', market, dataset: name, cols,
        async stream(write) {
          let lines = 0, minutes = 0;
          for (let a = hour; a < hour + HOUR; a += SLICE) {
            const got = rowLines(await readRange(prefix, a, a + SLICE), 'hyperliquid', market, own, fallback);
            if (got.lines.length) await write(`${got.lines.join('\n')}\n`);
            lines += got.lines.length; minutes += got.minutes;
          }
          return { lines, minutes };
        } };
    }
    return out;
  },
  quality(out) { return { trades: out.trades?.count || 0, bboChanges: out.bbo?.count || 0 }; },
};
