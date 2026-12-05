// strategies/fixed-spread.js: test strategy #1 of the portfolio design (architecture/dts-strategy-portfolio.pdf).
// PAPER ONLY. A strategy file holds only its rules: no network, no keys, no storage, no clock of its own.
//
// What it does: one bid and one ask, `lots` lots each, `halfBps` from the fair price (Paradex API VAMP). It keeps
// the same prices until the fair price has moved more than `requoteBps` from where it last quoted, so every order
// can be predicted by hand: any surprise in its records is a bug in the plumbing (runner, OMS, records), not in
// the strategy. No skew, no exits: its budget alone stops it adding beyond its maximum position.
//
// The plug (runner.js): want(ctx, cfg, state) returns { orders: [{ side, price, size }], note }.
import { onTick as specOnTick } from '../market-spec.js';

export const fixedSpread = {
  name: 'fixed-spread',
  label: 'Fixed-spread quoter',
  // PR #145: the tick is Paradex's (ctx.spec, market-spec.js); a `tick` setting would override it (tests only).
  defaults: { halfBps: 5, requoteBps: 2, lots: 1 },
  init: () => ({ anchor: null, requotes: 0 }),

  want(ctx, cfg, st) {
    const m = ctx.market, fair = m.apiVamp;
    if (!(fair > 0)) return { orders: [], note: 'no fair price yet' };
    if (st.anchor == null || (Math.abs(fair - st.anchor) / st.anchor) * 10_000 > cfg.requoteBps) {
      if (st.anchor != null) st.requotes++;
      st.anchor = fair;
    }
    const tick = cfg.tick ?? ctx.spec?.tick ?? 0.1, size = Math.round(cfg.lots * ctx.budget.lot * 1e8) / 1e8;
    let bid = onTick(st.anchor * (1 - cfg.halfBps / 10_000), tick, 'down');
    let ask = onTick(st.anchor * (1 + cfg.halfBps / 10_000), tick, 'up');
    // Post-only: never at or through the other side of Paradex's book (it would be refused).
    if (m.apiAsk > 0 && bid >= m.apiAsk) bid = onTick(m.apiAsk - tick, tick, 'down');
    if (m.apiBid > 0 && ask <= m.apiBid) ask = onTick(m.apiBid + tick, tick, 'up');
    return {
      orders: [{ side: 'BUY', price: bid, size }, { side: 'SELL', price: ask, size }],
      note: `fair ${fair.toFixed(1)}, quoting around ${st.anchor.toFixed(1)} ± ${cfg.halfBps} bp`,
    };
  },
};

// A price on Paradex's tick: rounded down (bids) or up (asks), without float noise. PR #145: the one rule in
// market-spec.js; 'down' / 'up' kept for this file's callers.
export function onTick(p, tick, way) { return specOnTick(p, tick, way === 'up' ? 'SELL' : 'BUY'); }
