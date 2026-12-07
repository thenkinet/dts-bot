// slots.js: the strategy slot table of the portfolio design (architecture/dts-strategy-portfolio.pdf, PR #130+).
// One line per running strategy, like books.js for the market-making paper books. PAPER ONLY for now: a slot
// gets a paper order book (paper-oms.js: no network, no keys) and its own exchange-style records (ledger.js,
// saved under h1r:<id>:, archived hourly like the other accounts).
//
//   id        the slot's name: its records (h1r:<id>:), /strategies, and the prefix of its order ids
//   strategy  which strategy file runs (STRATEGIES below)
//   flag      the wrangler.toml setting that turns it on ("on"); off unless set
//   account   'solo' = its own paper account (judges the strategy alone); 'portfolio' = the ONE shared paper
//             account (PORTFOLIO below, build step 3): all its slots share one position limit, one hourly order
//             budget, one daily loss stop and the same Paradex trades, and may never trade with each other.
//   drill     true = a drill strategy (it misbehaves on purpose to test the guards): /replay and tests only, the
//             engine never runs it, whatever its flag says.
//   cycleMs   the cycle time (Thierry, 5 Dec): how often the strategy is asked what it wants, so how often its
//             quotes can change. Kept between 100 ms (the engine's tick) and 60 s; the hourly order budget still
//             caps how many orders that can send. Each slot (each sub-strategy) has its own.
//   moveBps   (Thierry, 5 Dec) a new cycle also starts, before cycleMs is up, once the fair price has moved this many
//             bp since the last cycle (runner.js MOVE_BPS = 2 when not set; 0 = time only). Volatile market = faster
//             cycles; the order budgets still cap what can be sent.
//   budget    maxLots: its largest position, in lots of `lot` BTC; ordersPerHour: new orders it may send in any
//             hour (its own budget); dailyLossUsd: it stops for the rest of the UTC day past this loss
//   profile   PR #140, solo slots: the Paradex profile of its paper account, 'pro' (default) or 'retail' (Paradex's
//             Retail order limits, order-budget.js); PR #166: or 'propr' (Propr's fees and request limit).
//             Portfolio slots follow the account's (PORTFOLIO.profile).
//   venue     PR #169: whose prices the slot trades on: 'paradex' (default) or 'hyperliquid' (venue-view.js; Propr)
//   settings  the strategy's own settings, on top of its defaults
//
// Families and sub-strategies (Thierry, 5 Dec 2026): a strategy FILE is a family; each slot runs it with its own
// settings, so one family can run as many sub-strategies as there are lines. Universal execution (today's maker.js)
// is the meta-strategy family that will have many slots, one per parameter combination (the 4 paper books become
// 4 of its slots, build step 6). The simple test strategies are other, independent families beside it.
//
// Adding a sub-strategy = one line here. Adding a new strategy = one file in strategies/ + one line here.
import { fixedSpread } from './strategies/fixed-spread.js';
import { badStrategy } from './strategies/bad-strategy.js';
import { oneShotTaker } from './strategies/one-shot-taker.js';
import { twapStrategy } from './strategies/twap.js';
import { trendEma } from './strategies/trend-ema.js';
import { refSkew } from './strategies/ref-skew.js';
import { makerSlot } from './strategies/maker-slot.js';
import { PAPER_BOOKS } from './books.js';

export const STRATEGIES = { 'fixed-spread': fixedSpread, 'bad-strategy': badStrategy, 'one-shot-taker': oneShotTaker, twap: twapStrategy, 'trend-ema': trendEma, 'ref-skew': refSkew, maker: makerSlot };

// Build step 3 (Thierry, 5 Dec 2026): the shared portfolio paper account, like the one real Paradex account all
// strategies will share live. Its limits are the risk layer ABOVE each strategy's own budget (layer 1) and BELOW the
// CRO veto (layer 3); each layer can only shrink what the one below allows.
//   maxLots 10 x 0.0002 BTC = 0.002 BTC = today's MAX_POSITION; dailyLossUsd 10 = today's MAX_DAILY_LOSS.
//   profile: the Paradex profile, which sets the account's new-order limits (order-budget.js, PR #140): 'pro' = our own
//   sanity cap (Paradex: only 800 requests a second); 'retail' = Paradex's 3/s, 30/min, 500/h, 2,000/day.
export const PORTFOLIO = { id: 'pf', label: 'Portfolio paper account', profile: 'pro', budget: { maxLots: 10, lot: 0.0002, dailyLossUsd: 10 } };

export const STRATEGY_SLOTS = [
  // Test strategy #1 (Thierry, 5 Dec 2026): one bid and one ask, 1 lot each, 5 bp from the VAMP fair price.
  { id: 'fsq', strategy: 'fixed-spread', flag: 'SLOT_FSQ', account: 'solo', cycleMs: 100,
    budget: { maxLots: 10, lot: 0.0002, ordersPerHour: 400, dailyLossUsd: 10 },
    settings: { halfBps: 5, requoteBps: 2, lots: 1 } },
  // Build step 3: two sub-strategies of the same family in the shared portfolio account. "pfa" has fsq's settings,
  // so fsq (alone) vs pfa (in the portfolio) shows what sharing the account changes; "pfb" quotes wider (10 bp).
  // Step 5: the design's split of the account's 10 lots: market making 6 (pfa 4 + pfb 2), trend 4 (trd).
  { id: 'pfa', strategy: 'fixed-spread', flag: 'SLOT_PFA', account: 'portfolio', cycleMs: 100,
    budget: { maxLots: 4, lot: 0.0002, ordersPerHour: 250, dailyLossUsd: 4 },
    settings: { halfBps: 5, requoteBps: 2, lots: 1 } },
  { id: 'pfb', strategy: 'fixed-spread', flag: 'SLOT_PFB', account: 'portfolio', cycleMs: 1000,
    budget: { maxLots: 2, lot: 0.0002, ordersPerHour: 150, dailyLossUsd: 2 },
    settings: { halfBps: 10, requoteBps: 3, lots: 2 } },
  // Test strategy #4 (step 5): the simple trend follower beside the quoters, in the same account. Long / short 4 lots
  // when the 5-min average of 1-min Binance closes is 3 bp past the 20-min one, flat when it shrinks under 1 bp; moves in 5
  // taker slices over 5 min. Its takers expire our quoters' orders in their way (no trading with ourselves).
  { id: 'trd', strategy: 'trend-ema', flag: 'SLOT_TRD', account: 'portfolio', cycleMs: 1000,
    budget: { maxLots: 4, lot: 0.0002, ordersPerHour: 60, dailyLossUsd: 4 },
    settings: { fastMin: 5, slowMin: 20, enterBps: 3, exitBps: 1, targetLots: 4, durationMin: 5, slices: 5, limitBps: 10 } },
  // PR #166 (Thierry, 6 Dec 2026: "Let's build it", Propr challenge): the trend follower as it would run on a $5k
  // Propr Classic 1-Step account (Thierry 6 Dec 13:11: buys the $5k), alone, on paper. Same strategy file as trd, its own settings:
  //   - Propr profile (order-budget.js): taker 4.5 bp, maker 1.5 bp (Propr support, 7 Dec: Hyperliquid's base fees, no
  //     markup), Propr's request limit, guessed 150 ms delays. Its takers cost ~9 bp a round trip, so it only enters
  //     when the fast average is 20 bp past the slow one (trd: 3 bp) and on slower averages (15 / 60 min).
  //   - Size of a $5k account: lots of 0.005 BTC, target 5 lots (0.025 BTC, ~0.45x leverage), never more than 10.
  //   - dailyLossUsd 150 = Propr's 3% of $5k: the CRO reads the paper balance from it (150 / 3% = $5,000), so its
  //     60/80/90% buffers and the 6% static drawdown ($300) are exactly the challenge's.
  // Prices (PR #169): Hyperliquid's, since Propr trades there (venue-view.js: its best bid / ask, mid as fair price;
  // takers fill at its best price); the trend signal still reads the Binance reference closes, as trd does. /replay runs
  // it on Paradex's recorded prices (the replay has no Hyperliquid book). PAPER ONLY: nothing here talks to Propr.
  { id: 'ptf', strategy: 'trend-ema', flag: 'SLOT_PTF', account: 'solo', profile: 'propr', venue: 'hyperliquid', cycleMs: 1000,
    budget: { maxLots: 10, lot: 0.005, ordersPerHour: 60, dailyLossUsd: 150 },
    settings: { fastMin: 15, slowMin: 60, enterBps: 20, exitBps: 5, targetLots: 5, durationMin: 5, slices: 5, limitBps: 10 } },
  // Build step 4: test strategies #2 and #3, the takers, each alone first (solo: judged on its own; moving one into
  // the portfolio account = account: 'portfolio' and room in the account's 10 lots).
  // #2 one-shot taker: once an hour, one taker order of 1 lot (closes its position, else buys / sells in turn).
  { id: 'tkr', strategy: 'one-shot-taker', flag: 'SLOT_TKR', account: 'solo', cycleMs: 1000,
    budget: { maxLots: 2, lot: 0.0002, ordersPerHour: 20, dailyLossUsd: 5 },
    settings: { everyMin: 60, lots: 1, limitBps: 10 } },
  // #3 TWAP: flat -> +4 lots -> flat -> -4 lots, one move an hour, each spread over 30 min in 8 taker slices.
  { id: 'twp', strategy: 'twap', flag: 'SLOT_TWP', account: 'solo', cycleMs: 1000,
    budget: { maxLots: 5, lot: 0.0002, ordersPerHour: 40, dailyLossUsd: 5 },
    settings: { targetLots: 4, everyMin: 60, durationMin: 30, slices: 8, limitBps: 10 } },
  // Thierry, 5 Dec 2026: the quantpylib-style market maker (our own code from its design, strategies/ref-skew.js),
  // alone first. Binance fair + Paradex premium, 6 bp each side, inventory skew up to 4 bp, never ahead of Paradex's
  // 2nd level. Orders of 1 lot, at most 2 lots of position. Paper only: live needs the live OMS and Thierry's go.
  { id: 'qmm', strategy: 'ref-skew', flag: 'SLOT_QMM', account: 'solo', cycleMs: 100,
    budget: { maxLots: 2, lot: 0.0002, ordersPerHour: 250, dailyLossUsd: 5 },
    settings: { halfBps: 6, skewBps: 4, lots: 1, requoteBps: 2 } },
  // PR #152 (quantpylib review item 7): the market maker as a slot FAMILY, one slot per paper book (books.js), each the
  // same quoting (maker.js) with the book's settings, on the same plug as the other strategies (runner.js, managed:
  // the maker keeps its own orders). REPLAY ONLY for now (e.g. /replay 2h SLOT_MK_PRO=on): the engine keeps running the
  // four books as before (their records and dashboard), so live nothing changes; moving them onto this plug is a
  // separate step. A maker slot quotes exactly as its book (tested).
  ...PAPER_BOOKS.map((b) => ({ id: `mk-${b.id}`, strategy: 'maker', family: 'maker', book: b.id, flag: `SLOT_MK_${b.id.toUpperCase()}`, account: 'solo',
    replayOnly: true, cycleMs: 100, budget: { maxLots: 10, lot: 0.0002, ordersPerHour: 0, dailyLossUsd: 10 }, settings: { ...b.env } })),
  // Test strategy #5, the "bad strategy" drill: breaks every rule on purpose (strategies/bad-strategy.js). DRILL:
  // /replay and tests only (e.g. /replay 2h SLOT_BAD=on SLOT_PFA=on), never in the engine.
  { id: 'bad', strategy: 'bad-strategy', flag: 'SLOT_BAD', account: 'portfolio', drill: true, cycleMs: 100,
    budget: { maxLots: 4, lot: 0.0002, ordersPerHour: 200, dailyLossUsd: 2 },
    settings: {} },
];

// The slots that run with these settings (each only when its flag is "on"). Drill slots only when asked for
// ({ drills: true }: /replay and tests); the engine never asks.
// PR #152: replay-only slots (the maker family) likewise only when asked for.
export const runningSlots = (env, { drills = false } = {}) => STRATEGY_SLOTS.filter((s) => env[s.flag] === 'on' && STRATEGIES[s.strategy] && (drills || (!s.drill && !s.replayOnly)));
// The slots that can run in the engine (so have saved records); drill slots never do.
export const SLOT_IDS = STRATEGY_SLOTS.filter((s) => !s.drill && !s.replayOnly).map((s) => s.id);
