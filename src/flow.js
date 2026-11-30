// flow.js: Binance perp order flow, and two paper studies built on it (PR #67). Read-only: no network,
// no keys, no orders. Used by /flow in Telegram over the engine's saved hours.
//
// Order flow (OF) = Binance perp market buys minus market sells (BTC) over a window. Each saved 100 ms row
// holds the buys and sells since the row before (perpBuy, perpSell; recorded from PR #67 on).
//
// A. Retail trend follower (Thierry's rule, 2026-11-30). Every second, OF over the last minute is compared
//    with the OF values of the minute before (one per second):
//      long side   OF above p75 and up to p90 -> go long. Long and OF above p90 or below p50 -> exit.
//      short side  mirrored: OF below p25 and down to p10 -> go short. Short and OF below p10 or above p50 -> exit.
//    Paper orders are IOC on Paradex's Retail book: filled at the Retail best ask (buy) or bid (sell)
//    FLOW_DELAY_MS after the signal (300 ms Retail speed bump + our ~20 ms), only if that price is within
//    FLOW_IOC_SLIP_BPS of the price at the signal (else the IOC finds nothing: "missed"). Retail fees are 0.
//    Paradex's Retail limits (3/s, 30/min, 300/h, 1,000/day) are obeyed: an order over them is not sent.
// B. Pro maker flow alarm: OF over the last second against its own last 10 minutes. Above pX -> pull our asks
//    (buyers are rushing in); below p(100-X) -> pull our bids. See maker.js onFlowAlarm and replay-quotes.js.

export const RETAIL_LIMITS = [[1000, 3], [60_000, 30], [3_600_000, 300], [86_400_000, 1000]];   // [window ms, max orders]

// The q-th percentile (0-100) of a sorted array (nearest rank).
export function pct(sorted, q) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((q / 100) * sorted.length) - 1))];
}

// A running sum over the last windowMs of (t, x) points.
export class WindowSum {
  constructor(windowMs) { this.windowMs = windowMs; this.q = []; this.head = 0; this.sum = 0; }
  push(t, x) {
    this.q.push([t, x]); this.sum += x;
    while (this.head < this.q.length && this.q[this.head][0] <= t - this.windowMs) { this.sum -= this.q[this.head][1]; this.head++; }
    if (this.head > 4096) { this.q = this.q.slice(this.head); this.head = 0; }
    return this.sum;
  }
  first() { return this.head < this.q.length ? this.q[this.head][0] : null; }
  reset() { this.q = []; this.head = 0; this.sum = 0; }
}

// The last n samples (one a second), also kept sorted (insert and remove by binary search).
const lowerBound = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; };
export class Samples {
  constructor(n) { this.n = n; this.a = []; this.sorted = []; }
  push(x) {
    this.a.push(x); this.sorted.splice(lowerBound(this.sorted, x), 0, x);
    if (this.a.length > this.n) { const old = this.a.shift(); this.sorted.splice(lowerBound(this.sorted, old), 1); }
  }
  get length() { return this.a.length; }
  p(q) { return pct(this.sorted, q); }
  reset() { this.a = []; this.sorted = []; }
}

// One saved minute ({ cols, rows } under h1s:) as flow rows. Rows saved before PR #67 have no flow (null).
export function flowRows(minute) {
  const cols = minute?.cols || [], ix = (c) => cols.indexOf(c);
  const I = { t: ix('t'), rb: ix('retailBid'), ra: ix('retailAsk'), buy: ix('perpBuy'), sell: ix('perpSell'), perp: ix('perpUsd') };
  const v = (r, i) => (i < 0 || r[i] == null || r[i] === '' ? null : Number(r[i]));
  const out = [];
  for (const r of minute?.rows || []) {
    const t = v(r, I.t); if (t == null) continue;
    const buy = v(r, I.buy), sell = v(r, I.sell);
    out.push({ t, rb: v(r, I.rb), ra: v(r, I.ra), net: buy == null || sell == null ? null : buy - sell, perp: v(r, I.perp) });
  }
  return out;
}

export function trendConfig(env = {}, over = {}) {
  const num = (x, d) => (x == null || x === '' || !Number.isFinite(Number(x)) ? d : Number(x));
  return {
    windowS: num(env.FLOW_TREND_WINDOW_S, 60),     // order flow summed over the last minute
    pctWindowS: num(env.FLOW_PCT_WINDOW_S, 60),    // its percentiles over the minute before (one value a second)
    delayMs: num(env.FLOW_DELAY_MS, 320),          // Retail speed bump (300 ms) + our send time
    slipBps: num(env.FLOW_IOC_SLIP_BPS, 3),        // IOC limit: at most this far past the price at the signal
    size: num(env.FLOW_TREND_BTC, 0.001),          // paper size, BTC (for the $ column only)
    enter: 75, exitHigh: 90, exitLow: 50,          // Thierry's percentiles (short side mirrored: 25, 10, 50)
    minHoldS: num(env.FLOW_MIN_HOLD_S, 0),         // 0 = exit as soon as the rule says (Thierry's rule as drawn)
    ...over,
  };
}

// A. The Retail trend follower on paper. feed(rows) in time order; result() at the end.
export class TrendFollower {
  constructor(cfg) {
    this.cfg = cfg;
    this.of = new WindowSum(cfg.windowS * 1000);
    this.hist = new Samples(cfg.pctWindowS);
    this.pos = 0; this.entry = null;           // +1 long, -1 short, 0 flat; entry = { px, at, size }
    this.inflight = null;                      // the IOC on its way: { at, target, limit, sigPx, side }
    this.sent = [];                            // send times, for the Retail limits
    this.lastSec = null; this.lastT = null; this.startT = null; this.lastRow = null;
    this.trades = []; this.r = { signals: 0, orders: 0, missed: 0, blocked: 0, delayCostSum: 0, delayCostN: 0, gaps: 0, flowMs: 0, firstT: null, lastT: null };
  }

  feed(rows) { for (const row of rows) this.row(row); return this; }

  row(row) {
    const { t } = row;
    if (this.r.firstT == null) this.r.firstT = t;
    // A gap in the record (feed restart, deploy): close at the first row after it and start over.
    if (this.lastT != null && t - this.lastT > 5000) { this.r.gaps++; this.closeAt(row, 'gap'); this.restart(); }
    this.lastT = t; this.r.lastT = t;
    if (this.inflight && t >= this.inflight.at + this.cfg.delayMs) this.land(row);
    if (row.net == null) { if (this.pos) this.closeAt(row, 'no flow'); this.restart(); return; }   // older rows, or perp feed down
    if (this.startT == null) this.startT = t;
    this.r.flowMs += 100;
    this.lastRow = row;
    const of = this.of.push(t, row.net);
    const sec = t - (t % 1000);
    if (sec === this.lastSec) return;
    this.lastSec = sec;
    const warm = t - this.startT >= this.cfg.windowS * 1000 && this.hist.length >= this.cfg.pctWindowS * 0.8;
    if (warm) this.decide(row, of);
    this.hist.push(of);
  }

  restart() { this.of.reset(); this.hist.reset(); this.startT = null; this.lastSec = null; }

  decide(row, of) {
    const c = this.cfg, h = this.hist;
    const [p10, p25, p50, p75, p90] = [100 - c.exitHigh, 100 - c.enter, c.exitLow, c.enter, c.exitHigh].map((q) => h.p(q));
    let target = this.pos;
    const held = !this.entry || row.t - this.entry.at >= c.minHoldS * 1000;
    if (!held) return;
    if (this.pos > 0 && (of > p90 || of < p50)) target = 0;
    if (this.pos < 0 && (of < p10 || of > p50)) target = 0;
    if (target <= 0 && of > p75 && of <= p90) target = 1;
    else if (target >= 0 && of < p25 && of >= p10) target = -1;
    if (target === this.pos || this.inflight) return;
    this.r.signals++;
    if (!(row.rb > 0 && row.ra > 0)) return;
    if (!this.allowed(row.t)) { this.r.blocked++; return; }
    const side = target > this.pos ? 'BUY' : 'SELL', sigPx = side === 'BUY' ? row.ra : row.rb;
    const limit = side === 'BUY' ? sigPx * (1 + c.slipBps / 1e4) : sigPx * (1 - c.slipBps / 1e4);
    this.sent.push(row.t); this.r.orders++;
    this.inflight = { at: row.t, target, side, sigPx, limit };
  }

  // Paradex's Retail limits: an order is sent only if it fits all four windows.
  allowed(t) {
    while (this.sent.length && this.sent[0] <= t - 86_400_000) this.sent.shift();
    for (const [ms, max] of RETAIL_LIMITS) { let n = 0; for (let i = this.sent.length - 1; i >= 0 && this.sent[i] > t - ms; i--) n++; if (n >= max) return false; }
    return true;
  }

  // The IOC reaches the book: fill at the Retail best price now, if within its limit.
  land(row) {
    const o = this.inflight; this.inflight = null;
    const px = o.side === 'BUY' ? row.ra : row.rb;
    if (!(px > 0) || (o.side === 'BUY' ? px > o.limit + 1e-9 : px < o.limit - 1e-9)) { this.r.missed++; return; }
    this.r.delayCostSum += ((o.side === 'BUY' ? px - o.sigPx : o.sigPx - px) / o.sigPx) * 1e4; this.r.delayCostN++;
    if (this.pos !== 0) this.book(px, row.t, 'rule');
    this.pos = o.target;
    this.entry = o.target ? { px, at: row.t } : null;
  }

  // A position closed at px.
  book(px, t, why) {
    const e = this.entry; if (!e) return;
    const bp = (this.pos * (px - e.px) / e.px) * 1e4;
    this.trades.push({ dir: this.pos, entry: e.px, exit: px, bp, usd: this.pos * (px - e.px) * this.cfg.size, holdMs: t - e.at, why });
    this.entry = null;
  }

  // Close at the row's Retail price (a gap, or the end of the data).
  closeAt(row, why) {
    this.inflight = null;
    if (!this.pos) return;
    const px = this.pos > 0 ? row.rb : row.ra;
    if (px > 0) this.book(px, row.t, why);
    this.pos = 0;
  }

  result() {
    if (this.pos && this.lastRow) this.closeAt(this.lastRow, 'end');
    const tr = this.trades, n = tr.length, sum = tr.reduce((a, x) => a + x.bp, 0);
    let cum = 0, peak = 0, dd = 0;
    for (const x of tr) { cum += x.bp; peak = Math.max(peak, cum); dd = Math.min(dd, cum - peak); }
    const flowH = this.r.flowMs / 3_600_000;
    return {
      cfg: this.cfg, trades: n, wins: tr.filter((x) => x.bp > 0).length, sumBp: sum, avgBp: n ? sum / n : null,
      usd: tr.reduce((a, x) => a + x.usd, 0), worstDdBp: dd, avgHoldS: n ? tr.reduce((a, x) => a + x.holdMs, 0) / n / 1000 : null,
      longs: tr.filter((x) => x.dir > 0).length, shorts: tr.filter((x) => x.dir < 0).length,
      delayCostBp: this.r.delayCostN ? this.r.delayCostSum / this.r.delayCostN : null,
      orders: this.r.orders, ordersPerH: flowH ? this.r.orders / flowH : null, missed: this.r.missed, blocked: this.r.blocked, gaps: this.r.gaps, flowH,
    };
  }
}

// The trend-follower settings /flow compares: Thierry's rule, then one change at a time.
export function trendVariants(env) {
  const base = trendConfig(env);
  return [
    { label: 'your rule, 1 min', cfg: base },
    { label: 'no speed bump', cfg: { ...base, delayMs: 20 } },
    { label: 'hold at least 15 s', cfg: { ...base, minHoldS: 15 } },
    { label: 'flow over 30 s', cfg: { ...base, windowS: 30 } },
    { label: 'flow over 2 min', cfg: { ...base, windowS: 120 } },
  ];
}

// B. The Pro maker's flow alarm: OF over the last windowMs against its own recent history (one value a
// second over histMin minutes). Returns 'SELL' (pull asks: buyers rushing in), 'BUY' (pull bids) or null.
export class FlowAlarm {
  constructor({ windowMs = 1000, pct: p = 99, histMin = 10 } = {}) {
    Object.assign(this, { p });
    this.of = new WindowSum(windowMs);
    this.hist = new Samples(histMin * 60);
    this.lastSec = null; this.hi = null; this.lo = null; this.lastT = null;
  }
  onRow(t, net) {
    if (net == null || (this.lastT != null && t - this.lastT > 5000)) { this.of.reset(); this.hist.reset(); this.hi = this.lo = null; }
    this.lastT = t;
    if (net == null) return null;
    const of = this.of.push(t, net);
    const sec = t - (t % 1000);
    if (sec !== this.lastSec) {
      this.lastSec = sec; this.hist.push(of);
      if (this.hist.length >= 120) { this.hi = this.hist.p(this.p); this.lo = this.hist.p(100 - this.p); }   // 2 min to warm up
    }
    if (this.hi == null) return null;
    if (of > this.hi && of > 0) return 'SELL';
    if (of < this.lo && of < 0) return 'BUY';
    return null;
  }
}

// Run A over the engine's saved hours, and B through step 2's replay (replay-quotes.js), reading the data once.
// readMinutes(kind, from, to) -> saved minutes. makerRuns: QuoteReplay instances fed the same events.
export async function flowStored({ readMinutes, from, to, env, makerVariants = [], QuoteReplay, rowsToEvents, tradesToEvents, sliceMs = 10 * 60_000, pause = async () => {} }) {
  const trend = trendVariants(env).map((v) => ({ ...v, r: new TrendFollower(v.cfg) }));
  const makers = makerVariants.map((v) => ({ ...v, r: new QuoteReplay(v.env) }));
  let rows = 0, flowRowsN = 0, trades = 0;
  for (let a = from; a < to; a += sliceMs) {
    const b = Math.min(to, a + sliceMs);
    const [rm, tm] = await Promise.all([readMinutes('rows', a, b), makers.length ? readMinutes('trades', a, b) : []]);
    const fr = [];
    for (const m of rm) { for (const x of flowRows(m)) { fr.push(x); if (x.net != null) flowRowsN++; } rows += m.rows?.length || 0; }
    fr.sort((x, y) => x.t - y.t);
    for (const v of trend) v.r.feed(fr);
    if (makers.length) {
      const ev = [];
      for (const m of rm) for (const x of rowsToEvents(m)) ev.push(x);
      for (const m of tm) { const e = tradesToEvents(m); trades += e.length; for (const x of e) ev.push(x); }
      ev.sort((x, y) => x.at - y.at);
      for (const v of makers) v.r.feed(ev);
    }
    await pause();
  }
  return { from, to, rows, flowRows: flowRowsN, trades, trend: trend.map((v) => ({ label: v.label, ...v.r.result() })), makers: makers.map((v) => ({ label: v.label, ...v.r.result() })) };
}

// The maker settings /flow compares: today's, and with the flow alarm at two strengths.
export function makerFlowVariants(env) {
  return [
    { label: 'today', env },
    { label: '+ flow alarm p99', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99' } },
    { label: '+ flow alarm p99.9', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99.9' } },
    { label: 'flow alarm only', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99', QUOTE_FAST_CANCEL_BPS: 'off' } },
  ];
}

// The /flow answer: two small tables and what they mean.
export function describeFlow(out) {
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(d));
  const hrs = (out.to - out.from) / 3_600_000;
  const lines = [`Order-flow study over the last ${n(hrs, 1)} h (paper only, no orders)`];
  const a = out.trend[0];
  if (!out.flowRows) {
    lines.push('', 'No Binance order flow saved in that window yet: rows carry it only from PR #67 on. Ask again after a few hours.');
  } else {
    lines.push(`Binance flow recorded for ${n(a.flowH, 1)} h of it.`, '',
      'A. Retail trend follower (IOC on the Retail book, 0 fees)',
      `${'setting'.padEnd(18)}${'trades'.padStart(7)}${'win%'.padStart(6)}${'bp/tr'.padStart(7)}${'tot bp'.padStart(8)}${'300ms'.padStart(7)}${'ord/h'.padStart(7)}`,
      ...out.trend.map((r) => `${r.label.slice(0, 17).padEnd(18)}${String(r.trades).padStart(7)}${n(r.trades ? (100 * r.wins) / r.trades : null, 0).padStart(6)}`
        + `${n(r.avgBp, 2).padStart(7)}${n(r.sumBp, 1).padStart(8)}${n(r.delayCostBp, 2).padStart(7)}${n(r.ordersPerH, 0).padStart(7)}`),
      '',
      `Your rule: ${a.longs} longs, ${a.shorts} shorts, average hold ${n(a.avgHoldS, 0)} s, worst drawdown ${n(a.worstDdBp, 1)} bp, ${a.missed} IOC missed (price ran past ${n(a.cfg.slipBps, 0)} bp), ${a.blocked} orders held back by Retail limits, PnL $${n(a.usd, 2)} at ${a.cfg.size} BTC.`,
      'bp/tr = average result per round trip after the Retail spread · 300ms = average bp the price moved against us between signal and fill (the speed bump\'s cost) · ord/h vs the Retail limit of 300/h.');
  }
  if (out.makers.length) {
    const m0 = out.makers[0];
    lines.push('', 'B. Pro maker (paper), with and without the 1 s flow alarm',
      `${'setting'.padEnd(19)}${'fills'.padStart(6)}${'mkout'.padStart(7)}${'PnL$'.padStart(8)}${'fast'.padStart(6)}${'flow'.padStart(6)}`,
      ...out.makers.map((r) => `${r.label.slice(0, 18).padEnd(19)}${String(r.st.counts.fills).padStart(6)}${n(r.markoutBps, 2).padStart(7)}${n(r.st.pnl, 2).padStart(8)}`
        + `${String(r.st.stats.fastCancels).padStart(6)}${String(r.st.stats.flowCancels || 0).padStart(6)}`),
      '',
      `${out.trades.toLocaleString('en-US')} Paradex trades in the window${m0?.minutes ? `, ${n(m0.minutes / 60, 1)} h replayed` : ''}.`,
      'mkout = bp the price moved for us 1 s after a fill (below 0 = picked off) · fast = Binance-price cancels · flow = flow-alarm cancels.',
      'The alarm is checked once per saved 100 ms row, so it is up to 100 ms later than it would be live.');
  }
  lines.push('', 'Unverified: Retail fills assume our small size fills at the Retail best price; the 300 ms bump is taken from Paradex\'s docs.');
  return lines.join('\n');
}
