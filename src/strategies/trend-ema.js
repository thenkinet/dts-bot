// strategies/trend-ema.js: test strategy #4 of the portfolio design (build step 5), a simple trend follower. PAPER ONLY.
// A strategy file holds only its rules: no network, no keys, no storage, no clock of its own.
//
// What it does: it reads two averages of the 1-minute closes of the Binance reference (the perp, else spot + gap) from
// the shared indicators (ctx.ind, indicators.js, PR #148): a fast one (`fastMin` minutes) and a slow one (`slowMin`).
// When the fast average is more than `enterBps` above the
// slow one, it wants to be long `targetLots`; more than `enterBps` below, short; when the gap shrinks back under
// `exitBps` it wants to be flat. It moves to what it wants in TWAP slices (twap.js: `slices` taker orders over `durationMin`
// minutes, limit `limitBps` beyond Paradex's best price, one try per slice). Until there are `slowMin` minute closes it does nothing.
//
// Beside the quoter in the shared account (build step 5): its taker orders ask the exchange to EXPIRE our own resting
// order in the way (stp 'expire-maker', portfolio.js), so it can still trade when our own quoter is the best price.
// PR #148: the closes are the shared indicators' (sampled every 100 ms tick, saved once a minute by the engine), so
// after a restart of under 10 minutes it does not warm up again.
import { twapWanted, twapSlice, catchUp } from '../twap.js';

const MIN = 60_000;
const r8 = (x) => Math.round(x * 1e8) / 1e8;

export const trendEma = {
  name: 'trend-ema',
  label: 'Trend follower (EMA)',
  defaults: { fastMin: 5, slowMin: 20, enterBps: 3, exitBps: 1, targetLots: 4, durationMin: 5, slices: 5, limitBps: 10 },
  init: () => ({ fast: null, slow: null, closes: 0, side: 0, gapBps: null, goal: 0, start: 0, from: 0, tried: 0, flips: 0 }),

  want(ctx, cfg, st) {
    const lot = ctx.budget.lot, own = ctx.own, ind = ctx.ind;
    if (!ind) return { orders: [], note: 'no shared indicators' };
    // 1. The averages, on 1-minute closes (shared indicators).
    st.closes = ind.count();
    if (st.closes < cfg.slowMin) return { orders: [], note: `warming up: ${st.closes} of ${cfg.slowMin} minute closes` };
    st.fast = ind.ema(cfg.fastMin); st.slow = ind.ema(cfg.slowMin);
    // 2. Which way: enter past ±enterBps, back to flat when the gap shrinks under exitBps.
    const gap = st.gapBps = ((st.fast - st.slow) / st.slow) * 10_000;
    let side = st.side;
    if (gap > cfg.enterBps) side = 1;
    else if (gap < -cfg.enterBps) side = -1;
    else if ((st.side > 0 && gap < cfg.exitBps) || (st.side < 0 && gap > -cfg.exitBps)) side = 0;
    const goal = r8(side * cfg.targetLots * lot);
    if (side !== st.side || goal !== st.goal) {
      if (side !== st.side) st.flips++;
      st.side = side; st.goal = goal; st.start = own.position; st.from = ctx.t; st.tried = 0;
    }
    const note = `fast ${st.fast.toFixed(1)} vs slow ${st.slow.toFixed(1)} (${gap.toFixed(1)} bp): wants ${side > 0 ? 'long' : side < 0 ? 'short' : 'flat'} ${goal} BTC, holds ${own.position}`;
    // 3. Get there in slices.
    const spec = { from: st.from, durationMs: cfg.durationMin * MIN, slices: cfg.slices, t: ctx.t };
    const wanted = twapWanted({ ...spec, start: st.start, goal, lot });
    const slice = twapSlice(spec);
    const go = slice > st.tried && ctx.market.apiVamp > 0 ? catchUp(wanted, own.position, own.pendingTakes, lot) : null;
    if (go) st.tried = slice;
    return { orders: [], take: go ? [{ ...go, limitBps: cfg.limitBps, stp: 'expire-maker' }] : [], note };
  },
};
