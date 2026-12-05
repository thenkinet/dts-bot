// slots.js: the strategy slot table of the portfolio design (architecture/dts-strategy-portfolio.pdf, PR #130+).
// One line per running strategy, like books.js for the market-making paper books. PAPER ONLY for now: a slot
// gets a paper order book (paper-oms.js: no network, no keys) and its own exchange-style records (ledger.js,
// saved under h1r:<id>:, archived hourly like the other accounts).
//
//   id        the slot's name: its records (h1r:<id>:), /strategies, and the prefix of its order ids
//   strategy  which strategy file runs (STRATEGIES below)
//   flag      the wrangler.toml setting that turns it on ("on"); off unless set
//   account   'solo' = its own paper account (judges the strategy alone). A shared 'portfolio' paper account
//             comes with the risk gate (build step 3).
//   cycleMs   the cycle time (Thierry, 5 Dec): how often the strategy is asked what it wants, so how often its
//             quotes can change. Kept between 100 ms (the engine's tick) and 60 s; the hourly order budget still
//             caps how many orders that can send. Each slot (each sub-strategy) has its own.
//   budget    maxLots: its largest position, in lots of `lot` BTC; ordersPerHour: new orders it may send in any
//             hour; dailyLossUsd: it stops for the rest of the UTC day past this loss
//   settings  the strategy's own settings, on top of its defaults
//
// Families and sub-strategies (Thierry, 5 Dec 2026): a strategy FILE is a family; each slot runs it with its own
// settings, so one family can run as many sub-strategies as there are lines. Universal execution (today's maker.js)
// is the meta-strategy family that will have many slots, one per parameter combination (the 4 paper books become
// 4 of its slots, build step 6). The simple test strategies are other, independent families beside it.
//
// Adding a sub-strategy = one line here. Adding a new strategy = one file in strategies/ + one line here.
import { fixedSpread } from './strategies/fixed-spread.js';

export const STRATEGIES = { 'fixed-spread': fixedSpread };

export const STRATEGY_SLOTS = [
  // Test strategy #1 (Thierry, 5 Dec 2026): one bid and one ask, 1 lot each, 5 bp from the VAMP fair price.
  { id: 'fsq', strategy: 'fixed-spread', flag: 'SLOT_FSQ', account: 'solo', cycleMs: 100,
    budget: { maxLots: 10, lot: 0.0002, ordersPerHour: 400, dailyLossUsd: 10 },
    settings: { halfBps: 5, requoteBps: 2, lots: 1 } },
];

// The slots that run with these settings (each only when its flag is "on").
export const runningSlots = (env) => STRATEGY_SLOTS.filter((s) => env[s.flag] === 'on' && STRATEGIES[s.strategy]);
export const SLOT_IDS = STRATEGY_SLOTS.map((s) => s.id);
