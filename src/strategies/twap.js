// strategies/twap.js: test strategy #3 of the portfolio design (build step 4). PAPER ONLY.
//
// What it does: it moves its position step by step, the way an execution desk works a big order. In a cycle of 4
// periods of `everyMin` minutes it goes flat -> +targetLots -> flat -> -targetLots -> flat; within each period the
// move is spread evenly over `durationMin` minutes in `slices` taker orders (twap.js), each with a price limit
// `limitBps` beyond Paradex's best price when sent. A slice that misses (price beyond the limit) is caught up by the next one (one try per slice,
// so a market past the limit does not burn the hourly order budget). It never rests an
// order. It tests the "position I want" helper that universal execution will later use to steer towards q*.
import { twapWanted, twapSlice, catchUp } from '../twap.js';

export const twapStrategy = {
  name: 'twap',
  label: 'TWAP',
  defaults: { targetLots: 4, everyMin: 60, durationMin: 30, slices: 8, limitBps: 10 },
  init: () => ({ period: null, start: 0, goal: 0, from: 0, tried: 0 }),

  want(ctx, cfg, st) {
    const lot = ctx.budget.lot, own = ctx.own, periodMs = cfg.everyMin * 60_000;
    const k = Math.floor(ctx.t / periodMs);
    if (k !== st.period) {
      st.period = k; st.from = k * periodMs; st.start = own.position; st.tried = 0;
      st.goal = Math.round([cfg.targetLots, 0, -cfg.targetLots, 0][((k % 4) + 4) % 4] * lot * 1e8) / 1e8;
    }
    const wanted = twapWanted({ start: st.start, goal: st.goal, from: st.from, durationMs: cfg.durationMin * 60_000, slices: cfg.slices, t: ctx.t, lot });
    const note = `period goal ${st.goal} BTC by ${cfg.durationMin} min, now ${own.position} (want ${wanted})`;
    if (!(ctx.market.apiVamp > 0)) return { orders: [], note: `${note}; no fair price` };
    const slice = twapSlice({ from: st.from, durationMs: cfg.durationMin * 60_000, slices: cfg.slices, t: ctx.t });
    const go = slice > st.tried ? catchUp(wanted, own.position, own.pendingTakes, lot) : null;
    if (go) st.tried = slice;
    return { orders: [], take: go ? [{ ...go, limitBps: cfg.limitBps }] : [], note };
  },
};
