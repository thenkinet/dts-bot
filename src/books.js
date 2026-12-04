// books.js: the live paper books, in one table (PR #118). Each runs the same quoting (maker.js) on its own
// paper order book (paper-oms.js: no network, no keys), with a few settings changed. PAPER ONLY.
//
//   id      the book's name in ?book=, /quotes and the dashboard (labels in dashboard.js BOOK_LABEL)
//   flag    the wrangler.toml setting that drops it when "off" (the Pro only book always runs)
//   env     the settings changed for this book, on top of wrangler.toml
//   rpi     its paper book also charges the RPI maker fee (RPI orders in the Retail book)
//
// Adding or dropping a book is one line here (plus its key prefixes in dashboard.js).
export const PAPER_BOOKS = [
  // The main book: Pro only quoting, hanging exit (PR #60).
  { id: 'pro', flag: null, env: {}, rpi: false },
  // PR #94 (Thierry): "Pro + RPI", the same quoting plus RPI orders in the Retail book, filled only by RPI trades
  // through their price. Its own position and PnL.
  { id: 'rpi', flag: 'QUOTE_RPI_BOOK', env: { QUOTE_RPI: 'on' }, rpi: true },
  // PR #100 (Thierry): "No hanging exit": Pro only quoting, no exit order; positions close only through the skewed
  // ladder (QUOTE_EXIT_MODE none). Martingale and the last resort as in the other books.
  { id: 'nohang', flag: 'QUOTE_NOHANG_BOOK', env: { QUOTE_RPI: 'off', QUOTE_EXIT_MODE: 'none' }, rpi: false },
  // PR #107 (Thierry): "Pro + RPI, no hanging exit": the Pro + RPI book with no exit order.
  { id: 'rpinohang', flag: 'QUOTE_RPI_NOHANG_BOOK', env: { QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'none' }, rpi: true },
];

// The books that run with these settings (the Pro only book always; the others unless their flag is "off").
export const runningBooks = (env) => PAPER_BOOKS.filter((b) => !b.flag || env[b.flag] !== 'off');
