// strategies/maker-slot.js: the market maker (maker.js, the four paper books' quoting) as a strategy slot (quantpylib
// review item 7, PR #152). PAPER ONLY. A strategy file holds only its rules: no network, no keys, no storage.
//
// The maker is a "managed" strategy: it keeps its own orders (quotes, hanging exits, martingale, fast cancel), so the
// runner (runner.js) hands it the slot's paper order book and passes every event straight on (the 100 ms tick, every
// Binance price, every Binance flow row, every fill) instead of asking it what it wants. Nothing in its rules changes:
// the same Maker, the same settings rule (maker.js makerConfig), so a maker slot quotes exactly as the matching paper
// book (tested on /replay: the same fills and PnL as the book's row).
// cfg = the slot's settings: the wrangler.toml-style QUOTE_ settings changed for this book (books.js env), on top of
// the settings the runner is given (env).
import { Maker, makerConfig } from '../maker.js';

export const makerSlot = {
  name: 'maker',
  label: 'Market maker (the paper books\' quoting)',
  manages: true,
  defaults: {},
  create(cfg, { market, oms, now, signal, veto, log, env = {} }) {
    return new Maker(makerConfig({ ...env, ...cfg }), { market, oms, now, signal, veto, log });
  },
};
