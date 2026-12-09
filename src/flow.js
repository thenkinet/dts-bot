// flow.js: Binance perp order flow, and two paper studies built on it (PR #67). Read-only: no network,
// no keys, no orders. Used by /flow in Telegram over the engine's saved hours.
//
// Order flow (OF) = Binance perp market buys minus market sells (BTC) over a window. Each saved 100 ms row
// holds the buys and sells since the row before (perpBuy, perpSell; recorded from PR #67 on).
//
// A. Retail trend follower (Thierry's rule, 2026-11-30). Once per bar (1-minute bars, or volume bars of about
//    a minute), the bar's OF is compared with the OF of the last 60 bars:
//      long side   OF above p75 and up to p90 -> go long. Long and OF above p90 or below p50 -> exit.
//      short side  mirrored: OF below p25 and down to p10 -> go short. Short and OF below p10 or above p50 -> exit.
//    Paper orders are IOC on Paradex's Retail book: filled at the Retail best ask (buy) or bid (sell)
//    FLOW_DELAY_MS after the signal (300 ms Retail speed bump + our ~20 ms), only if that price is within
//    FLOW_IOC_SLIP_BPS of the price at the signal (else the IOC finds nothing: "missed"). Retail fees are 0.
//    Paradex's Retail limits (3/s, 30/min, 500/h, 2,000/day: Paradex support, 5 Dec 2026; PR #191) are obeyed: an order over them is not sent.
// B. Pro maker flow alarm: OF over the last second against its own last 10 minutes. Above pX -> pull our asks
//    (buyers are rushing in); below p(100-X) -> pull our bids. See maker.js onFlowAlarm and replay-quotes.js.

import { ORDER_LIMITS } from './order-budget.js';
export const RETAIL_LIMITS = ORDER_LIMITS.retail.map((w) => [w.ms, w.max]);   // [window ms, max orders] (PR #191: from order-budget.js, was 300/h and 1,000/day)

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
    const has = buy != null && sell != null;
    out.push({ t, rb: v(r, I.rb), ra: v(r, I.ra), net: has ? buy - sell : null, vol: has ? buy + sell : null, perp: v(r, I.perp) });
  }
  return out;
}

export function trendConfig(env = {}, over = {}) {
  const num = (x, d) => (x == null || x === '' || !Number.isFinite(Number(x)) ? d : Number(x));
  return {
    bars: env.FLOW_BARS === 'volume' ? 'volume' : 'time',   // "time" = 1-minute bars; "volume" = equal-volume bars
    barS: num(env.FLOW_BAR_S, 60),                 // time bars: seconds per bar
    barBtc: num(env.FLOW_BAR_BTC, 0),              // volume bars: BTC per bar; 0 = auto, about one bar a minute
    lookback: num(env.FLOW_LOOKBACK_BARS, 60),     // percentiles over the last 60 bars (about an hour)
    delayMs: num(env.FLOW_DELAY_MS, 320),          // Retail speed bump (300 ms) + our send time
    slipBps: num(env.FLOW_IOC_SLIP_BPS, 3),        // IOC limit: at most this far past the price at the signal
    size: num(env.FLOW_TREND_BTC, 0.001),          // paper size, BTC (for the $ column only)
    enter: 75, exitHigh: 90, exitLow: 50,          // Thierry's percentiles (short side mirrored: 25, 10, 50)
    ...over,
  };
}

// A. The Retail trend follower on paper, deciding once per bar. feed(rows) in time order; result() at the end.
// Bar order flow = market buys - market sells inside the bar. Volume bars "auto": each bar holds the median
// 1-minute Binance perp volume of the last hour, so on average about one bar a minute (busier = more bars).
export class TrendFollower {
  constructor(cfg) {
    this.cfg = cfg;
    this.hist = new Samples(cfg.lookback);     // order flow of the last bars
    this.minVols = new Samples(60);            // auto volume bars: Binance perp volume per minute, last hour
    this.bar = null;                           // the bar being built: { start, net, vol }
    this.minute = null;                        // auto volume bars: { m, vol }
    this.pos = 0; this.entry = null;           // +1 long, -1 short, 0 flat; entry = { px, at }
    this.inflight = null;                      // the IOC on its way: { at, target, limit, sigPx, side }
    this.sent = [];                            // send times, for the Retail limits
    this.lastT = null; this.lastRow = null;
    this.trades = []; this.r = { bars: 0, signals: 0, orders: 0, missed: 0, blocked: 0, delayCostSum: 0, delayCostN: 0, gaps: 0, flowMs: 0, firstT: null, lastT: null };
  }

  feed(rows) { for (const row of rows) this.row(row); return this; }

  row(row) {
    const { t } = row;
    if (this.r.firstT == null) this.r.firstT = t;
    // A gap in the record (feed restart, deploy): close at the first row after it; the bar in progress is dropped.
    // Past bars stay as history unless the gap is long (10 min).
    if (this.lastT != null && t - this.lastT > 5000) {
      this.r.gaps++; this.closeAt(row, 'gap'); this.bar = null; this.minute = null;
      if (t - this.lastT > 600_000) this.hist.reset();
    }
    this.lastT = t; this.r.lastT = t;
    if (this.inflight && t >= this.inflight.at + this.cfg.delayMs) this.land(row);
    if (row.net == null) { if (this.pos) this.closeAt(row, 'no flow'); this.bar = null; return; }   // older rows, or perp feed down
    this.r.flowMs += 100;
    this.lastRow = row;
    if (this.cfg.bars === 'time') {
      const b = t - (t % (this.cfg.barS * 1000));
      if (this.bar && b !== this.bar.start) this.close(row);
      if (!this.bar) this.bar = { start: b, net: 0, vol: 0, full: t - b < 1000 };   // a bar joined late is not used
      this.bar.net += row.net; this.bar.vol += row.vol;
    } else {
      const m = t - (t % 60_000);
      if (this.minute && this.minute.m !== m) { this.minVols.push(this.minute.vol); this.minute = null; }
      if (!this.minute) this.minute = { m, vol: 0 };
      this.minute.vol += row.vol;
      if (!this.bar) this.bar = { start: t, net: 0, vol: 0, full: true };
      this.bar.net += row.net; this.bar.vol += row.vol;
      const size = this.cfg.barBtc > 0 ? this.cfg.barBtc : this.minVols.length >= 10 ? this.minVols.p(50) : null;
      if (size > 0 && this.bar.vol >= size) { this.close(row); }
      else if (!(size > 0)) this.bar = null;   // auto size not known yet (10 minutes of data)
    }
  }

  // A bar closes: decide on its order flow, then add it to the history.
  close(row) {
    const b = this.bar; this.bar = null;
    if (!b.full) return;
    this.r.bars++;
    if (this.hist.length >= this.cfg.lookback * 0.8) this.decide(row, b.net);
    this.hist.push(b.net);
  }

  decide(row, of) {
    const c = this.cfg, h = this.hist;
    const [p10, p25, p50, p75, p90] = [100 - c.exitHigh, 100 - c.enter, c.exitLow, c.enter, c.exitHigh].map((q) => h.p(q));
    let target = this.pos;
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
      bars: this.r.bars, barsPerH: flowH ? this.r.bars / flowH : null,
    };
  }
}

// The trend-follower settings /flow compares: Thierry's rule, then one change at a time.
export function trendVariants(env) {
  const base = trendConfig(env);
  return [
    { label: '1-min bars', cfg: { ...base, bars: 'time' } },
    { label: 'volume bars', cfg: { ...base, bars: 'volume' } },
    { label: '1-min, no bump', cfg: { ...base, bars: 'time', delayMs: 20 } },
    { label: 'volume, no bump', cfg: { ...base, bars: 'volume', delayMs: 20 } },
    { label: '1-min, last 30 bars', cfg: { ...base, bars: 'time', lookback: 30 } },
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
  let rows = 0, flowRowsN = 0, trades = 0, rpiTrades = 0, rpiKnown = 0;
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
      for (const m of tm) { const e = tradesToEvents(m); trades += e.length; for (const x of e) { ev.push(x); if (x.rpiKnown) rpiKnown++; if (x.rpi) rpiTrades++; } }
      ev.sort((x, y) => x.at - y.at);
      for (const v of makers) v.r.feed(ev);
    }
    await pause();
  }
  return { from, to, rows, flowRows: flowRowsN, trades, rpiTrades, rpiKnown, trend: trend.map((v) => ({ label: v.label, ...v.r.result() })), makers: makers.map((v) => ({ label: v.label, ...v.r.result() })) };
}

// The maker settings /flow compares: today's, with the flow alarm at two strengths, and (PR #69) the
// same quoting posted as RPI orders (Retail book, Retail takers only), with optimistic and strict fills.
export function makerFlowVariants(env) {
  return [
    { label: 'today', env },
    { label: '+ flow alarm p99', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99' } },
    { label: '+ flow alarm p99.9', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99.9' } },
    { label: 'flow alarm only', env: { ...env, QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99', QUOTE_FAST_CANCEL_BPS: 'off' } },
    { label: 'RPI maker', env: { ...env, QUOTE_VENUE: 'rpi' } },
    { label: 'RPI strict fills', env: { ...env, QUOTE_VENUE: 'rpi', QUOTE_RPI_FILL: 'strict' } },
    { label: 'RPI + flow p99', env: { ...env, QUOTE_VENUE: 'rpi', QUOTE_FLOW_CANCEL: 'on', QUOTE_FLOW_PCT: '99' } },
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
      'A. Retail trend follower: your rule once per bar vs the last 60 bars (IOC on the Retail book, 0 fees)',
      `${'setting'.padEnd(20)}${'trades'.padStart(7)}${'win%'.padStart(6)}${'bp/tr'.padStart(7)}${'tot bp'.padStart(8)}${'300ms'.padStart(7)}${'ord/h'.padStart(7)}`,
      ...out.trend.map((r) => `${r.label.slice(0, 19).padEnd(20)}${String(r.trades).padStart(7)}${n(r.trades ? (100 * r.wins) / r.trades : null, 0).padStart(6)}`
        + `${n(r.avgBp, 2).padStart(7)}${n(r.sumBp, 1).padStart(8)}${n(r.delayCostBp, 2).padStart(7)}${n(r.ordersPerH, 0).padStart(7)}`),
      '',
      `1-min bars: ${a.bars} bars, ${a.longs} longs, ${a.shorts} shorts, average hold ${n(a.avgHoldS / 60, 1)} min, worst drawdown ${n(a.worstDdBp, 1)} bp, ${a.missed} IOC missed (price ran past ${n(a.cfg.slipBps, 0)} bp), ${a.blocked} orders held back by Retail limits, PnL $${n(a.usd, 2)} at ${a.cfg.size} BTC.`,
      'bp/tr = average result per round trip after the Retail spread · 300ms = average bp the price moved against us between signal and fill (the speed bump\'s cost) · ord/h vs the Retail limit of 500/h · volume bars hold the median 1-min Binance volume of the last hour.');
  }
  if (out.makers.length) {
    const m0 = out.makers[0];
    lines.push('', 'B. Pro maker (paper): with and without the 1 s flow alarm, and as RPI orders',
      `${'setting'.padEnd(19)}${'fills'.padStart(6)}${'mkout'.padStart(7)}${'PnL$'.padStart(8)}${'fast'.padStart(6)}${'flow'.padStart(6)}`,
      ...out.makers.map((r) => `${r.label.slice(0, 18).padEnd(19)}${String(r.st.counts.fills).padStart(6)}${n(r.markoutBps, 2).padStart(7)}${n(r.st.pnl, 2).padStart(8)}`
        + `${String(r.st.stats.fastCancels).padStart(6)}${String(r.st.stats.flowCancels || 0).padStart(6)}`),
      '',
      `${out.trades.toLocaleString('en-US')} Paradex trades in the window${m0?.minutes ? `, ${n(m0.minutes / 60, 1)} h replayed` : ''}`
        + (out.rpiKnown ? `, ${(out.rpiTrades || 0).toLocaleString('en-US')} of them RPI (Retail takers on RPI liquidity, the only ones RPI rows can fill on).` : '.'),
      ...(out.makers.some((r) => /^RPI/.test(r.label)) && out.rpiKnown < out.trades
        ? [`${(out.trades - out.rpiKnown).toLocaleString('en-US')} trades were saved before PR #69 without the RPI mark: they never fill the RPI rows, so run /flow on hours after the deploy.`] : []),
      'mkout = bp the price moved for us 1 s after a fill (below 0 = picked off) · fast = Binance-price cancels · flow = flow-alarm cancels.',
      'RPI rows: quotes sit against the Retail best bid/ask and spread, fill only on RPI trades, same 0.5 bp maker fee (RPI fee unverified). Strict = the trade must go through our price, since RPI orders are last in line.',
      'The alarm is checked once per saved 100 ms row, so it is up to 100 ms later than it would be live.');
  }
  lines.push('', 'Unverified: Retail fills assume our small size fills at the Retail best price; the bump is ~315-360 ms as measured by /latencytest retail.');
  return lines.join('\n');
}
