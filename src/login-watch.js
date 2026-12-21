// login-watch.js (PR #228): is the main Paradex connection logged in? Checked on the recorder's tick, off the trading path.
//
// 17 Dec 2026 (Paradex v1.176.5): connections that are not logged in get the market summary (mark price, funding,
// open interest) only every 5 s. Our main connection logs in with the account, but if the login fails it carries on
// with public data only, and nobody was told. Now: logged out for LOGIN_GRACE_MS while connected = one WARNING;
// logged in again after that = one INFO. A reconnect that logs in within the grace time says nothing.
// The order book, trades and fair price are on other channels and are not slowed.
export const LOGIN_GRACE_MS = 120_000;

export class LoginWatch {
  // alert(level, text). expected: this connection is meant to log in (the engine has account keys).
  constructor({ alert, expected = true, graceMs = LOGIN_GRACE_MS } = {}) {
    this.alert = alert; this.expected = expected; this.graceMs = graceMs;
    this.outSince = null; this.alerted = false;
  }

  // sock: { state, stats: { private, authError } }. Returns 'warned', 'recovered' or null.
  check(t, sock) {
    if (!this.expected || !sock || sock.state !== 'open' || sock.stats?.private == null) return null;
    if (sock.stats.private) {
      this.outSince = null;
      if (!this.alerted) return null;
      this.alerted = false;
      this.alert?.('info', 'Paradex connection logged in again: mark price and funding are back to full speed.');
      return 'recovered';
    }
    this.outSince ??= t;
    if (this.alerted || t - this.outSince < this.graceMs) return null;
    this.alerted = true;
    const why = sock.stats.authError ? ` (${sock.stats.authError})` : '';
    this.alert?.('warning', `Paradex connection is running WITHOUT logging in${why}. Since 17 Dec Paradex sends the market summary (mark price, funding) only every 5 s to such connections, and our own orders and fills are not seen live. The order book, trades and fair price are not affected. It retries the login at the next reconnect.`);
    return 'warned';
  }
}
