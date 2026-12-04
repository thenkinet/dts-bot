// reconcile.js: our records vs the exchange's, live and after the fact (PR #122, Thierry: compare them "regularly
// and watch for errors afterwards or discrepancies during live trading ... and a process to re-synchronize").
//
// Rules (shared with the CRO): the EXCHANGE IS THE TRUTH. A difference is reported with its exact numbers; the
// automatic response may only reduce risk: our records adopt the exchange's position and orders. Pausing quoting
// and cancelling our own resting orders join it once live quoting exists (today the bot does not quote live).
// Anything bigger (closing a position) is offered to Thierry as an app button with Face ID, never done here.
// Nothing in this file places, changes or cancels an order.

const EPS = 1e-9;
const n = (v) => (v == null || v === '' ? null : Number(v));
const fmt = (x) => (x == null ? 'none' : String(Math.round(Number(x) * 1e8) / 1e8));

// ---- Live, every minute: the real account's ledger (built from Paradex's private messages) vs Paradex's REST answer ----
// state: kept between minutes ({ seen: { key: count } }); a difference must be seen 2 minutes in a row before it
// counts (a fill or an order update may still be on its way). Returns { diffs, alert: { level, text } | null, adopted }.
export const CONFIRM_MINUTES = 2;

export function compareAccount(ledger, snapshot, state = {}) {
  const diffs = [];
  const exPos = n(snapshot?.position?.size) ?? 0;
  // The first reading only sets the starting point (nothing to compare with yet).
  if (!state.started) {
    adopt(ledger, snapshot);
    state.started = true; state.seen = {};
    return { diffs, alert: null, adopted: true, first: true };
  }
  if (Math.abs(exPos - ledger.size) > EPS) diffs.push({ kind: 'position', ours: ledger.size, exchange: exPos });
  const ex = new Map((snapshot?.open || []).map((o) => [String(o.id), o]));
  for (const [id, o] of ledger.open) {
    const e = ex.get(String(id));
    if (!e) diffs.push({ kind: 'order-gone', id, ours: o[5] });                       // we think open, Paradex doesn't
    else if (Math.abs((n(e.remaining) ?? 0) - (o[5] ?? 0)) > EPS) diffs.push({ kind: 'order-remaining', id, ours: o[5], exchange: n(e.remaining) });
  }
  for (const [id, e] of ex) if (!ledger.open.has(id)) diffs.push({ kind: 'order-unknown', id, exchange: n(e.remaining) });   // Paradex has it, we don't

  // Confirm over CONFIRM_MINUTES readings.
  const seen = {};
  for (const d of diffs) { const k = `${d.kind}:${d.id ?? ''}`; seen[k] = (state.seen?.[k] || 0) + 1; }
  state.seen = seen;
  const confirmed = diffs.filter((d) => seen[`${d.kind}:${d.id ?? ''}`] >= CONFIRM_MINUTES);
  if (!confirmed.length) return { diffs, alert: null, adopted: false };
  adopt(ledger, snapshot);
  state.seen = {};
  const pos = confirmed.find((d) => d.kind === 'position');
  const lines = confirmed.slice(0, 8).map(describeDiff);
  const level = pos ? 'critical' : 'warning';
  const text = `RECORDS vs PARADEX: ${confirmed.length} difference(s) for 2 minutes.\n${lines.join('\n')}${confirmed.length > 8 ? `\n... and ${confirmed.length - 8} more` : ''}\n`
    + 'Our records now follow Paradex (the exchange is the truth). Nothing was sent to Paradex.'
    + (pos ? ' Check the position; closing it is your decision (/flatten in the app, Face ID).' : '');
  return { diffs: confirmed, alert: { level, text }, adopted: true };
}

export function describeDiff(d) {
  if (d.kind === 'position') return `Position: ours ${fmt(d.ours)}, Paradex ${fmt(d.exchange)} (gap ${fmt(d.exchange - d.ours)})`;
  if (d.kind === 'order-gone') return `Order ${d.id}: open in our records (${fmt(d.ours)} left), not open on Paradex`;
  if (d.kind === 'order-unknown') return `Order ${d.id}: open on Paradex (${fmt(d.exchange)} left), missing from our records`;
  if (d.kind === 'order-remaining') return `Order ${d.id}: ${fmt(d.ours)} left in our records, ${fmt(d.exchange)} on Paradex`;
  return JSON.stringify(d);
}

// Re-synchronise: our ledger takes the exchange's position and open orders (risk-neutral: only our records change).
export function adopt(ledger, snapshot) {
  const p = snapshot?.position;
  ledger.size = n(p?.size) ?? 0;
  ledger.avg = ledger.size ? n(p?.avgEntry) : null;
  ledger.open = new Map((snapshot?.open || []).map((o) => [String(o.id), [String(o.id), o.side, o.type ?? 'LIMIT', n(o.price), n(o.size), n(o.remaining), o.flags ?? '', o.placed ?? '']]));
}

// ---- After the fact, every hour: our saved records vs Paradex's own history of the same hour ----
// ours: { fills: [[t, fill_id, order_id, side, price, size, fee, liquidity, rpi]], orders: [[t, order_id, status, ..., remaining, flags, reason]] }
// theirs: { fills: [fill events], orders: [order events] } (ledger.js paradexFillEvent / paradexOrderEvent)
export function compareHour(ours, theirs, hourEnd = Infinity) {
  const diffs = [];
  const our = new Map((ours.fills || []).map((r) => [String(r[1]), r]));
  for (const f of theirs.fills || []) {
    const r = our.get(String(f.id));
    if (!r) { diffs.push(['fill-missing', f.id, '', `${f.side} ${fmt(f.size)} @ ${fmt(f.price)}`]); continue; }
    our.delete(String(f.id));
    for (const [name, i, v] of [['price', 4, f.price], ['size', 5, f.size], ['fee', 6, f.fee]]) {
      if (v != null && Math.abs(Number(r[i]) - Number(v)) > 1e-8) diffs.push([`fill-${name}`, f.id, fmt(r[i]), fmt(v)]);
    }
  }
  for (const [id, r] of our) diffs.push(['fill-extra', id, `${r[3]} ${fmt(r[5])} @ ${fmt(r[4])}`, '']);
  // Orders: the last status we recorded vs Paradex's final one.
  const last = new Map();
  for (const r of ours.orders || []) last.set(String(r[1]), r);
  for (const o of theirs.orders || []) {
    if (!(o.t < hourEnd)) continue;   // changed again after the hour: compared in a later hour
    const r = last.get(String(o.id));
    if (!r) { diffs.push(['order-missing', o.id, '', `${o.status} ${o.reason || ''}`.trim()]); continue; }
    if (String(r[2]) !== String(o.status)) diffs.push(['order-status', o.id, r[2], o.status]);
  }
  return diffs;   // rows: [kind, id, ours, paradex]
}
export const RECONCILE_COLS = ['venue', 'market', 'account', 'hour', 'kind', 'id', 'ours', 'paradex'];

// The app warning for an hour with differences.
export function describeHourDiffs(diffs, hour) {
  const at = hour == null ? '' : ` ${new Date(hour + 3_600_000).toISOString().slice(0, 13).replace('T', ' ')}h UTC+1`;
  const lines = diffs.slice(0, 8).map(([kind, id, ours, theirs]) => `${kind} ${id}: ours ${ours || 'none'}, Paradex ${theirs || 'none'}`);
  return `RECORDS vs PARADEX, hour${at}: ${diffs.length} difference(s) in fills or orders.\n${lines.join('\n')}${diffs.length > 8 ? `\n... and ${diffs.length - 8} more` : ''}\nPer line in the archive (account-reconcile). Nothing was sent to Paradex.`;
}
