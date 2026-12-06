// propr-client.js: READ-ONLY connection to Propr (propr.xyz), the prop firm whose challenge Thierry bought (6 Dec 2026,
// $5k Classic 1-Step). Propr trades on Hyperliquid but gives no Hyperliquid wallet: everything goes through its own REST
// API (github.com/XBorgLabs/propr-docs, docs/api.md, read 6 Dec 2026).
//
// LOCKED BY DESIGN (PR #168): this file can only READ (health, the challenge attempt, positions, open orders). It has
// no code that places, changes or cancels an order. Sending orders is a later, separate PR, only with Thierry's go.
//
// The key: Propr gives ONE key per user with full account access (no trade-only key). It lives only in the Cloudflare
// secret PROPR_API_KEY (never in wrangler.toml, the repo or a chat); without it only the public health check works.
// Propr allows 1,200 requests a minute per user: one /propr look uses at most 6.
export const PROPR_API = 'https://api.propr.xyz/v1';
const TIMEOUT_MS = 8_000;

export class ProprError extends Error {
  constructor(status, message) { super(`Propr ${status}: ${message}`); this.status = status; }
}

export class ProprClient {
  constructor({ key = '', base = PROPR_API, fetcher = (...a) => fetch(...a), now = () => Date.now() } = {}) {
    Object.assign(this, { key: String(key || ''), base: String(base || PROPR_API).replace(/\/+$/, ''), fetcher, now });
  }
  get hasKey() { return this.key.startsWith('pk_'); }

  // GET only. Returns { body, ms } (ms = the round trip, to learn Propr's distance from the engine).
  async get(path, params = null, { auth = true } = {}) {
    if (auth && !this.hasKey) throw new ProprError(0, 'no API key (Cloudflare secret PROPR_API_KEY not set)');
    const qs = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString() : '';
    const url = `${this.base}${path}${qs ? `?${qs}` : ''}`;
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    const t0 = this.now();
    try {
      const r = await this.fetcher(url, { method: 'GET', headers: auth ? { 'X-API-Key': this.key } : {}, signal: ctl.signal });
      const ms = this.now() - t0;
      if (!r.ok) {
        let msg = `HTTP ${r.status}`;
        try { const b = await r.json(); msg = b?.message || b?.error || msg; } catch { /* not JSON */ }
        throw new ProprError(r.status, String(msg).slice(0, 160));
      }
      return { body: await r.json(), ms };
    } finally { clearTimeout(timer); }
  }

  health() { return this.get('/health', null, { auth: false }); }
  // The active challenge attempt (its accountId is needed for everything else), or null.
  async activeAttempt() {
    const { body } = await this.get('/challenge-attempts', { status: 'active', limit: 5 });
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : [];
    return list[0] || null;
  }
  async positions(accountId) {
    const { body } = await this.get(`/accounts/${encodeURIComponent(accountId)}/positions`, { status: 'open', limit: 50 });
    // A closed position can show for a while with quantity "0" (Propr docs): left out.
    return (Array.isArray(body?.data) ? body.data : []).filter((p) => Number(p.quantity) !== 0);
  }
  async openOrders(accountId) {
    const { body } = await this.get(`/accounts/${encodeURIComponent(accountId)}/orders`, { status: 'open', limit: 50 });
    return Array.isArray(body?.data) ? body.data : [];
  }
}

// Round trip to Propr from here: n public health checks (no key needed), median and best in ms.
export async function proprPing(client, n = 3) {
  const ms = [];
  let err = null;
  for (let i = 0; i < n; i++) {
    try { ms.push((await client.health()).ms); } catch (e) { err = String(e?.message || e).slice(0, 160); }
  }
  ms.sort((a, b) => a - b);
  return { n: ms.length, median: ms.length ? ms[Math.floor(ms.length / 2)] : null, best: ms.length ? ms[0] : null, err };
}

// Everything /propr shows, read once. Never throws: each part says what failed.
export async function proprLook(client) {
  const out = { ping: await proprPing(client), hasKey: client.hasKey, attempt: null, positions: null, orders: null, err: null };
  if (!client.hasKey) return out;
  try {
    out.attempt = await client.activeAttempt();
    if (out.attempt?.accountId) {
      const [p, o] = await Promise.allSettled([client.positions(out.attempt.accountId), client.openOrders(out.attempt.accountId)]);
      out.positions = p.status === 'fulfilled' ? p.value : { err: String(p.reason?.message || p.reason).slice(0, 160) };
      out.orders = o.status === 'fulfilled' ? o.value : { err: String(o.reason?.message || o.reason).slice(0, 160) };
    }
  } catch (e) { out.err = String(e?.message || e).slice(0, 160); }
  return out;
}

const num = (x, d = 2) => (Number.isFinite(Number(x)) ? Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '-');
// The attempt's numbers whatever Propr names them (its docs list the fields but not their exact names).
const pick = (o, names) => { for (const n of names) if (o && o[n] != null && o[n] !== '') return o[n]; return null; };

export function describePropr(L) {
  const lines = ['Propr (READ ONLY: this bot sends no orders to Propr)'];
  const p = L.ping;
  lines.push(p.n ? `  Reached: yes, round trip ${p.median} ms (best ${p.best} ms, ${p.n} checks)` : `  Reached: NO (${p.err || 'no answer'})`);
  if (!L.hasKey) { lines.push('  Key: not set. Add it as the Cloudflare secret PROPR_API_KEY (never in a chat).'); return lines.join('\n'); }
  lines.push('  Key: set (full access key: kept only as a Cloudflare secret)');
  if (L.err) { lines.push(`  Account: could not read it (${L.err})`); return lines.join('\n'); }
  const a = L.attempt;
  if (!a) { lines.push('  Challenge: no active challenge found'); return lines.join('\n'); }
  const status = pick(a, ['status']), phase = pick(a, ['currentPhase', 'phase']);
  lines.push(`  Challenge: ${status ?? '?'}${phase != null ? `, phase ${typeof phase === 'object' ? (phase.name ?? phase.phase ?? '?') : phase}` : ''}, account ${String(a.accountId).slice(-8)}`);
  const pnl = pick(a, ['totalPnl', 'totalProfitLoss', 'pnl', 'profitLoss']), dd = pick(a, ['maxDrawdown', 'maxDrawdownPct']);
  const bal = pick(a, ['balance', 'currentBalance', 'equity']), start = pick(a, ['initialBalance', 'startingBalance']);
  if (bal != null || start != null) lines.push(`  Balance: ${num(bal)} USD (start ${num(start)})`);
  if (pnl != null) lines.push(`  Profit/loss: ${num(pnl)} USD`);
  if (dd != null) lines.push(`  Worst drawdown (Propr): ${num(dd)}`);
  if (a.failureReason) lines.push(`  FAILED: ${a.failureReason}`);
  const pos = L.positions;
  if (pos?.err) lines.push(`  Positions: could not read (${pos.err})`);
  else if (pos) lines.push(pos.length ? `  Positions:\n${pos.map((x) => `    ${x.asset} ${x.positionSide} ${x.quantity} @ ${num(x.entryPrice, 1)}, mark ${num(x.markPrice, 1)}, PnL ${num(x.unrealizedPnl)} USD, fees ${num(x.cumulativeTradingFees)}`).join('\n')}` : '  Positions: none');
  const od = L.orders;
  if (od?.err) lines.push(`  Open orders: could not read (${od.err})`);
  else if (od) lines.push(od.length ? `  Open orders: ${od.length}\n${od.slice(0, 10).map((o) => `    ${o.side} ${o.quantity} ${o.asset ?? o.base} ${o.type}${o.price ? ` @ ${num(o.price, 1)}` : ''}`).join('\n')}` : '  Open orders: none');
  return lines.join('\n');
}
