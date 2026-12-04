// archive/schemas.js: column lists shared by every venue (PR #114).
//
// A dataset type that more than one venue can have (trades, candles, funding) uses one shared column list
// here, starting with venue and market, so files from different venues can be stacked into one table.
// Datasets that only exist in our own recording (the 100 ms rows, the paper books) keep the engine's own
// column lists (feed.js, dashboard.js); the venue is in their folder name.
//
// A venue that lacks a column writes it blank (e.g. rpi = blank on a venue without RPI).

// Every trade. t = the venue's time, at = when it reached us (blank for history fetched later),
// side = taker side (+1 buy, -1 sell), rpi = 1 for an RPI trade (Paradex), id = the venue's trade id.
export const TRADES = ['venue', 'market', 't', 'at', 'price', 'size', 'side', 'rpi', 'id'];

// Candles (PR #115 backfill). price = which price: last, mark or index.
export const CANDLES = ['venue', 'market', 'price', 't', 'open', 'high', 'low', 'close', 'volume'];

// Funding (PR #115 backfill). rate = per funding period; rate8h = scaled to 8 h.
export const FUNDING = ['venue', 'market', 't', 'rate', 'rate8h', 'premium', 'index'];

export const SCHEMAS = { trades: TRADES, candles: CANDLES, funding: FUNDING };
