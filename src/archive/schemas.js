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

// PR #167: best bid/ask at each change (Hyperliquid). t = the venue's time, at = when it reached us.
export const BBO = ['venue', 'market', 't', 'at', 'bid', 'ask', 'bid_size', 'ask_size'];

// PR #167: open interest and funding of a perp, one line when something changed (at most one a second). open_interest in
// coins (BTC); funding = the venue's rate per its own period (Hyperliquid 1 h, Binance and Paradex 8 h); funding_8h =
// scaled to 8 h so venues compare; mark, index (Hyperliquid: its oracle price); premium = mark / index - 1 or the venue's.
export const CONTEXT = ['venue', 'market', 't', 'at', 'open_interest', 'funding', 'funding_8h', 'mark', 'index', 'premium'];

// PR #194: each venue's clock vs ours, one line a minute (src/clock-watch.js). offset_ms = venue clock minus ours (NTP
// style, best of 3), err_ms = at most that wrong, age_ms = median "at - t" of its live best bid/ask, delay_ms =
// age_ms + offset_ms (one-way delay with the clock gap removed), same_stamp_pct = share of arrivals sharing a stamp.
export const CLOCK = ['venue', 'market', 't', 'offset_ms', 'err_ms', 'rtt_ms', 'age_ms', 'delay_ms', 'same_stamp_pct'];

// Candles (PR #115 backfill). price = which price: last, mark or index.
export const CANDLES = ['venue', 'market', 'price', 't', 'open', 'high', 'low', 'close', 'volume'];

// Funding (PR #115 backfill). rate = per funding period; rate8h = scaled to 8 h.
export const FUNDING = ['venue', 'market', 't', 'rate', 'rate8h', 'premium', 'index'];

// PR #122 (Thierry): trading records as an exchange account shows them, the same for our real account and each
// paper book (ledger.js), so they stack and compare. account = paradex (real) or the paper book's name.
// Statuses and reasons in Paradex's words: NEW / OPEN / CLOSED; FILLED, USER_CANCELED ...
export const ORDER_HISTORY = ['venue', 'market', 'account', 't', 'order_id', 'status', 'side', 'type', 'price', 'size', 'remaining', 'flags', 'reason'];
export const TRADE_HISTORY = ['venue', 'market', 'account', 't', 'fill_id', 'order_id', 'side', 'price', 'size', 'fee', 'liquidity', 'rpi'];
export const POSITIONS = ['venue', 'market', 'account', 't', 'size', 'avg_entry', 'mark', 'upnl', 'realised', 'fees'];
export const OPEN_ORDERS = ['venue', 'market', 'account', 't', 'order_id', 'side', 'type', 'price', 'size', 'remaining', 'flags', 'placed'];

// PR #122: the technical log (logbook.js). level = critical / error / warning / info; detail = the line's fields (JSON).
export const LOGS = ['t', 'level', 'where', 'event', 'detail'];

// A CSV cell: quoted when it holds a comma, a quote or a line break (the log's JSON detail does).
export const csvCell = (v) => {
  if (v == null || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const SCHEMAS = { trades: TRADES, bbo: BBO, context: CONTEXT, clock: CLOCK, candles: CANDLES, funding: FUNDING, orderHistory: ORDER_HISTORY, tradeHistory: TRADE_HISTORY, positions: POSITIONS, openOrders: OPEN_ORDERS, logs: LOGS };
