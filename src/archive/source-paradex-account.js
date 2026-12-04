// archive/source-paradex-account.js: Paradex's own history of our real account, copied every hour (PR #122).
//
// Thierry: trading records "exactly as what is available on an exchange". Our engine keeps its own copy from the
// private channels (ledger.js, datasets account-*); this source also copies what Paradex itself says, as the
// source of truth to check ours against:
//   venue paradex / dataset account-trade-history-paradex   every fill (GET /fills)
//   venue paradex / dataset account-order-history-paradex   every order with its final state (GET /orders-history)
//   venue paradex / dataset account-reconcile                our records vs Paradex's for the hour (reconcile.js),
//                                                            one line per difference; any difference -> app WARNING
// Read-only: the engine makes the GET calls with its login token (/archive/account), at most one hour per call.
// Hours of the last 7 days, oldest first, 6 a run. Off with ARCHIVE_ACCOUNT_HISTORY = "off" or without keys.
// Field names follow Paradex's docs; not yet checked against live answers.
import { ORDER_HISTORY, TRADE_HISTORY, csvCell } from './schemas.js';
import { paradexOrderEvent, paradexFillEvent, ledgerPrefix } from '../ledger.js';
import { compareHour, RECONCILE_COLS, describeHourDiffs } from '../reconcile.js';

const HOUR = 3_600_000;
export const MIN_COVER = 55;   // minutes of our own records an hour needs before it is compared (PR #125)

export const paradexAccountSource = {
  id: 'paradex-account',
  kind: 'history',
  stepHours: 1,
  perRun: 6,
  enabled: (env) => env.ARCHIVE_ACCOUNT_HISTORY !== 'off' && Boolean(env.PARADEX_ACCOUNT) && Boolean(env.PARADEX_PRIVATE_KEY),
  range(env, now) {
    const last = Math.floor((now - 10 * 60_000) / HOUR) * HOUR - HOUR;   // the last hour that ended 10 min ago
    return { first: last - 7 * 24 * HOUR + HOUR, last };
  },
  async collect(hour, { readAccount, readRange, market }) {
    if (!readAccount) throw new Error('no engine link for the account history');
    const j = await readAccount(hour, hour + HOUR);
    const out = {};
    const fills = (j?.fills || []).map((f) => paradexFillEvent(f, null)).filter(Boolean).sort((a, b) => a.t - b.t);
    if (fills.length) out['account-trade-history-paradex'] = { venue: 'paradex', dataset: 'account-trade-history-paradex', cols: TRADE_HISTORY, minutes: null,
      lines: fills.map((e) => ['paradex', market, 'paradex', e.t, e.id, e.orderId, e.side, e.price, e.size, e.fee, e.liquidity, e.rpi ? 1 : ''].map(csvCell).join(',')) };
    const orders = (j?.orders || []).map((o) => paradexOrderEvent(o, null)).filter(Boolean).sort((a, b) => a.t - b.t);
    if (orders.length) out['account-order-history-paradex'] = { venue: 'paradex', dataset: 'account-order-history-paradex', cols: ORDER_HISTORY, minutes: null,
      lines: orders.map((e) => ['paradex', market, 'paradex', e.t, e.id, e.status, e.side, e.type, e.price, e.size, e.remaining, e.flags, e.reason].map(csvCell).join(',')) };
    // PR #122: reconcile the hour: our own records (the engine's ledger of the real account) vs Paradex's.
    // PR #125: only hours our records fully cover (a saved minute for at least MIN_COVER of the 60): an hour before
    // the records began (or with the engine restarting) would only list Paradex's orders as "missing" from ours.
    if (readRange) {
      const ours = { fills: [], orders: [] };
      const minutes = new Set();
      for (const [k, v] of await readRange(ledgerPrefix('paradex'), hour, hour + HOUR)) {
        minutes.add(String(k).split(':').find((x) => /^\d{15}$/.test(x)) ?? k);
        ours.fills.push(...(v?.fills || [])); ours.orders.push(...(v?.orders || []));
      }
      if (minutes.size < MIN_COVER) return out;
      const diffs = compareHour(ours, { fills, orders }, hour + HOUR);
      out['account-reconcile'] = { venue: 'paradex', dataset: 'account-reconcile', cols: RECONCILE_COLS, minutes: null,
        lines: diffs.map((d) => ['paradex', market, 'paradex', hour, ...d].map(csvCell).join(',')), diffs, compared: true };
    }
    return out;
  },
  quality(out, env, hour) {
    const diffs = out['account-reconcile']?.diffs || [];
    return { fills: out['account-trade-history-paradex']?.lines.length || 0, orders: out['account-order-history-paradex']?.lines.length || 0,
      ...(out['account-reconcile'] ? { differences: diffs.length } : {}),
      ...(diffs.length ? { alert: describeHourDiffs(diffs, hour) } : {}) };
  },
};
