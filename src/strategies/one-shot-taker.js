// strategies/one-shot-taker.js: test strategy #2 of the portfolio design (build step 4). PAPER ONLY.
// A strategy file holds only its rules: no network, no keys, no storage, no clock of its own.
//
// What it does: once every `everyMin` minutes it takes liquidity ONCE: a taker order (IOC) of `lots` lots, with a
// price limit `limitBps` beyond Paradex's best price when sent (worse than that, nothing fills). When it holds a position it closes it;
// when flat it buys in even periods and sells in odd ones. So it trades a known size at known times, and its records
// test the taker path (fees, IOC misses, records marked TAKER) end to end. It never rests an order.

export const oneShotTaker = {
  name: 'one-shot-taker',
  label: 'One-shot taker',
  defaults: { everyMin: 60, lots: 1, limitBps: 10 },
  init: () => ({ period: null, shots: 0 }),

  want(ctx, cfg, st) {
    const fair = ctx.market.apiVamp, lot = ctx.budget.lot, own = ctx.own;
    const k = Math.floor(ctx.t / (cfg.everyMin * 60_000));
    if (k === st.period) return { orders: [], note: `waiting for the next shot (every ${cfg.everyMin} min)` };
    if (!(fair > 0)) return { orders: [], note: 'no fair price yet' };
    if (Math.abs(own.pendingTakes) > 1e-12) return { orders: [], note: 'a shot is on its way' };
    st.period = k; st.shots++;
    const pos = own.position;
    const side = pos > 1e-12 ? 'SELL' : pos < -1e-12 ? 'BUY' : k % 2 === 0 ? 'BUY' : 'SELL';
    const size = Math.abs(pos) > 1e-12 ? Math.abs(pos) : Math.round(cfg.lots * lot * 1e8) / 1e8;
    return { orders: [], take: [{ side, size, limitBps: cfg.limitBps }], note: `shot ${st.shots}: ${side === 'BUY' ? 'buy' : 'sell'} ${size} BTC now (limit ${cfg.limitBps} bp from fair)` };
  },
};
