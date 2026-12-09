// archive/sources.js: every source the archive saves, one line each (PR #114).
//
// A source is one small adapter file with the same shape:
//   id          short name, used for its progress folder (v1/_index/source=<id>/...)
//   kind        'recorder' = our own live recording (only the hours still kept can be saved),
//               'history'  = a venue's own history API, fetched later (PR #115)
//   keepHours(env) or range(env, now)   which periods to save; stepHours (1 = hourly, 24 = daily)
//   collect(period, ctx)    one period -> { name: { venue, dataset, cols, lines } } (or raw / lazy load() files)
//   optional: bucket (binding name, default ARCHIVE), newestFirst, perRun, enabled(env), market(env)
//   quality(out, env)       optional: how complete the hour is ({ rowsPct, ... })
// Each dataset lands in v1/venue=<venue>/market=<market>/dataset=<dataset>/date=<YYYY-MM-DD>/<file>.csv.gz
// (archive.js). Shared dataset types (trades, candles, funding) use the column lists in schemas.js.
//
// To add a venue (e.g. Hyperliquid): write source-<venue>.js with the shape above, then add one line below.
// Nothing else changes: the hourly job, the folders, the progress files and /archive pick it up.
import { dtsSource } from './source-dts.js';
import { paradexHistorySource } from './source-paradex-history.js';
import { binanceResearchSource } from './source-binance-research.js';
import { binanceLiveSource } from './source-binance-live.js';
import { paradexAccountSource } from './source-paradex-account.js';
import { paradexBookSource } from './source-paradex-book.js';
import { hyperliquidSource } from './source-hyperliquid.js';
import { contextSource } from './source-context.js';
import { clockSource } from './source-clock.js';

// Order matters (PR #126): our own recordings first (the engine deletes them after 7 days or 48 h, so they are the
// ones that can be lost), then the histories a venue keeps anyway and can be fetched again any time.
export const SOURCES = [
  dtsSource,               // our engine's recording: Paradex trades, account, REST sample; 100 ms rows; the 4 paper books
  paradexBookSource,       // Paradex's order book, top 15 levels at each change, both books (PR #124)
  binanceLiveSource,       // every Binance BTCUSDT trade our engine heard live, spot and perp (PR #116)
  hyperliquidSource,       // every Hyperliquid BTC perp trade and best bid/ask change our engine heard live (PR #167)
  contextSource,           // open interest and funding: Binance perp, Hyperliquid, Paradex (PR #167)
  clockSource,             // each venue's clock vs ours, once a minute (PR #195)
  paradexAccountSource,    // Paradex's own history of our real account (fills, orders), hourly, read-only (PR #122)
  paradexHistorySource,    // Paradex's public history: trades, 1 min candles (last, mark, index), funding (PR #115)
  binanceResearchSource,   // Binance's free daily files, RESEARCH ONLY, own bucket, deleted before live (PR #115)
];
