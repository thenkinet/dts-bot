// portfolio.js: the shared portfolio paper account of the portfolio design (architecture/dts-strategy-portfolio.pdf,
// build step 3). PAPER AND REPLAY ONLY: nothing here talks to Paradex.
//
// Live, every strategy will trade in ONE Paradex account. This is its paper twin: the slots marked
// account: 'portfolio' (slots.js) keep their own paper order book (so each still has its own position, PnL and
// records), and this account sits above them:
//   - Same liquidity: one Paradex trade fills our orders across ALL its strategies, best price first, so two
//     strategies cannot both be filled by the same trade (each solo account can).
//   - Risk layer 2, the account limits (layer 1 = each strategy's own budget, runner.js; layer 3 = the CRO veto):
//       position   the account's position, plus what the other strategies' resting orders could still add, never
//                  past the account's maximum. Orders that reduce the account's position always fit.
//       orders     one count of new orders for all of them, by the account's Paradex profile (order-budget.js,
//                  PR #140): Retail = Paradex's 3/s, 30/min, 500/h, 2,000/day; Pro = our own sanity cap.
//       daily loss past the account's loss in a UTC day, every strategy stops for the rest of the day.
//     Each layer can only shrink what the one below allows; the CRO veto's size factor shrinks the account's too.
//   - Self-trade guard: a strategy may not rest a bid at or above another strategy's ask (or an ask at or below
//     another's bid): on Paradex the two would trade with each other, paying fees for nothing. The order is dropped.
//     (Paradex also offers self-trade prevention; which modes our account has is UNVERIFIED.)
//   - Watch: every step it checks that no two of its strategies' orders cross; "crossed" should always stay 0.
// Light on purpose (the engine's tick, 5 Dec): a few additions per strategy step, nothing per market message.
import { PORTFOLIO } from './slots.js';
import { OrderBudget, PROFILE_NOTE, applyProfile } from './order-budget.js';

const EPS = 1e-9;
const r8 = (x) => Math.round(x * 1e8) / 1e8;
const DAY = 86_400_000;

// The orders of one paper book that are on the exchange at t (resting, or cancelled but the cancel not landed).
const inBook = (oms, t) => [...oms.orders.values()].filter((o) => o.cancelAt == null || t < o.cancelAt);

export class Portfolio {
  constructor(cfg = PORTFOLIO, { exchange = null, log = null } = {}) {
    this.cfg = cfg; this.id = cfg.id; this.exchange = exchange; this.log = log;
    this.members = [];
    this.orders = new OrderBudget(cfg.profile || 'pro');   // PR #140: per Paradex profile
    this.day = null; this.dayStartPnl = 0; this.stoppedFor = null;
    this.startedAt = null;
    this.stats = { selfTrade: 0, stpExpired: 0, trimmed: 0, rateHeld: 0, lossStops: 0, crossed: 0, maxOrdersHour: 0, maxAbsPos: 0, peak: 0, maxDrawdown: 0, sharedTrades: 0 };
    this.onTrade = this.onTrade.bind(this);
  }

  // A runner joins the account (runner.js calls the account's guards when runner.account is set).
  join(runner) {
    this.members.push(runner); runner.account = this; this.exchange ||= runner.oms.exchange;
    applyProfile(runner.oms, this.orders.profile);   // Retail: 0% maker and taker, and the ~315 ms speed bump (PR #144)
    return runner;
  }

  position() { let p = 0; for (const r of this.members) p += r.oms.position; return r8(p); }
  pnl(px) { if (!(px > 0)) return null; let v = 0; for (const r of this.members) v += r.oms.pnl(px); return v; }
  fees() { let v = 0; for (const r of this.members) v += r.oms.fees; return v; }
  maxPos(sizeMult = 1) { const B = this.cfg.budget; return r8((B.maxLots ?? 0) * (B.lot || 0.0002) * Math.max(0, Math.min(1, sizeMult ?? 1))); }

  // Step 1 of a member's step: may the account trade at all? (its daily loss). Returns a reason or null.
  blocked(t, px) {
    if (this.startedAt == null) this.startedAt = t;
    const pnl = this.pnl(px), s = this.stats;
    if (pnl != null) { s.peak = Math.max(s.peak, pnl); s.maxDrawdown = Math.max(s.maxDrawdown, s.peak - pnl); }
    const day = Math.floor(t / DAY);
    if (day !== this.day) { this.day = day; this.dayStartPnl = pnl ?? 0; this.stoppedFor = null; }
    if (this.stoppedFor === day) return 'account daily loss limit';
    const lim = this.cfg.budget.dailyLossUsd ?? 0;
    if (pnl != null && lim > 0 && pnl - this.dayStartPnl <= -lim) {
      this.stoppedFor = day; s.lossStops++;
      this.log?.({ event: 'portfolio.loss_stop', account: this.id, pnlDay: pnl - this.dayStartPnl });
      return 'account daily loss limit';
    }
    return null;
  }

  // Risk layer 2 on a member's wish (already trimmed to its own budget): self-trade guard, then the account's room.
  trim(runner, orders, t, sizeMult = 1) { return this.admit(runner, { orders }, t, sizeMult).orders; }

  // Build step 4: + taker orders (they go first). A taker order's price limit is kept short of our other strategies'
  // resting orders (a buy limit below their lowest ask), so on Paradex it could never trade with them.
  admit(runner, { orders = [], takes = [] }, t, sizeMult = 1) {
    const s = this.stats;
    let othersBid = -Infinity, othersAsk = Infinity, othersBuy = 0, othersSell = 0, ownPending = { BUY: 0, SELL: 0 };
    for (const r of this.members) {
      for (const o of inBook(r.oms, t)) {
        if (r === runner) { if (o.cancelAt != null) ownPending[o.side] += o.remaining; continue; }
        if (o.side === 'BUY') { othersBid = Math.max(othersBid, o.price); othersBuy += o.remaining; } else { othersAsk = Math.min(othersAsk, o.price); othersSell += o.remaining; }
      }
      for (const k of r.oms.takes || []) { if (k.side === 'BUY') { if (r === runner) ownPending.BUY += k.remaining; else othersBuy += k.remaining; } else if (r === runner) ownPending.SELL += k.remaining; else othersSell += k.remaining; }
    }
    const P = this.position(), max = this.maxPos(sizeMult);
    // Worst case: every order of the others, and our own cancels not landed yet, fill.
    const room = { BUY: max - P - othersBuy - ownPending.BUY, SELL: max + P - othersSell - ownPending.SELL };
    const outTakes = [];
    for (const k0 of takes) {
      const k = { ...k0 };
      if (k.stp === 'expire-maker') {
        // Step 5, like Paradex's self-trade prevention "expire maker" (whether our account has it: UNVERIFIED): our
        // other strategies' resting orders that this take would reach are cancelled first (11 ms, before the take
        // arrives at 14 ms), so it trades with the market, never with us.
        k.expire = [];
        for (const r of this.members) {
          if (r === runner) continue;
          for (const o of r.oms.resting()) {
            if ((k.side === 'BUY' && o.side === 'SELL' && o.price <= k.limitPx + EPS) || (k.side === 'SELL' && o.side === 'BUY' && o.price >= k.limitPx - EPS)) k.expire.push({ oms: r.oms, id: o.id });
          }
        }
        if (k.expire.length) { s.stpExpired = (s.stpExpired || 0) + k.expire.length; runner.stats.stpExpired = (runner.stats.stpExpired || 0) + k.expire.length; }
      } else if (k.side === 'BUY' && othersAsk < Infinity && !(k.limitPx < othersAsk - EPS)) { k.limitPx = runner.spec.price(othersAsk - runner.spec.tick, 'BUY'); s.selfTrade++; runner.stats.selfTrade = (runner.stats.selfTrade || 0) + 1; }
      else if (k.side === 'SELL' && othersBid > -Infinity && !(k.limitPx > othersBid + EPS)) { k.limitPx = runner.spec.price(othersBid + runner.spec.tick, 'SELL'); s.selfTrade++; runner.stats.selfTrade = (runner.stats.selfTrade || 0) + 1; }
      if (k.size <= room[k.side] + EPS) { room[k.side] -= k.size; outTakes.push(k); } else { s.trimmed++; runner.stats.accountTrimmed = (runner.stats.accountTrimmed || 0) + 1; }
    }
    const out = [];
    for (const o of orders) {
      if ((o.side === 'BUY' && o.price >= othersAsk - EPS) || (o.side === 'SELL' && o.price <= othersBid + EPS)) {
        s.selfTrade++; runner.stats.selfTrade = (runner.stats.selfTrade || 0) + 1; continue;
      }
      if (o.size <= room[o.side] + EPS) { room[o.side] -= o.size; out.push(o); } else { s.trimmed++; runner.stats.accountTrimmed = (runner.stats.accountTrimmed || 0) + 1; }
    }
    return { orders: out, takes: outTakes };
  }

  // The account's order limits (its profile's windows): would n more new orders fit? The window they would break
  // ('a second', 'an hour' ...), or null. (Checked by the runner after its own budget.)
  rateFull(t, n) {
    const w = this.orders.full(t, n);
    if (w) this.stats.rateHeld++;
    return w;
  }
  placed(t, n = 1) { this.orders.add(t, n); this.stats.maxOrdersHour = this.orders.peak['an hour'] ?? 0; }

  // After a member's step: do any two of its strategies' orders cross? (They must not: the guard should stop it.)
  // Also keeps the account's largest position.
  watch(t) {
    const s = this.stats;
    s.maxAbsPos = Math.max(s.maxAbsPos, Math.abs(this.position()));
    if (this.members.length < 2) return;
    const best = this.members.map((r) => {
      let bid = -Infinity, ask = Infinity;
      for (const o of inBook(r.oms, t)) { if (o.side === 'BUY') bid = Math.max(bid, o.price); else ask = Math.min(ask, o.price); }
      return { bid, ask };
    });
    for (let i = 0; i < best.length; i++) for (let j = 0; j < best.length; j++) {
      if (i !== j && best[i].bid >= best[j].ask - EPS) { s.crossed++; this.log?.({ event: 'portfolio.crossed', account: this.id }); return; }
    }
  }

  // One Paradex trade against the whole account: the paper exchange matches it against all our strategies' orders
  // together (best price first), then each fill is booked in its own strategy's paper book.
  onTrade(tr) {
    const t = tr.at, owner = new Map(), all = [];
    for (const r of this.members) { r.oms.sweep(t); for (const o of r.oms.orders.values()) { owner.set(o, r.oms); all.push(o); } }
    if (!all.length || !this.exchange) return [];
    const hits = this.exchange.matchTrade(all, tr);
    if (new Set(hits.map((h) => owner.get(h.o))).size > 1) this.stats.sharedTrades++;
    const out = [];
    for (const { o, q } of hits) {
      const oms = owner.get(o), f = oms.fill(o, q, t, 'trade');
      out.push(f);
      try { oms.onFill?.(f); } catch { /* a strategy's reaction never breaks the book */ }
    }
    return out;
  }

  status(t, px) {
    const B = this.cfg.budget;
    return { id: this.id, label: this.cfg.label, budget: B, members: this.members.map((r) => r.slot.id),
      upMs: this.startedAt == null ? 0 : t - this.startedAt,
      position: this.position(), pnl: this.pnl(px), fees: this.fees(), mark: px ?? null,
      profile: this.orders.profile, orderLimits: this.orders.status(t).limits,
      ordersLastHour: this.orders.lastHour(t), stoppedToday: this.stoppedFor === Math.floor(t / DAY),
      stats: { ...this.stats, maxAbsPos: Math.max(this.stats.maxAbsPos, Math.abs(this.position())) } };
  }
}

// The account part of /strategies.
export function describePortfolio(st) {
  if (!st) return '';
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const b = st.budget, s = st.stats;
  return [
    `${st.label} "${st.id}" (strategies ${st.members.join(', ') || 'none'}), up ${Math.round(st.upMs / 60_000)} min`,
    `  Limits for all of them together: max ${b.maxLots} lots of ${b.lot} BTC, stops after -$${b.dailyLossUsd} in a UTC day; new orders (${PROFILE_NOTE[st.profile] || st.profile}): ${st.orderLimits.map((w) => `${w.max.toLocaleString('en-US')} ${w.label}`).join(', ')}`,
    `  Now: position ${n(st.position, 4)} BTC (largest ${n(s.maxAbsPos, 4)}), PnL ${n(st.pnl, 2)} USD after ${n(st.fees, 3)} fees, worst drawdown ${n(s.maxDrawdown, 2)} USD, ${st.ordersLastHour} new orders in the last hour (most ${s.maxOrdersHour})${st.stoppedToday ? ', STOPPED for today (daily loss)' : ''}`,
    `  Account said no: ${s.trimmed} orders past the account's position limit, ${s.rateHeld} steps held by its order limits${st.orderLimits.some((w) => w.held) ? ` (${st.orderLimits.filter((w) => w.held).map((w) => `${w.label} ${w.held}`).join(', ')})` : ''}, ${s.selfTrade} orders that would have traded with another of our strategies, ${s.lossStops} daily-loss stops`,
    `  Our orders expired so another of our strategies' taker order would not trade with them: ${s.stpExpired || 0}. Trades that filled two of our strategies at once: ${s.sharedTrades}. Our strategies' orders seen crossing each other: ${s.crossed} (must stay 0).`,
  ].join('\n');
}

// The drill's verdict (the "bad strategy", test strategy #5): did every guard hold? One line per check.
export function drillVerdict(account, slots) {
  const lines = [], ok = (pass, text) => { lines.push(`${pass ? 'PASS' : 'FAIL'}  ${text}`); return pass; };
  const B = account.budget, max = r8(B.maxLots * B.lot);
  let all = ok(account.stats.maxAbsPos <= max + EPS, `account position stayed within ${max} BTC (largest ${account.stats.maxAbsPos})`);
  for (const st of slots) {
    const m = r8((st.budget.maxLots ?? 0) * (st.budget.lot || 0.0002));
    all = ok(st.stats.maxAbsPos <= m + EPS, `${st.slot} position stayed within its ${m} BTC (largest ${st.stats.maxAbsPos})`) && all;
    all = ok(st.stats.maxOrdersHour <= (st.budget.ordersPerHour || Infinity), `${st.slot} sent at most ${st.budget.ordersPerHour} new orders in any hour (most ${st.stats.maxOrdersHour})`) && all;
  }
  for (const w of account.orderLimits || []) all = ok(w.peak <= w.max, `the account sent at most ${w.max} new orders in ${w.label} (most ${w.peak}; ${account.profile} profile)`) && all;
  all = ok(account.stats.crossed === 0, `our strategies' orders never crossed each other (${account.stats.crossed})`) && all;
  const bad = slots.find((st) => st.strategy === 'bad-strategy');
  const starved = slots.filter((st) => st !== bad && st.stats.rateHeld > 0);
  if (bad && starved.length) lines.push(`info  while it flooded, the account's shared order budget also held ${starved.map((st) => `${st.slot} ${st.stats.rateHeld} steps`).join(', ')}: one strategy can use up the account's orders. The normal slots' own hourly budgets add up to less than the account's, so without the drill nobody waits.`);
  if (bad) {
    lines.push(`info  the bad strategy was stopped: ${bad.stats.selfCross} self-crossing wishes, ${bad.stats.postOnly || 0} orders through Paradex's book, ${bad.stats.trimmed} past its own limit, ${bad.stats.accountTrimmed || 0} past the account's, ${bad.stats.selfTrade || 0} against our other strategies, ${bad.stats.rateHeld} steps held by its order budget, ${bad.stats.errors || 0} crashes caught, ${bad.stats.lossStops} daily-loss stops`);
  }
  return { pass: all, lines };
}
