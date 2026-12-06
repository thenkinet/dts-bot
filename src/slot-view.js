// slot-view.js: a strategy slot (runner.js) seen by the dashboard like a paper book (PR #156, Thierry: "Can I follow
// the qmm strategy in paper mode on my dashboard"). READ-ONLY: nothing here can place, change or cancel an order.
//
// The dashboard (dashboard.js quoteRow, livePanel; live-push.js) reads a paper book's Maker. SlotView answers the same
// questions for a slot: its paper orders, position, PnL, the fair price its last cycle saw (its "centre") and the
// position's average entry. attachSlotRecords() records the slot for the dashboard by the books' rules: one quote row
// a second, every fill, every order once it has left the book, each fill's markout curve, the minute's activity,
// saved with the minute under the slot's own keys (dashboard.js bookPrefixes: h1qs:<slot>:, h1ms:<slot>:).
// Paper slots only: the live executor never goes through here.
import { MarkoutBook } from './markout.js';
import { quoteRow, fillRow, orderRow, markRow, ACT_COLS, LIVE_HORIZONS_S } from './dashboard.js';

const round8 = (x) => Math.round(x * 1e8) / 1e8;

export class SlotView {
  constructor(runner) {
    this.runner = runner;
    this.oms = runner.oms;
    this.entry = { qty: 0, px: null };   // the position's average entry, from the slot's own fills
    const b = runner.slot?.budget || {};
    this.cfg = { maxPosition: b.maxLots > 0 && b.lot > 0 ? round8(b.maxLots * b.lot) : null, lot: b.lot ?? null };
  }
  get startedAt() { return this.runner.startedAt ?? null; }
  // quoteRow reads lastPx (the price that values the position) and pnlStart (0: a slot counts from its start).
  get stats() { return { lastPx: this.runner.lastFair ?? null, pnlStart: 0 }; }
  // The centre = the fair price the slot's last cycle saw, while it trades.
  get last() {
    const L = this.runner.last, c = this.runner.lastFair;
    return L?.trading && c > 0 ? { quoting: true, centre: { price: c }, reasons: [] } : { quoting: false, centre: null, reasons: L?.reasons || [] };
  }

  // Average entry: adding to the position averages in, reducing keeps it, crossing through flat restarts it.
  onFill(f) {
    const d = (f.side === 'BUY' ? 1 : -1) * f.size, e = this.entry;
    if (!(f.size > 0) || !(f.price > 0)) return;
    if (e.qty === 0 || Math.sign(e.qty) === Math.sign(d)) {
      e.px = ((e.px || 0) * Math.abs(e.qty) + f.price * f.size) / (Math.abs(e.qty) + f.size);
      e.qty = round8(e.qty + d);
    } else {
      const nq = round8(e.qty + d);
      if (Math.abs(nq) < 1e-12) { e.qty = 0; e.px = null; } else if (Math.sign(nq) !== Math.sign(e.qty)) { e.qty = nq; e.px = f.price; } else e.qty = nq;
    }
  }

  // The status livePanel() reads (the shape of Maker.status, only what a slot has).
  status(t = this.runner.now()) {
    const st = this.runner.status(t), L = this.last;
    return {
      upMs: st.upMs, position: st.position, pnl: st.pnl, fees: st.fees, counts: st.counts,
      last: { quoting: L.quoting, reasons: L.reasons, centre: L.centre },
      resting: this.oms.resting(), cfg: this.cfg, maxDrawdown: st.stats?.maxDrawdown ?? null, stats: {}, track: null,
      slot: { id: st.slot, label: st.label, strategy: st.strategy, account: st.account },
    };
  }
}

// Record a slot for the dashboard, under obs.addBook(<slot id>). Returns its SlotView (the engine's makerFor()).
export function attachSlotRecords(obs, runner) {
  const view = new SlotView(runner), sink = obs.addBook(runner.slot.id), oms = runner.oms;
  const marks = new MarkoutBook({ horizons: LIVE_HORIZONS_S, onDone: (rec) => sink.recordMark(markRow(rec, LIVE_HORIZONS_S)) });
  const refAt = (t) => obs.feed.reference(t)?.price ?? null;
  // The slot itself is ticked by attachRunner (runner.js); here only the markouts follow the Binance reference.
  sink.onTick = (t) => { const r = refAt(t); if (r) marks.onRef(t, r); };
  const onFill = oms.onFill, onDone = oms.onDone;
  oms.onFill = (f) => {
    onFill?.(f);
    try {
      view.onFill(f);
      const c = view.last.centre?.price ?? null;
      sink.recordFill(fillRow(f, c));
      marks.add(f, c, refAt(f.at));
    } catch { /* the record never breaks the paper book */ }
  };
  oms.onDone = (o, end, how) => { onDone?.(o, end, how); try { sink.recordOrder(orderRow(o, end, how)); } catch { /* idem */ } };
  sink.quoteRow = (t) => quoteRow(view, t);
  // The minute's activity (ACT_COLS): steps, steps trading, fast cancels, orders placed, cancelled, fills; no quoted width.
  let prev = ACT_COLS.map(() => 0);
  sink.actRow = (peek = false) => {
    const s = runner.stats, c = oms.counts;
    const cur = [s.steps, s.trading, s.fastCancels, c.placed, c.cancelled, c.fills, 0, 0, c.cancelBy?.cycle, c.cancelBy?.toxic, c.cancelBy?.pull];
    const d = cur.map((v, i) => Math.round(((v || 0) - prev[i]) * 1000) / 1000);
    if (!peek) prev = cur.map((v) => v || 0);
    return d;
  };
  return view;
}
