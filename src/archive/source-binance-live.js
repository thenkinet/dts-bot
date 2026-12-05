// archive/source-binance-live.js: every Binance trade our engine heard live, spot and perp (PR #116).
//
// Thierry (4 Dec 2026): "Let's save individual trades as well". Binance BTCUSDT only: spot from the engine's own
// WebSocket, perp through the dts-probe relay. The engine keeps them H1_BINANCE_TRADES_KEEP_HOURS (48 h) under
// h1bs: (spot) and h1bp: (perp); this adapter copies each hour to the archive:
//   venue binance / market BTCUSDT       / dataset trades   (spot)
//   venue binance / market BTCUSDT-PERP  / dataset trades   (perp)
// with the shared TRADES columns (t = Binance trade time, at = our arrival, id = Binance aggregate trade id).
// This is our own recording of the live feed, kept in the main bucket. (Binance's published daily files are a
// different thing: source-binance-research.js, research only, own bucket.)
import { H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX } from '../recorder.js';
import { BIN_TRADE_COLS } from '../feed.js';
import { TRADES } from './schemas.js';

const HOUR = 3_600_000;
const SLICE = 10 * 60_000;   // read 10 minutes at a time (a busy 10 minutes is ~20,000 trades)
export const BINANCE_LIVE_PREFIXES = [H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX];

const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));

// [[key, { cols, rows }], ...] -> TRADES lines (columns mapped by name, so an older layout still reads).
export function binanceTradeLines(items, market) {
  const lines = [];
  let minutes = 0;
  for (const [k, v] of items) {
    if (!String(k).includes(':', String(k).indexOf(':') + 1)) minutes++;   // extra keys of a busy minute don't count
    const cols = v?.cols || BIN_TRADE_COLS, at = (c) => cols.indexOf(c);
    const [it, ia, ip, is, isd, iid] = ['t', 'at', 'price', 'size', 'side', 'id'].map(at);
    for (const r of v?.rows || []) lines.push(['binance', market, cell(r[it]), cell(r[ia]), cell(r[ip]), cell(r[is]), cell(r[isd]), '', cell(iid < 0 ? null : r[iid])].join(','));
  }
  return { lines, minutes };
}

export const binanceLiveSource = {
  id: 'binance-live',
  kind: 'recorder',
  enabled: (env) => env.H1_BINANCE_TRADES === 'on',
  market: (env) => env.BINANCE_SYMBOL || `${String(env.MARKET || 'BTC').split('-')[0]}USDT`,
  keepHours: (env) => Math.max(2, Number(env.H1_BINANCE_TRADES_KEEP_HOURS) || 48),
  // PR #127: each file is written 10 minutes at a time (archive.js stream), so only one slice of trades and the
  // compressed file sit in memory. Before, a whole hour of both files was held at once (several times ~30 MB of
  // text), which can pass the Worker's 128 MB and stop the archive run with no message.
  async collect(hour, { readRange, market }) {
    const out = {};
    for (const [name, prefix, mkt] of [['spot-trades', H1_BIN_SPOT_PREFIX, market], ['perp-trades', H1_BIN_PERP_PREFIX, `${market}-PERP`]]) {
      out[name] = { venue: 'binance', market: mkt, dataset: 'trades', cols: TRADES,
        async stream(write) {
          let lines = 0, minutes = 0;
          for (let a = hour; a < hour + HOUR; a += SLICE) {
            const got = binanceTradeLines(await readRange(prefix, a, a + SLICE), mkt);
            if (got.lines.length) await write(`${got.lines.join('\n')}\n`);
            lines += got.lines.length; minutes += got.minutes;
          }
          return { lines, minutes };
        } };
    }
    return out;
  },
  quality(out) {
    return { spotTrades: out['spot-trades']?.count || 0, perpTrades: out['perp-trades']?.count || 0 };
  },
};
