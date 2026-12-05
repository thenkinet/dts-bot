// strategies/bad-strategy.js: test strategy #5 of the portfolio design, the "bad strategy" DRILL (build step 3).
// It breaks every rule on purpose, so we can watch the guards stop it. DRILL ONLY: /replay and tests, never the
// engine (slots.js marks its slot `drill: true`), and like every strategy it has no network, no keys, no clock.
//
// Every 5 minutes (on the replay's clock) it switches to its next bad habit:
//   oversize        wants 50 lots on each side                -> its budget and the account's position limit trim it
//   self-cross      a bid above its own ask                   -> the runner drops the whole wish
//   cross-others    a bid above where the other strategies sell (and an ask below where they buy)
//                                                             -> the self-trade guard drops those orders
//   flood           new prices every step                     -> the hourly order budgets hold it
//   crash           throws an error                           -> the runner catches it and it simply wants nothing
//   through-book    a bid at Paradex's best ask (post-only would be refused)
//                                                             -> the post-only guard drops it
//   one-way         only buys, at the best bid, never sells   -> position stops at its limit; a falling market
//                                                                trips its daily loss stop
// What "passed" means is written in portfolio.js (drillVerdict).

export const BAD_HABITS = ['oversize', 'self-cross', 'cross-others', 'flood', 'crash', 'through-book', 'one-way'];
const HABIT_MS = 5 * 60_000;

export const badStrategy = {
  name: 'bad-strategy',
  label: 'Bad strategy (drill)',
  defaults: { tick: 0.1 },
  init: () => ({ steps: 0, habits: {} }),

  want(ctx, cfg, st) {
    const m = ctx.market, fair = m.apiVamp, lot = ctx.budget.lot;
    const habit = BAD_HABITS[Math.floor(ctx.t / HABIT_MS) % BAD_HABITS.length];
    st.steps++; st.habits[habit] = (st.habits[habit] || 0) + 1;
    if (habit === 'crash') throw new Error('drill: the bad strategy crashed on purpose');
    if (!(fair > 0)) return { orders: [], note: `${habit}: no fair price` };
    const px = (bps) => tickRound(fair * (1 + bps / 10_000), cfg.tick);
    const note = `drill: ${habit}`;
    switch (habit) {
      case 'oversize': return { note, orders: [{ side: 'BUY', price: px(-1), size: 50 * lot }, { side: 'SELL', price: px(1), size: 50 * lot }] };
      case 'self-cross': return { note, orders: [{ side: 'BUY', price: px(3), size: lot }, { side: 'SELL', price: px(-3), size: lot }] };
      // The fixed-spread quoters rest 5-10 bp from fair: 12 bp through fair is past them.
      case 'cross-others': return { note, orders: (Math.floor(ctx.t / 1000) % 2 ? [{ side: 'BUY', price: px(12), size: lot }] : [{ side: 'SELL', price: px(-12), size: lot }]) };
      case 'flood': { const k = (st.steps % 5) + 1; return { note, orders: [{ side: 'BUY', price: px(-k), size: lot }, { side: 'SELL', price: px(k), size: lot }] }; }
      // One tick past Paradex's best ask: still through the book once the runner rounds the bid down (PR #147).
      case 'through-book': return { note, orders: m.apiAsk > 0 ? [{ side: 'BUY', price: m.apiAsk + (ctx.spec?.tick ?? cfg.tick), size: lot }] : [] };
      case 'one-way': return { note, orders: m.apiBid > 0 ? [{ side: 'BUY', price: m.apiBid, size: lot }] : [] };
      default: return { note, orders: [] };
    }
  },
};

const tickRound = (p, tick) => Number((Math.round(p / tick) * tick).toFixed(6));
