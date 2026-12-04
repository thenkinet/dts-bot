// archive/sources.js: every source the archive saves, one line each (PR #114).
//
// A source is one small adapter file with the same shape:
//   id          short name, used for its progress folder (v1/_index/source=<id>/...)
//   kind        'recorder' = our own live recording (only the hours still kept can be saved),
//               'history'  = a venue's own history API, fetched later (PR #115)
//   keepHours(env)          how far back to look for hours not saved yet
//   collect(hour, ctx)      one hour -> { name: { venue, dataset, cols, lines, minutes } }
//   quality(out, env)       optional: how complete the hour is ({ rowsPct, ... })
// Each dataset lands in v1/venue=<venue>/market=<market>/dataset=<dataset>/date=<YYYY-MM-DD>/<file>.csv.gz
// (archive.js). Shared dataset types (trades, candles, funding) use the column lists in schemas.js.
//
// To add a venue (e.g. Hyperliquid): write source-<venue>.js with the shape above, then add one line below.
// Nothing else changes: the hourly job, the folders, the progress files and /archive pick it up.
import { dtsSource } from './source-dts.js';

export const SOURCES = [
  dtsSource,   // our engine's recording: Paradex trades, account, REST sample; 100 ms rows; the 4 paper books
];
