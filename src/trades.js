// trades.js: Paradex trades as they print, every one kept, then saved one minute at a time
// (for volume, dollar and tick bars later). Read-only market data.

// Saved trade rows (h1t:). rpi added by PR #69: rows saved before it have 5 columns.
export const TRADE_COLS = ['t', 'at', 'price', 'size', 'side', 'rpi'];
// One saved trade row as a CSV line; older rows get an empty rpi field.
export const tradeLine = (r) => (r.length < TRADE_COLS.length ? [...r, ...Array(TRADE_COLS.length - r.length).fill('')] : r).join(',');

export class Trades {
  constructor({ keepMs = 10 * 60_000 } = {}) {
    this.keepMs = keepMs;
    this.recent = [];   // [{ t, px, sz, side, id, liq }] newest last, kept keepMs in memory
    this.unsaved = [];  // trades not written to storage yet
    this.seen = new Set(); this.seenOrder = [];   // recent ids: the same trade can arrive on two connections
  }

  // One Paradex trade. t = Paradex's stamp (created_at, ms); at = our clock on arrival (ms).
  onTrade(d, at) {
    const tr = { t: Number(d.created_at) || at, at, px: Number(d.price), sz: Number(d.size), side: d.side, id: d.id, kind: d.trade_type };
    if (!(tr.px > 0 && tr.sz > 0)) return null;
    if (tr.id != null) {
      if (this.seen.has(String(tr.id))) return null;
      this.seen.add(String(tr.id)); this.seenOrder.push(String(tr.id));
      if (this.seenOrder.length > 5000) this.seen.delete(this.seenOrder.shift());
    }
    this.recent.push(tr);
    this.unsaved.push(tr);
    const cut = at - this.keepMs;
    let i = 0;
    while (i < this.recent.length && this.recent[i].at < cut) i++;
    if (i) this.recent.splice(0, i);
    return tr;
  }

  last() { return this.recent.at(-1) || null; }

  // Everything since the last call, as compact rows [t, at, price, size, side(+1 buy / -1 sell), rpi].
  // PR #69: rpi = 1 when Paradex marks the trade RPI (a Retail taker filled by RPI liquidity), else 0.
  drain() {
    const rows = this.unsaved.map((x) => [x.t, x.at, x.px, x.sz, String(x.side).toUpperCase() === 'BUY' ? 1 : -1, x.kind === 'RPI' ? 1 : 0]);
    this.unsaved = [];
    return rows;
  }
}
