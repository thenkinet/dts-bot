// relay-watch.js (PR #161): the Binance perp relay's health, as the relay reports it every 30 s (relayHealth).
// Off the trading path: one small message every 30 s, a few comparisons.
//
// busy%  = the relay's CPU use / its CPU share (1/4 for the big slots, 1 for small-0). Near 100% the relay can no
//          longer read Binance as fast as Binance sends, and the perp price starts arriving late.
// lag    = the worst delay of a 100 ms timer inside the relay over 10 s (a busy or throttled CPU shows here).
//
// Two reports in a row (about a minute) over a limit = one WARNING (app + Telegram) and a black-box line;
// two in a row back under = one INFO. The latest report rides in the black-box heartbeat, so /incidents shows
// the relay's state even after an engine freeze.
export const RELAY_BUSY_PCT = 85;     // busy% at or above this...
export const RELAY_LAG_MS = 200;      // ...or a timer this late = "struggling"
export const RELAY_OK_PCT = 70;       // back under this (and lag under half the limit) = fine again
export const RELAY_IN_A_ROW = 2;

export function busyPct(h) {
  if (h?.cpuPct == null || !(h.vcpu > 0)) return null;
  return Math.round(h.cpuPct / h.vcpu);   // cpuPct is % of one core; share 1/4 -> 25% of a core = 100% busy
}

export class RelayWatch {
  constructor({ alert = null, note = null } = {}) {
    Object.assign(this, { alert, note });
    this.last = null; this.bad = 0; this.good = 0; this.warned = false;
  }

  see(h) {
    const busy = busyPct(h);
    this.last = { slot: h.slot, busy, cpuPct: h.cpuPct, vcpu: h.vcpu, lagMs: h.loopLagMs, perS: h.ratePerS, at: h.at };
    const struggling = (busy != null && busy >= RELAY_BUSY_PCT) || (h.loopLagMs != null && h.loopLagMs >= RELAY_LAG_MS);
    const fine = (busy == null || busy < RELAY_OK_PCT) && (h.loopLagMs == null || h.loopLagMs < RELAY_LAG_MS / 2);
    this.bad = struggling ? this.bad + 1 : 0;
    this.good = fine ? this.good + 1 : 0;
    const what = `relay ${h.slot}: CPU ${busy ?? '?'}% busy (share ${h.vcpu ?? '?'} CPU), timer delay up to ${h.loopLagMs ?? '?'} ms, ${h.ratePerS ?? '?'} Binance msgs/s`;
    if (!this.warned && this.bad >= RELAY_IN_A_ROW) {
      this.warned = true;
      this.note?.('relay_busy', { feed: 'binance perp relay', slot: h.slot, busy, lagMs: h.loopLagMs, perS: h.ratePerS });
      this.alert?.('warning', `Binance perp relay is struggling: ${what}. The perp price may arrive late. If it lasts, the relay needs more CPU (dts-probe small-box.js) or fewer messages.`);
    } else if (this.warned && this.good >= RELAY_IN_A_ROW) {
      this.warned = false;
      this.note?.('relay_ok', { feed: 'binance perp relay', slot: h.slot, busy, lagMs: h.loopLagMs, perS: h.ratePerS });
      this.alert?.('info', `Binance perp relay is fine again: ${what}.`);
    }
  }

  status() { return this.last ? { ...this.last, warned: this.warned } : null; }
}
