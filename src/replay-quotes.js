// replay-quotes.js: step 2's quoting (maker.js) run over recorded market data, on a paper order book.
// Used by the engine for /replay in Telegram (its own saved hours) and by test/quote-replay.mjs.
// Read-only: no network, no keys, no orders.
//
// Events, time-ordered:
//   { at, kind: 'ref', px, src }                    Binance reference (perp mid USD, or spot)
//   { at, kind: 'paradex', level, bid, ask, bidSz, askSz, vamp, rb, ra }  Paradex level (Retail mid, else API VAMP), API best bid/ask (+ sizes), API VAMP, Retail best bid/ask
//   { at, kind: 'trade', px, sz, side, rpi, informed? }  a Paradex trade (side = the taker's; rpi = filled by RPI liquidity)
//
// PR #69, RPI maker (env QUOTE_VENUE = "rpi", replay only): the same quoting, but posted as RPI orders from the Pro
// account. They rest only in the Retail book and fill only against Retail takers, so quotes are placed against
// the Retail best bid/ask and spread, and only trades Paradex marks RPI can fill them. QUOTE_RPI_FILL = "strict":
// the trade must go through our price (RPI orders are last in line at their price).
// PR #94, "Pro + RPI" (env QUOTE_RPI = "on", live too): the Pro quoting AND an RPI ladder in the Retail book, one
// position. Each order fills by its own rule (paper-oms.js): Pro = trades + book cross, RPI = RPI trades through it.
import { rpiFeeText } from './market-spec.js';
import { Maker, makerConfig } from './maker.js';
import { quoteConfig } from './quoter.js';
import { PaperOms } from './paper-oms.js';
import { Indicators } from './indicators.js';
import { depthToEvents, BookMerge, mergeBooks } from './replay-depth.js';
import { FlowAlarm } from './flow.js';
import { MarkoutBook, HORIZONS_S, HEADLINE_S } from './markout.js';
import { CancelCheck, cancelCheckLines } from './cancel-check.js';
import { IOMEGA_LABEL } from './internal-omega.js';
import { FEEDS, bookProblem } from './health.js';
import { pickReference, nextBasis, marketSnapshot, replayGate, RecordedPrices } from './market-view.js';
import { StrategyRunner } from './runner.js';
import { STRATEGIES } from './slots.js';
import { Portfolio, describePortfolio, drillVerdict } from './portfolio.js';
import { ReplayCro, gateVeto, DEFAULT_PLAN, planOf, paperBalance } from './cro.js';
// The CRO in /replay, as live (engine.js croReports): the Propr plan in CRO_PLAN, a paper balance from the dollar daily stop.
const croPaper = (env, scope, pnl, dailyUsd) => {
  const name = env.CRO_PLAN || DEFAULT_PLAN, bal = paperBalance(dailyUsd, planOf(name));
  return bal > 0 && Number.isFinite(pnl) ? { scope, equity: bal + pnl, base: bal, plan: name } : null;
};

export const MARKOUT_MS = 1000;   // mkout: a fill is judged by where the reference is 1 s later (PR #99: the full curve in markout.js)

// The Maker over events fed in pieces (so hours of data never sit in memory at once).
export class QuoteReplay {
  constructor(env = {}, { signal = () => null, cancelCheck = false } = {}) {
    const cfg = makerConfig(env);   // PR #152: the same rule as the maker slots (maker.js)
    this.cfg = cfg;
    this.clock = null;
    // PR #129: the market as the maker sees it is built by market-view.js, by the same rules as the live paper books.
    // PR #133: in its own class (ReplayMarket below), shared with the strategy slots' replay (SlotReplay).
    const rpi = this.rpi = env.QUOTE_VENUE === 'rpi';
    this.rpiStrict = rpi && env.QUOTE_RPI_FILL === 'strict';
    const mkt = this.mkt = new ReplayMarket({ rpi, now: () => this.clock });
    const s = this.s = mkt.s;
    const market = { gate: (t) => mkt.gate(t), snapshot: (t) => mkt.snapshot(t) };
    this.oms = new PaperOms({ now: () => this.clock, makerFeeBps: cfg.makerFeeBps, rpiFeeBps: cfg.rpiFeeBps });
    // The CRO (cro.js), as live: its tickets once a simulated minute, the book's veto read every step.
    this.cro = new ReplayCro();
    this.cro.add(() => { const m = mkt.snapshot(this.clock), px = m.apiVamp > 0 ? m.apiVamp : m.reference?.price; return px > 0 ? croPaper(env, 'book', this.oms.pnl(px), env.MAX_DAILY_LOSS || 10) : null; });
    this.maker = new Maker(cfg, { market, oms: this.oms, now: () => this.clock, signal, veto: gateVeto(this.cro.gate, 'book') });
    this.fills = [];                        // the last 200 only (hours of data must not pile up)
    // PR #99: every fill's markout curve (1 s to 5 min) and the spread captured against our centre at the fill.
    this.marks = new MarkoutBook();
    const onFill = this.oms.onFill;
    this.oms.onFill = (f) => {
      const x = { ...f, ref: s.ref?.price ?? null }; this.fills.push(x); if (this.fills.length > 200) this.fills.shift();
      const L = this.maker.last;
      this.marks.add(f, L?.quoting ? L.centre?.price ?? null : null, x.ref);
      onFill(f);
    };
    // PR #104: the cancel check (cancel-check.js): ghosts of cancelled orders, filled by the same paper rules.
    // Only on the rows that ask for it (today's), so the 25 other rows cost nothing more.
    if (cancelCheck) {
      const cc = this.cc = new CancelCheck({ centre: () => (this.maker.last?.quoting ? this.maker.last.centre?.price ?? null : null), feeBps: cfg.makerFeeBps, rpiFeeBps: cfg.rpiFeeBps });
      const oms = this.oms, onDone = oms.onDone, onTrade = oms.onTrade.bind(oms), onBook = oms.onBook.bind(oms);
      oms.onDone = (o, t, how) => { onDone?.(o, t, how); cc.onDone(o, t, how); };
      oms.onTrade = (tr) => { const out = onTrade(tr); cc.onTrade(tr); return out; };
      oms.onBook = (t, bid, ask, bs, as) => { const out = onBook(t, bid, ask, bs, as); cc.onBook(t, bid, ask, bs, as); return out; };
    }
    this.informed = 0; this.informedHit = 0; this.events = 0; this.refs = { perp: 0, spot: 0 };
    this.rpiTrades = 0;   // trades marked RPI seen (the only ones an RPI maker can be filled by)
    this.firstAt = null; this.nextTick = null;
    // PR #67: the Binance order-flow alarm, when QUOTE_FLOW_CANCEL = "on" (replay only, for /flow).
    this.flow = env.QUOTE_FLOW_CANCEL === 'on' ? new FlowAlarm({ pct: Number(env.QUOTE_FLOW_PCT || 99), windowMs: Number(env.QUOTE_FLOW_WINDOW_MS || 1000) }) : null;
  }

  // The Binance reference at t, by the live rule (market-view.js pickReference).
  reference(t) { return this.mkt.reference(t); }

  feed(events) {
    for (const e of events) {
      if (this.clock == null) { this.clock = e.at; this.firstAt = e.at; this.nextTick = e.at - (e.at % 100) + 100; }
      while (this.nextTick <= e.at) { this.clock = this.nextTick; this.cro.tick(this.clock); this.maker.tick(this.clock); this.cc?.onTick(); this.nextTick += 100; }
      this.clock = Math.max(this.clock, e.at);
      this.events++;
      if (e.kind === 'ref') {
        const r = this.mkt.onRef(e);
        if (!r) continue;
        this.marks.onRef(e.at, r.price);   // markouts that are due, measured on the reference just before this one
        this.cc?.onRef(e.at, r.price);
        this.s.ref = r; this.refs[r.src === 'perp' ? 'perp' : 'spot']++;
        this.maker.onReference(e.at, r.price);
      } else if (e.kind === 'paradex') this.mkt.onParadex(e);
      else if (e.kind === 'flow') { this.maker.onFlow(e.at, e.buy, e.sell); const side = this.flow?.onRow(e.at, e.net); if (side) this.maker.onFlowAlarm(e.at, side); }
      else if (e.kind === 'trade') {
        if (e.rpi) this.rpiTrades++;
        if (this.rpi && !e.rpi) continue;   // RPI orders only meet Retail takers
        const n = this.oms.onTrade(this.rpiStrict ? { ...e, strict: true } : e).length;
        if (e.informed) { this.informed++; if (n) this.informedHit++; }
      }
    }
    return this;
  }

  result() {
    const st = this.maker.status(this.clock ?? 0);
    const mk = this.marks.result();
    // PR #99: PnL split. spread = captured against our centre at each fill; inventory = the rest (holding the position).
    const split = { total: st.pnl, spread: mk.spreadUsd, fees: st.fees, inventory: st.pnl - mk.spreadUsd + st.fees };
    return {
      st, cfg: this.cfg, fills: this.fills, informed: this.informed, informedHit: this.informedHit, events: this.events, refs: this.refs, rpiTrades: this.rpiTrades,
      markoutBps: mk.all.mv[MARKOUT_MS / 1000], mk, split, cancelCheck: this.cc ? this.cc.result() : null, cro: this.cro.summary(),
      minutes: this.firstAt == null ? 0 : (this.clock - this.firstAt) / 60_000,
    };
  }
}

export function runSession(events, env = {}, opts = {}) { return new QuoteReplay(env, opts).feed(events).result(); }

// PR #133: the recorded market, as any strategy sees it in a replay (moved out of QuoteReplay, no change in behaviour).
// PR #129: built by market-view.js by the same rules as the live paper books: the reference (perp while fresh, else spot
// + the smoothed perp-spot gap), the Paradex limit and the reason texts. rpi: the RPI maker posts into the Retail book.
export class ReplayMarket {
  constructor({ rpi = false, now = () => null } = {}) {
    this.rpi = rpi; this.now = now;
    this.s = { ref: null, px: null, pxAt: null, basis: null, hlGap: null, binance: new RecordedPrices() };
  }
  bookOf(p) { return !p ? null : this.rpi ? (p.rb > 0 && p.ra > p.rb ? { bid: p.rb, ask: p.ra } : null) : { bid: p.bid, ask: p.ask }; }
  reference(t) { const s = this.s, b = s.binance; return pickReference({ perp: b.view('perp', t), spot: b.view('spot', t), basis: s.basis, hl: b.view('hl', t), hlGap: s.hlGap }, t); }   // PR #167: + Hyperliquid
  gate(t) {
    const s = this.s;
    return replayGate({ t, paradexAt: s.pxAt, reference: this.reference(t),
      extra: [this.rpi && s.pxAt != null && t - s.pxAt <= FEEDS.paradex.staleMs && !this.bookOf(s.px) ? 'no Retail book (RPI orders rest there)' : null,
        s.px ? bookProblem(s.px.bid, s.px.ask) : null] });   // PR #205: the same wrong-book check as live
  }
  // For the RPI maker the "book we post into" is the Retail one: clamp and spread come from it.
  snapshot(t) {
    const p = this.s.px, b = this.bookOf(p);
    const retailMid = p?.rb > 0 && p?.ra > 0 ? (p.rb + p.ra) / 2 : null;
    return marketSnapshot({
      reference: this.reference(t ?? this.now()), apiVamp: p?.vamp ?? null, apiBid: b?.bid ?? null, apiAsk: b?.ask ?? null,
      apiBidSz: this.rpi ? null : p?.bidSz ?? null, apiAskSz: this.rpi ? null : p?.askSz ?? null,   // PR #165: size at the best prices
      apiBid2: this.rpi ? null : p?.bid2 ?? null, apiAsk2: this.rpi ? null : p?.ask2 ?? null,   // PR #150: known when the book was recorded
      retailBid: p?.rb, retailAsk: p?.ra, retailVamp: p?.retailVamp ?? retailMid,   // rows before the Retail VAMP column: its mid
    });
  }
  // One Binance event: each price as recorded; the reference is then picked by the live rule. Returns it (or null).
  onRef(e) {
    const s = this.s;
    const perp = e.perp !== undefined ? e.perp : e.src === 'spot' ? null : e.px;   // older events: one price
    const spot = e.spot !== undefined ? e.spot : e.src === 'spot' ? e.px : null;
    s.binance.update(perp, spot, e.at, e.hl ?? null);   // PR #167: + the Hyperliquid mid (rows from PR #167 on)
    const pv = s.binance.view('perp', e.at), sv = s.binance.view('spot', e.at), hv = s.binance.view('hl', e.at);
    const fresh = (v, k) => v && e.at - v.at <= FEEDS[k].staleMs;   // the gap is followed while both prices are live
    if (fresh(pv, 'perp') && fresh(sv, 'spot')) s.basis = nextBasis(s.basis, pv.price / sv.price - 1, e.at);
    if (fresh(pv, 'perp') && fresh(hv, 'hl')) s.hlGap = nextBasis(s.hlGap, pv.price / hv.price - 1, e.at);
    return this.reference(e.at);
  }
  onParadex(e) { this.s.px = e; this.s.pxAt = e.at; }
}

// PR #133: a strategy slot (slots.js, runner.js) over the same recorded events: the same market view, the same paper
// fill rules (trades through its price; book cross unless QUOTE_BOOK_CROSS = "off"), the same 100 ms clock.
export class SlotReplay {
  constructor(slot, env = {}) {
    const cfg = quoteConfig({ ...env, QUOTING: 'shadow' });
    this.slot = slot; this.clock = null; this.firstAt = null; this.nextTick = null; this.events = 0;
    this.mkt = new ReplayMarket({ now: () => this.clock });
    this.oms = new PaperOms({ now: () => this.clock, makerFeeBps: cfg.makerFeeBps, rpiFeeBps: cfg.rpiFeeBps, idPrefix: slot.id });   // PR #152: + the RPI fee (maker slots)
    this.ind = new Indicators();   // PR #148: the shared indicators, fed by the same rule as live
    this.cro = new ReplayCro();   // the CRO, as live (cro.js)
    this.runner = new StrategyRunner(slot, { strategy: STRATEGIES[slot.strategy], market: this.mkt, oms: this.oms, now: () => this.clock, bookCross: cfg.bookCross, ind: this.ind, env,
      veto: gateVeto(this.cro.gate, `slot:${slot.id}`) });
    this.cro.add(() => { const px = this.runner.markPx(this.mkt.snapshot(this.clock)); return px ? croPaper(env, `slot:${slot.id}`, this.oms.pnl(px), slot.budget?.dailyLossUsd) : null; });
    this.marks = new MarkoutBook();
    this.fills = [];
    const prev = this.oms.onFill;   // PR #152: a strategy's own fill hook (the maker's) is kept, as live
    this.oms.onFill = (f) => {
      prev?.(f);
      this.fills.push(f); if (this.fills.length > 200) this.fills.shift();
      const m = this.mkt.snapshot(f.at);
      this.marks.add(f, this.runner.markPx(m), this.mkt.s.ref?.price ?? null);
    };
  }
  feed(events) {
    for (const e of events) {
      if (this.clock == null) { this.clock = e.at; this.firstAt = e.at; this.nextTick = e.at - (e.at % 100) + 100; }
      while (this.nextTick <= e.at) { this.clock = this.nextTick; this.ind.onRef(this.clock, this.mkt.reference(this.clock)?.price); this.cro.tick(this.clock); this.runner.tick(this.clock); this.nextTick += 100; }
      this.clock = Math.max(this.clock, e.at);
      this.events++;
      if (e.kind === 'ref') { const r = this.mkt.onRef(e); if (r) { this.marks.onRef(e.at, r.price); this.mkt.s.ref = r; this.runner.onReference(e.at, r.price); } }   // PR #152: event hook
      else if (e.kind === 'paradex') this.mkt.onParadex(e);
      else if (e.kind === 'flow') this.runner.onFlow(e.at, e.buy, e.sell);   // PR #152: event hook (the maker's internal ω)
      else if (e.kind === 'trade') { this.ind.onTrade(e); this.oms.onTrade(e); this.runner.onTrade(e); }
    }
    return this;
  }
  result() {
    const st = this.runner.status(this.clock ?? 0), mk = this.marks.result();
    return { label: this.slot.id, st, mk, fills: this.fills, markoutBps: mk.all.mv[MARKOUT_MS / 1000],
      split: { total: st.pnl, spread: mk.spreadUsd, fees: st.fees, inventory: (st.pnl ?? 0) - mk.spreadUsd + st.fees }, cro: this.cro.summary(),
      minutes: this.firstAt == null ? 0 : (this.clock - this.firstAt) / 60_000 };
  }
}

// Build step 3: the slots of the shared portfolio paper account, replayed together: one market, one clock, one
// account (portfolio.js), each slot still with its own paper book and markouts. A drill slot ("bad strategy") gets
// a verdict: did every guard hold?
export class PortfolioReplay {
  constructor(slots, env = {}) {
    const cfg = quoteConfig({ ...env, QUOTING: 'shadow' });
    this.clock = null; this.firstAt = null; this.nextTick = null; this.events = 0;
    this.mkt = new ReplayMarket({ now: () => this.clock });
    this.account = new Portfolio();
    this.ind = new Indicators();   // PR #148: one set of shared indicators for the account's slots, as live
    this.cro = new ReplayCro();   // the CRO, as live (cro.js): each slot's scope and the account's
    const pxNow = () => { const m = this.mkt.snapshot(this.clock); return m.apiVamp > 0 ? m.apiVamp : m.reference?.price > 0 ? m.reference.price : null; };
    this.cro.add(() => { const px = pxNow(); return px ? croPaper(env, this.account.id, this.account.pnl(px), this.account.cfg.budget?.dailyLossUsd) : null; });
    this.members = slots.map((slot) => {
      const oms = new PaperOms({ now: () => this.clock, makerFeeBps: cfg.makerFeeBps, idPrefix: slot.id });
      const runner = new StrategyRunner(slot, { strategy: STRATEGIES[slot.strategy], market: this.mkt, oms, now: () => this.clock, bookCross: cfg.bookCross, account: this.account, ind: this.ind,
        veto: gateVeto(this.cro.gate, `slot:${slot.id}`, this.account.id) });
      this.cro.add(() => { const px = pxNow(); return px ? croPaper(env, `slot:${slot.id}`, oms.pnl(px), slot.budget?.dailyLossUsd) : null; });
      const x = { slot, oms, runner, marks: new MarkoutBook(), fills: [] };
      const prev = oms.onFill;   // PR #152: a strategy's own fill hook is kept
      oms.onFill = (f) => {
        prev?.(f);
        x.fills.push(f); if (x.fills.length > 200) x.fills.shift();
        x.marks.add(f, runner.markPx(this.mkt.snapshot(f.at)), this.mkt.s.ref?.price ?? null);
      };
      return x;
    });
  }
  feed(events) {
    for (const e of events) {
      if (this.clock == null) { this.clock = e.at; this.firstAt = e.at; this.nextTick = e.at - (e.at % 100) + 100; }
      while (this.nextTick <= e.at) { this.clock = this.nextTick; this.ind.onRef(this.clock, this.mkt.reference(this.clock)?.price); this.cro.tick(this.clock); for (const x of this.members) x.runner.tick(this.clock); this.nextTick += 100; }
      this.clock = Math.max(this.clock, e.at);
      this.events++;
      if (e.kind === 'ref') { const r = this.mkt.onRef(e); if (r) { for (const x of this.members) x.marks.onRef(e.at, r.price); this.mkt.s.ref = r; for (const x of this.members) x.runner.onReference(e.at, r.price); } }
      else if (e.kind === 'paradex') this.mkt.onParadex(e);
      else if (e.kind === 'flow') { for (const x of this.members) x.runner.onFlow(e.at, e.buy, e.sell); }
      else if (e.kind === 'trade') { this.ind.onTrade(e); this.account.onTrade(e); for (const x of this.members) x.runner.onTrade(e); }
    }
    return this;
  }
  result() {
    const t = this.clock ?? 0, minutes = this.firstAt == null ? 0 : (t - this.firstAt) / 60_000;
    const slots = this.members.map((x) => {
      const st = x.runner.status(t), mk = x.marks.result();
      return { label: x.slot.id, st, mk, fills: x.fills, markoutBps: mk.all.mv[MARKOUT_MS / 1000],
        split: { total: st.pnl, spread: mk.spreadUsd, fees: st.fees, inventory: (st.pnl ?? 0) - mk.spreadUsd + st.fees }, minutes };
    });
    const px = this.members[0] ? this.members[0].runner.markPx(this.mkt.snapshot(t)) : null;
    const account = this.account.status(t, px);
    const drill = this.members.some((x) => x.slot.drill) ? drillVerdict(account, slots.map((r) => r.st)) : null;
    return { slots, account, drill, minutes, cro: this.cro.summary(), croChanges: this.cro.changes };
  }
}

// PR #133: the strategy slots' part of the /replay answer. Build step 3: + the portfolio account and the drill.
export function describeSlotReplay(slots, portfolio = null) {
  if (!slots?.length) return '';
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const head = `${'slot'.padEnd(17)}${'fills'.padStart(6)}${'mkout'.padStart(7)}${'PnL$'.padStart(8)}${'DD$'.padStart(6)}${'ord/m'.padStart(7)}${'held'.padStart(6)}${'fill/h'.padStart(7)}${'fill%'.padStart(6)}`;
  const line = (r) => `${`${r.st.slot} ${r.st.strategy}`.slice(0, 16).padEnd(17)}${String(r.st.counts.fills).padStart(6)}${n(r.markoutBps, 2).padStart(7)}${n(r.st.pnl, 2).padStart(8)}${n(r.st.stats.maxDrawdown, 2).padStart(6)}`
    + `${n((r.st.counts.placed + r.st.counts.cancelled) / Math.max(1e-9, r.minutes), 0).padStart(7)}${String(r.st.stats.rateHeld).padStart(6)}`
    + `${n(r.st.counts.fills / Math.max(1e-9, r.minutes / 60), 1).padStart(7)}${n(r.st.counts.placed ? (100 * (r.st.counts.filledOrders || 0)) / r.st.counts.placed : null, 0).padStart(6)}`;
  const out = ['Strategy slots (portfolio design, same data, same paper fill rules; "solo" = its own paper account, "pf" = the shared portfolio account):', head,
    ...slots.map((r) => `${line(r)}  ${r.st.account}`),
    'held = steps where an hourly order budget kept the old quotes. fill/h = fills an hour; fill% = share of placed orders that filled (fill rate, every slot). 1 s markout as above.'];
  if (portfolio?.account) out.push('', describePortfolio(portfolio.account));
  if (portfolio?.cro) out.push('', `Portfolio account and its slots: ${portfolio.cro}`);
  if (portfolio?.drill) out.push('', `"Bad strategy" drill: ${portfolio.drill.pass ? 'EVERY GUARD HELD' : 'A GUARD FAILED'}`, ...portfolio.drill.lines.map((l) => `  ${l}`));
  return out.join('\n');
}

// One saved minute of 100 ms rows ({ cols, rows }, as under h1s:) as events.
export function rowsToEvents(minute) {
  const cols = minute?.cols || [], ix = (c) => cols.indexOf(c);
  const I = { t: ix('t'), bid: ix('bid'), ask: ix('ask'), bidSz: ix('bidSize'), askSz: ix('askSize'), fair: ix('fair'), spot: ix('binanceUsd'), perp: ix('perpUsd'), rb: ix('retailBid'), ra: ix('retailAsk'), rv: ix('retailVamp'), buy: ix('perpBuy'), sell: ix('perpSell'), hl: ix('hlUsd') };
  const v = (r, i) => (i < 0 || r[i] == null || r[i] === '' ? null : Number(r[i]));
  const ev = [];
  for (const r of minute?.rows || []) {
    const t = v(r, I.t); if (t == null) continue;
    const perp = v(r, I.perp), spot = v(r, I.spot), hl = v(r, I.hl), ref = perp ?? spot ?? hl;
    if (ref) ev.push({ at: t, kind: 'ref', px: ref, src: perp ? 'perp' : spot ? 'spot' : 'hl', perp, spot, hl });   // PR #129: both prices kept; PR #167: + Hyperliquid
    const bid = v(r, I.bid), ask = v(r, I.ask), fair = v(r, I.fair), rb = v(r, I.rb), ra = v(r, I.ra);
    if (bid && ask) ev.push({ at: t, kind: 'paradex', level: rb && ra ? (rb + ra) / 2 : fair, bid, ask, bidSz: v(r, I.bidSz), askSz: v(r, I.askSz), vamp: fair, retailVamp: v(r, I.rv), rb, ra });
    // PR #67: Binance perp market buys minus sells since the previous row (null on older rows)
    const buy = v(r, I.buy), sell = v(r, I.sell);
    ev.push({ at: t, kind: 'flow', net: buy == null || sell == null ? null : buy - sell, buy, sell });   // PR #105: buy and sell kept for the internal ω
  }
  return ev;
}

// One saved minute of trades ({ rows: [[t, at, price, size, side +1/-1, rpi]] }) as events. rpi from PR #69
// (rpiKnown false on older rows, which never fill an RPI maker).
export function tradesToEvents(minute) {
  return (minute?.rows || []).map(([, at, px, sz, side, rpi]) => ({ at: Number(at), kind: 'trade', px: Number(px), sz: Number(sz), side: Number(side) > 0 ? 'BUY' : 'SELL', rpi: Number(rpi) === 1, rpiKnown: rpi != null && rpi !== '' }));
}

const byTime = (a, b) => a.at - b.at;

// Solo slots and the portfolio's slots in one list (solo first), and the portfolio's account and drill apart.
function slotResults(slotRuns) {
  const slots = [], pf = slotRuns.find((x) => x instanceof PortfolioReplay);
  for (const x of slotRuns) if (!(x instanceof PortfolioReplay)) slots.push(x.result());
  if (!pf) return { slots };
  const r = pf.result();
  return { slots: [...slots, ...r.slots], portfolio: { account: r.account, drill: r.drill } };
}

// Replay the engine's own saved hours. readMinutes(prefix, from, to) -> [{ cols, rows }] (saved minutes
// in [from, to)). variants: [{ label, env }] run side by side over the same data, read once.
// pause(): called between slices, so the live feed keeps running while this works.
// PR #133: slots = strategy slots (slots.js) replayed beside them, each on its own paper account (env: the settings).
// PR #150: + Paradex's recorded book (h1d:, h1dr:) where there is one: every book change is replayed (replay-depth.js).
// Slices of 2 minutes (was 10), so a busy book never sits in memory for long; the results do not depend on the slice.
export async function replayStored({ readMinutes, from, to, variants, slots = [], env = {}, sliceMs = 2 * 60_000, pause = async () => {} }) {
  const runs = variants.map((v) => ({ ...v, r: new QuoteReplay(v.env, v.opts) }));
  const slotRuns = slots.filter((s) => s.account !== 'portfolio').map((s) => new SlotReplay(s, env));
  const pfSlots = slots.filter((s) => s.account === 'portfolio');
  if (pfSlots.length) slotRuns.push(new PortfolioReplay(pfSlots, env));   // build step 3: one shared account
  let rows = 0, trades = 0;
  const merge = new BookMerge();
  for (let a = from; a < to; a += sliceMs) {
    const b = Math.min(to, a + sliceMs);
    const [rm, tm, dm, drm] = await Promise.all([readMinutes('rows', a, b), readMinutes('trades', a, b), readMinutes('depth', a, b), readMinutes('depthRetail', a, b)]);
    let ev = [];
    for (const m of rm) { const e = rowsToEvents(m); rows += m.rows?.length || 0; for (const x of e) ev.push(x); }
    for (const m of tm) { const e = tradesToEvents(m); trades += e.length; for (const x of e) ev.push(x); }
    ev.sort(byTime);
    const books = [];
    for (const m of dm || []) for (const x of depthToEvents(m, 'api')) books.push(x);
    for (const m of drm || []) for (const x of depthToEvents(m, 'retail')) books.push(x);
    ev = mergeBooks(ev, books, merge);   // PR #150: no book recorded here -> the rows' events unchanged
    for (const run of runs) run.r.feed(ev);
    for (const sr of slotRuns) sr.feed(ev);
    await pause();
  }
  return { rows, trades, from, to, book: merge.stats, runs: runs.map((x) => ({ label: x.label, ...x.r.result() })), ...slotResults(slotRuns) };
}

// PR #150: how much of the window was replayed on every recorded book change.
export function bookLine(b) {
  if (!b) return null;
  const all = b.fromDepth + b.fromRows;
  if (!b.bookEvents || !all) return 'Paradex book: the 100 ms rows (no book changes recorded in this window; recorded for the last 48 h since 4 Dec)';
  return `Paradex book: every change replayed where recorded (${b.bookEvents.toLocaleString('en-US')} changes; ${Math.round((100 * b.fromDepth) / all)}% of Paradex updates from the recorded book, the rest from the 100 ms rows)`;
}

// The /replay answer: one line per setting, then what it means.
export function describeReplay(out) {
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const first = out.runs[0];
  if (!out.rows || !first?.st?.stats?.ticks) return `Replay: no saved rows in that window (${n((out.to - out.from) / 3_600_000, 1)} h asked). The feed saves rows only while it runs.`;
  const hrs = first.minutes / 60, perpPct = first.refs.perp + first.refs.spot ? (100 * first.refs.perp) / (first.refs.perp + first.refs.spot) : 0;
  const head = `${'setting'.padEnd(17)}${'fills'.padStart(6)}${'mkout'.padStart(7)}${'PnL$'.padStart(8)}${'DD$'.padStart(6)}${'ord/m'.padStart(7)}${'near'.padStart(6)}`;
  const line = (r) => `${r.label.slice(0, 16).padEnd(17)}${String(r.st.counts.fills).padStart(6)}${n(r.markoutBps, 2).padStart(7)}${n(r.st.pnl, 2).padStart(8)}${n(r.st.stats.maxDrawdown, 2).padStart(6)}`
    + `${n((r.st.counts.placed + r.st.counts.cancelled) / Math.max(1e-9, r.minutes), 0).padStart(7)}${n(r.st.avgHalfBps).padStart(6)}`;
  const s = first.st.stats;
  const top = Object.entries(s.reasons).sort((a, b) => b[1] - a[1])[0];
  return [
    `Replay of ${n(hrs, 1)} h recorded (${out.rows.toLocaleString('en-US')} rows, ${out.trades.toLocaleString('en-US')} Paradex trades), paper orders only`,
    `Reference: Binance perp ${Math.round(perpPct)}% of the time, spot otherwise (older rows have no perp)`,
    bookLine(out.book),
    '',
    head,
    ...out.runs.map(line),
    '',
    retailLine(out.runs),
    rpiLine(out.runs),
    riskLine(out.runs),
    trackLine(first),
    cancelCheckLines(first.cancelCheck, first.minutes),
    stuckLine(out.runs),
    rangeLine(out.runs),
    iomegaLine(out.runs),
    `With today's settings: quoting ${n((100 * s.quoting) / Math.max(1, s.ticks), 0)}% of the time, average κ ${n(first.st.avgKappa)} (contract default 5), fast cancels ${s.fastCancels}, exits ${s.hangs} (filled ${s.hangsFilled}), max position ${n(s.maxAbsPos, 5)} BTC${top ? `, not quoting ${n((100 * (s.ticks - s.quoting)) / Math.max(1, s.ticks), 0)}% (mostly: ${top[0]})` : ''}.`,
    '',
    'fills = paper fills · mkout = average bp the price moved for us 1 s after a fill (below 0 = picked off) · PnL after fees · DD = worst drop from the best PnL · ord/m = orders sent + cancelled per minute · near = average bp from centre to our nearest quote.',
    'Paper fills (PR #165 full-cross rule) count only a trade or a best price strictly through our price: compare the rows, do not read the PnL as a forecast.',
    '',
    qualityTable(out.runs),
    ...(out.slots?.length ? ['', describeSlotReplay(out.slots, out.portfolio)] : []),
  ].join('\n');
}

// PR #99: Telegram refuses a message over 4,096 characters, and /replay is longer than that now: cut it into
// pieces at line ends (each piece sent as its own message). size(piece) = its length as sent (after escaping).
export function chunkText(text, max = 3800, size = (x) => x.length) {
  const out = [];
  let cur = '';
  for (const line of String(text).split('\n')) {
    const next = cur ? `${cur}\n${line}` : line;
    if (cur && size(next) > max) { out.push(cur); cur = line; } else cur = next;
  }
  if (cur) out.push(cur);
  return out.flatMap((c) => (size(c) <= max ? [c] : c.match(new RegExp(`[^]{1,${Math.max(1, Math.floor(max / 2))}}`, 'g'))));
}

// PR #99: fill quality per setting. The markout curve (bp, + = good for us): the gap between our fill price and
// the fair price 1 s ... 5 min later (fair = our centre at the fill, moved with the Binance perp), and the PnL
// split into spread captured and inventory (holding the position). Then where today's fills lose: by side, and
// Pro vs RPI orders in the Pro + RPI book.
export function qualityTable(runs) {
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const lab = (h) => (h < 60 ? `${h}s` : `${h / 60}m`);
  const H = HORIZONS_S;
  const head = `${'setting'.padEnd(17)}${'fill'.padStart(6)}${H.map((h) => lab(h).padStart(6)).join('')}${'spr$'.padStart(7)}${'inv$'.padStart(7)}`;
  const line = (r) => (r.mk ? `${r.label.slice(0, 16).padEnd(17)}${n(r.mk.all.edge).padStart(6)}${H.map((h) => n(r.mk.all.q[h]).padStart(6)).join('')}${n(r.split.spread, 2).padStart(7)}${n(r.split.inventory, 2).padStart(7)}` : null);
  const curve = (m) => `${n(m.edge)} at the fill, ${H.map((h) => `${n(m.q[h])} at ${lab(h)}`).join(', ')} (${m.fills} fills)`;
  const a = runs[0], b = runs.find((r) => r.label === 'Pro + RPI');
  const out = [`Fill quality, bp (+ = good for us; ${lab(HEADLINE_S)} is the one to judge a change by):`, head, ...runs.map(line).filter(Boolean)];
  if (a?.mk?.all.fills) {
    out.push(`${a.label} buys: ${curve(a.mk.BUY)}`, `${a.label} sells: ${curve(a.mk.SELL)}`);
    out.push(`${a.label}: 5 min after a fill the price had moved ${n(a.mk.all.mv[300])} bp for us on average (below 0 = against us: picked off); ${n(a.mk.all.good[HEADLINE_S], 0)}% of fills still in our favour after ${lab(HEADLINE_S)}.`);
  }
  if (b?.mk?.rpi.fills) out.push(`Pro + RPI, Pro orders: ${curve(b.mk.pro)}`, `Pro + RPI, RPI orders: ${curve(b.mk.rpi)}`);
  // PR #204 (monte review): what made the fills. Book-move fills are the weakest evidence of a real fill.
  if (a?.mk?.book) {
    out.push(`${a.label}, trade-backed fills (${a.mk.trade.fills}): ${curve(a.mk.trade)}`,
      `${a.label}, book move only (${a.mk.book.fills}, of which ${a.mk.bookCxl.fills} while our cancel was on its way): ${curve(a.mk.book)}`);
  }
  out.push('fill = spread captured vs our centre at the fill · 1s..5m = fill price vs the fair price that long after (the markout) · spr$ = spread captured, inv$ = what holding the position won or lost (PnL = spr$ + inv$ - fees).');
  return out.join('\n');
}

// Paradex Retail allows 1,000 orders a day and 30 a minute (whether cancels count is unverified): new orders
// per day at each setting's pace, so the table also says which settings would fit.
export function retailLine(runs) {
  const perDay = (r) => (r.st.counts.placed / Math.max(1e-9, r.minutes)) * 1440;
  const fmt = (x) => (x >= 10_000 ? `${Math.round(x / 1000)}k` : Math.round(x).toLocaleString('en-US'));
  return `New orders per day at this pace (Retail allows 1,000/day): ${[runs[0], runs.find((r) => r.label === 'fast re-quote')].filter(Boolean).map((r) => `${r.label} ${fmt(perDay(r))}`).join(', ')}.`;
}

// PR #94: Pro only (today) against Pro + RPI, the two books the dashboard shows.
export function rpiLine(runs) {
  const a = runs[0], b = runs.find((r) => r.label === 'Pro + RPI');
  if (!a?.st || !b?.st) return '';
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const c = b.st.counts;
  return `Pro + RPI vs Pro only: PnL $${n(b.st.pnl, 2)} vs $${n(a.st.pnl, 2)}, fills ${c.fills} (${c.rpiFills || 0} on RPI orders, $${n(c.rpiVolume || 0, 0)}) vs ${a.st.counts.fills}, worst DD $${n(b.st.stats.maxDrawdown, 2)} vs $${n(a.st.stats.maxDrawdown, 2)}. `
    + `RPI orders get ${Math.round((b.cfg.rpiShare ?? 0.5) * 100)}% of each side's volume and fill only on RPI trades through their price (${(b.rpiTrades || 0).toLocaleString('en-US')} RPI trades in the window); RPI fee ${rpiFeeText(b.cfg)}.`;
}

// PR #75: today's orders split by outcome and how long positions stayed open.
export function trackLine(r) {
  const T = r?.st?.track;
  if (!T) return '';
  const d = (ms) => (ms == null ? '-' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`);
  const n = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
  return `Today's orders: placed ${T.orders.placed}, filled ${T.orders.filled}, cancelled ${T.orders.cancelCycle} new cycle + ${T.orders.cancelToxic} toxic flow + ${T.orders.cancelPull} gate. `
    + `Positions closed ${T.cycles.n} (${T.cycles.byExit} by an exit), open ${d(T.cycles.avgMs)} on average, longest ${d(T.cycles.maxMs)}. `
    + `Average lots per level, nearest first: bids ${T.levels.BUY.map(n).join(' ')}, asks ${T.levels.SELL.map(n).join(' ')} (beta when flat: ${T.levels.flat.join(' ')}).`;
}

// PR #93: fills by how (a trade through our price, or the Pro best price going through our order, PR #92 / #165) and how
// long each run sat in a position or at MAX_POSITION, for today and the 'trades only' row.
export function rangeLine(runs) {
  const one = (r) => {
    const T = r?.st?.track, s = r?.st?.stats;
    if (!T || !s?.ticks) return null;
    const n = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
    const rng = s.rangeN ? `, ladder depth ${n(s.rangeSum / s.rangeN)} bp (p80 range over one rest)` : `, ladder depth ${n(r.cfg.depthBps)} bp (fixed)`;
    return `${r.label}: nearest ${n(r.st.avgHalfBps)} bp${rng}, lots per level bids ${T.levels.BUY.map(n).join(' ')}, asks ${T.levels.SELL.map(n).join(' ')}`;
  };
  const parts = [runs[0], ...['ATR p80 range', 'range p90', 'range p95', 'range 1 h window'].map((l) => runs.find((r) => r.label === l))].map(one).filter(Boolean);
  return parts.length > 1 ? `Ladder spread:\n${parts.map((x) => `  ${x}`).join('\n')}` : '';
}

// PR #105 (Thierry): the internal ω rows. How often each leaned (|ω| >= 0.2), how hard, and whether its direction was
// the price's direction 1 min later (one check a second while leaning; 50% = no better than a coin).
export function iomegaLine(runs) {
  const a = runs[0], rows = Object.values(IOMEGA_LABEL).map((l) => runs.find((r) => r.label === l)).filter((r) => r?.st?.iomega);
  if (!rows.length) return '';
  const n = (x, d = 0) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const one = (r) => {
    const w = r.st.iomega;
    return `${r.label}: leaning long ${n(w.longPct)}% / short ${n(w.shortPct)}% of the time, average |ω| ${n(w.avgAbs, 2)}, `
      + `direction right 1 min later ${n(w.rightPct)}% (${w.checks} checks)${w.agreePct != null ? `, flow and EMA agree ${n(w.agreePct)}% when both lean` : ''}; `
      + `inv$ ${n(r.split.inventory, 2)} vs today ${n(a.split.inventory, 2)}, 1 min markout ${n(r.mk.all.q[60], 1)} vs ${n(a.mk.all.q[60], 1)} bp`;
  };
  return `Internal ω (Binance perp; + = lean long, bids closer; on top of today's inventory skew):\n${rows.map((r) => `  ${one(r)}`).join('\n')}`;
}

export function stuckLine(runs) {
  const one = (r) => {
    if (!r?.st?.stats?.ticks) return null;
    const s = r.st.stats, q = s.quoting || s.ticks;
    const book = (r.fills || []).filter((f) => f.how === 'book').length;
    const first = s.firstPosAt != null && s.startAt != null ? Math.round((s.firstPosAt - s.startAt) / 60_000) : null;
    const cy = r.st.track?.cycles, hold = cy?.avgMs != null ? `, average hold ${(cy.avgMs / 60_000).toFixed(0)} min (${cy.n} closed, ${cy.byExit} by an exit)` : '';
    return `${r.label}: ${r.st.counts.fills} fills (${book} by book cross), in a position ${Math.round((100 * (s.inPosTicks || 0)) / Math.max(1, q))}% of the time, `
      + `at its max ${Math.round((100 * (s.atMaxTicks || 0)) / Math.max(1, q))}%, worst position ${(s.maxAbsPos ?? 0).toFixed(4)} BTC, worst DD $${(s.maxDrawdown ?? 0).toFixed(2)}${hold}`
      + `${first != null ? `, first position after ${first} min` : ''}`;
  };
  const parts = [runs[0], ...['no hanging exit', 'trades only', 'max pos x2', 'max pos x5'].map((l) => runs.find((r) => r.label === l))].map(one).filter(Boolean);
  return parts.length ? `Stuck check:\n${parts.map((x) => `  ${x}`).join('\n')}` : '';
}

// PR #74: the martingale's extra risk, side by side: worst position and worst drawdown with and without it.
export function riskLine(runs) {
  // PR #79: martingale on by default (drawdown only); the comparison row turns it off.
  const a = runs[0], b = runs.find((r) => r.label === 'no martingale');
  if (!a || !b) return '';
  const n = (x, d) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d)), s = a.st.stats;
  return `Martingale (adds risk): placed ${s.martiPlaced} (${s.martiByTime || 0} on the timer), filled ${s.martiFilled}, skipped ${s.martiNoRoom} time${s.martiNoRoom === 1 ? '' : 's'} (position already at MAX_POSITION). `
    + `Last resort (loss accepted after the martingale, walking ${a.cfg.lastResortBpsPerMin} bp/min): started ${s.lastResorts || 0}, closed ${s.lastResortCloses || 0}, largest loss accepted ${s.lastResortMaxBps || 0} bp. `
    + `Worst position ${n(s.maxAbsPos, 5)} BTC with it, ${n(b.st.stats.maxAbsPos, 5)} without; worst drawdown $${n(s.maxDrawdown, 2)} with it, $${n(b.st.stats.maxDrawdown, 2)} without.`;
}

// The settings /replay compares: today's, and one change at a time.
export function replayVariants(env) {
  return [
    { label: 'today', env, opts: { cancelCheck: true } },   // PR #104: the cancel check runs on today's settings
    // PR #94 (Thierry): the second paper book, Pro quoting plus RPI orders in the Retail book (one position)
    { label: 'Pro + RPI', env: { ...env, QUOTE_RPI: 'on' } },
    { label: 'RPI from width', env: { ...env, QUOTE_RPI: 'on', QUOTE_RPI_FROM_TOUCH: 'off' } },   // PR #98: RPI ladder as PR #94 (not from the touch)
    // PR #92 (Thierry): today fills on trades AND when the best opposite price reaches our order; this row is the old model
    // PR #97 (Thierry): ladder depth = p80 of the Binance range over one rest period, flatter beta (κ <= 2.5)
    { label: 'ATR p80 range', env: { ...env, QUOTE_RANGE_MODE: 'on' } },
    // PR #98 (Thierry): the same range at p90 / p95, and over the last hour only (follows volatility faster)
    { label: 'range p90', env: { ...env, QUOTE_RANGE_MODE: 'on', QUOTE_RANGE_PCT: '90' } },
    { label: 'range p95', env: { ...env, QUOTE_RANGE_MODE: 'on', QUOTE_RANGE_PCT: '95' } },
    { label: 'range 1 h window', env: { ...env, QUOTE_RANGE_MODE: 'on', QUOTE_RANGE_HOURS: '1' } },
    // PR #98 (Thierry): the Retail (RPI) mid as the centre, instead of Binance x premium
    { label: 'centre RPI mid', env: { ...env, QUOTE_FAIR: 'retail-mid' } },
    { label: 'trades only', env: { ...env, QUOTE_BOOK_CROSS: 'off' } },
    // PR #93 (Thierry): a wider position limit, same lot and same resting volume per side (QUOTE_SIDE_MAX stays at
    // today's MAX_POSITION), so only the cap moves. Paper only: wrangler's MAX_POSITION also caps live trading.
    { label: 'max pos x2', env: { ...env, QUOTE_SIDE_MAX: env.QUOTE_SIDE_MAX ?? env.MAX_POSITION, MAX_POSITION: String(2 * Number(env.MAX_POSITION || 0)) } },
    { label: 'max pos x5', env: { ...env, QUOTE_SIDE_MAX: env.QUOTE_SIDE_MAX ?? env.MAX_POSITION, MAX_POSITION: String(5 * Number(env.MAX_POSITION || 0)) } },
    // PR #87 (Thierry): rest longer so the price comes to our quotes (today 30 s, cap about 60 s)
    { label: 'rest 45 s', env: { ...env, QUOTE_MIN_REST_S: '45' } },
    { label: 'rest 60 s', env: { ...env, QUOTE_MIN_REST_S: '60' } },
    { label: 'adaptive rest', env: { ...env, QUOTE_REST_ADAPT: 'on', QUOTE_REST_MIN_S: '2', QUOTE_REST_MAX_S: '60' } },
    { label: 'no flat rule', env: { ...env, QUOTE_FLAT_AFTER_S: '0' } },
    { label: 'flat, floor 1.5', env: { ...env, QUOTE_FLAT_MIN_HALF_BPS: '1.5' } },
    { label: 'no hanging exit', env: { ...env, QUOTE_EXIT_MODE: 'none' } },   // PR #95 (Thierry): positions close only through the skewed ladder
    { label: 'RPI no hang exit', env: { ...env, QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'none' } },   // PR #107 (Thierry): the 4th live paper book, Pro + RPI with no exit order
    { label: 'no last resort', env: { ...env, QUOTE_LAST_RESORT_S: '0' } },   // PR #93: never close at a loss, even when stuck
    { label: 'last resort fast', env: { ...env, QUOTE_LAST_RESORT_BPS_PER_MIN: '2' } },   // PR #93: the same walk, 4x faster
    { label: 'loss close ok', env: { ...env, QUOTE_NO_LOSS_CLOSE: 'off', QUOTE_HANG_LOSS_BPS: '2', QUOTE_HANG_DECAY_S: '600' } },
    { label: 'exit +6 bp fixed', env: { ...env, QUOTE_HANG_DECAY_S: '0' } },
    { label: 'max skew', env: { ...env, QUOTE_INV_GAIN: '4', QUOTE_INV_WIDEN: '3', QUOTE_INV_TIGHTEN: '0.9', QUOTE_INV_KAPPA: '4' } },
    { label: 'mild skew', env: { ...env, QUOTE_INV_GAIN: '1', QUOTE_INV_WIDEN: '1', QUOTE_INV_TIGHTEN: '0', QUOTE_INV_KAPPA: '0' } },
    { label: 'no martingale', env: { ...env, QUOTE_MARTI_LEVELS: '0' } },
    { label: 'marti no timer', env: { ...env, QUOTE_MARTI_TIME_S: '0' } },
    { label: 'fast re-quote', env: { ...env, QUOTE_MIN_REST_S: '0', QUOTE_REQUOTE_TOL_BPS: '1' } },
    // PR #105 (Thierry): internal ω on the defaults. flow = Binance perp buy vs sell volume (EMA 30 s, fast);
    // EMA cross = EMA(10 s) - EMA(60 s) of the perp price over its typical size (filtered); both = their average.
    { label: IOMEGA_LABEL.flow, env: { ...env, QUOTE_IOMEGA: 'flow' } },
    { label: IOMEGA_LABEL.ema, env: { ...env, QUOTE_IOMEGA: 'ema' } },
    { label: IOMEGA_LABEL.both, env: { ...env, QUOTE_IOMEGA: 'both' } },
  ];
}
