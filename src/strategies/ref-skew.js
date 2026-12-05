// strategies/ref-skew.js: a cross-venue market maker with inventory skew (slot "qmm", Thierry 5 Dec 2026). PAPER ONLY.
// A strategy file holds only its rules: no network, no keys, no storage, no clock of its own.
//
// Our own code, written from the DESIGN of the market-making example in HangukQuant's quantpylib (private: the
// design is copied, never the code). What it does, in plain words:
//   1. Fair price from the busier venue: the Binance reference (perp, else spot + gap), moved onto Paradex's level by
//      the gap between Paradex's API VAMP and Binance, smoothed over `premiumTauS` seconds. So a Binance move moves our
//      quotes at once, while the slow USD/USDT and funding gap comes from Paradex itself.
//   2. One bid and one ask of `lots` lots, `halfBps` either side of that fair price.
//   3. Inventory skew: both prices shift by tanh(q) x `skewBps`, q = position / order size. Long -> both lower (sells
//      easier, buys harder); short -> both higher. tanh keeps the shift under `skewBps` however big the position.
//   4. Never ahead of Paradex's 2nd level: the bid at or below the 2nd-best bid, the ask at or above the 2nd-best ask
//      (rows recorded for /replay hold only the best prices: there, at or behind the best price).
//   5. Unlike the example (new orders on every book change), it keeps its prices until one of them would move more
//      than `requoteBps`, so the hourly order budget is not used up.
// The plug (runner.js): want(ctx, cfg, state) returns { orders: [{ side, price, size }], note }.
import { onTick } from './fixed-spread.js';

const r8 = (x) => Math.round(x * 1e8) / 1e8;

export const refSkew = {
  name: 'ref-skew',
  label: 'Reference + skew quoter (quantpylib-style)',
  defaults: { halfBps: 6, skewBps: 4, lots: 1, requoteBps: 2, premiumTauS: 60, behindLevel2: true, tick: 0.1 },
  init: () => ({ premium: null, premAt: null, bid: null, ask: null, requotes: 0, fair: null, skewBps: 0 }),

  want(ctx, cfg, st) {
    const m = ctx.market, ref = m.reference?.price, t = ctx.t;
    if (!(ref > 0)) return { orders: [], note: 'no Binance price' };
    // 1. Paradex's premium over Binance, smoothed (needs the Paradex VAMP at least once).
    if (m.apiVamp > 0) {
      const p = m.apiVamp / ref - 1;
      if (st.premium == null) st.premium = p;
      else st.premium += (1 - Math.exp(-Math.max(0, t - st.premAt) / (cfg.premiumTauS * 1000))) * (p - st.premium);
      st.premAt = t;
    }
    if (st.premium == null) return { orders: [], note: 'waiting for the Paradex fair price' };
    const fair = st.fair = ref * (1 + st.premium);
    // 2-3. Prices with the inventory skew.
    const size = r8(cfg.lots * ctx.budget.lot);
    const q = size > 0 ? ctx.own.position / size : 0;
    const skew = st.skewBps = Math.tanh(q) * cfg.skewBps;
    let bid = fair * (1 + (-cfg.halfBps - skew) / 10_000), ask = fair * (1 + (cfg.halfBps - skew) / 10_000);
    // 4. Not ahead of Paradex's 2nd level (else the best price): this also keeps it post-only.
    // (the 2nd level is used only when it sits behind the best price: the best can come from a fresher BBO message)
    const capB = cfg.behindLevel2 && m.apiBid2 > 0 && !(m.apiBid2 >= m.apiBid) ? m.apiBid2 : m.apiBid;
    const capA = cfg.behindLevel2 && m.apiAsk2 > 0 && !(m.apiAsk2 <= m.apiAsk) ? m.apiAsk2 : m.apiAsk;
    if (capB > 0) bid = Math.min(bid, capB);
    if (capA > 0) ask = Math.max(ask, capA);
    bid = onTick(bid, cfg.tick, 'down'); ask = onTick(ask, cfg.tick, 'up');
    // 5. Keep the resting prices unless one would move more than requoteBps (or Paradex's book now crosses them).
    const moved = (a, b) => a == null || (Math.abs(a - b) / fair) * 10_000 > cfg.requoteBps;
    const crossed = (m.apiAsk > 0 && st.bid >= m.apiAsk) || (m.apiBid > 0 && st.ask <= m.apiBid);
    if (moved(st.bid, bid) || moved(st.ask, ask) || crossed) {
      if (st.bid != null) st.requotes++;
      st.bid = bid; st.ask = ask;
    }
    return {
      orders: [{ side: 'BUY', price: st.bid, size }, { side: 'SELL', price: st.ask, size }],
      note: `fair ${fair.toFixed(1)} (Binance ${ref.toFixed(1)} ${st.premium >= 0 ? '+' : ''}${(st.premium * 10_000).toFixed(1)} bp), skew ${skew.toFixed(1)} bp, ${st.bid} / ${st.ask}`,
    };
  },
};
