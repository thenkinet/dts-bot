// propr-client.js: READ-ONLY connection to Propr (propr.xyz), the prop firm whose challenge Thierry bought (6 Dec 2026,
// $5k Classic 1-Step). Propr trades on Hyperliquid but gives no Hyperliquid wallet: everything goes through its own REST
// API (github.com/XBorgLabs/propr-docs, docs/api.md, read 6 Dec 2026).
//
// LOCKED BY DESIGN (PR #168): this file can only READ (health, the challenge attempt, positions, open orders). It has
// no code that places, changes or cancels an order. Sending orders is a later, separate PR, only with Thierry's go.
//
// The key: Propr gives ONE key per user with full account access (no trade-only key). It lives only in the Cloudflare
// secret PROPR_API_KEY (never in wrangler.toml, the repo or a chat); without it only the public health check works.
// Propr allows 1,200 requests a minute per user: one /propr look uses about 7 (up to 12 with 500 positions).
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
  // PR #170: one attempt with its phases (the current phase holds the starting balance).
  async attempt(attemptId) { return (await this.get(`/challenge-attempts/${encodeURIComponent(attemptId)}`)).body; }
  // PR #170: every position of the account, open and closed (for the realized PnL, fees and funding), at most 500.
  async allPositions(accountId) {
    const out = [];
    for (let offset = 0; offset < 500; offset += 100) {
      const { body } = await this.get(`/accounts/${encodeURIComponent(accountId)}/positions`, { limit: 100, offset });
      const page = Array.isArray(body?.data) ? body.data : [];
      out.push(...page);
      if (page.length < 100) break;
    }
    return out;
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
    // PR #170: the list may leave out the phases; the attempt itself has them (its starting balance).
    if (out.attempt?.attemptId && !out.attempt.currentPhase && !out.attempt.phases) {
      try { out.attempt = { ...out.attempt, ...(await client.attempt(out.attempt.attemptId)) }; } catch { /* the list is enough */ }
    }
    if (out.attempt?.accountId) {
      const [p, o] = await Promise.allSettled([client.allPositions(out.attempt.accountId), client.openOrders(out.attempt.accountId)]);
      const all = p.status === 'fulfilled' ? p.value : null;
      // Open = status open and a quantity (a closed one can show "0" for a while, Propr docs).
      out.positions = all ? all.filter((x) => x.status === 'open' && Number(x.quantity) !== 0) : { err: String(p.reason?.message || p.reason).slice(0, 160) };
      out.money = all ? proprMoney(out.attempt, all) : null;
      out.orders = o.status === 'fulfilled' ? o.value : { err: String(o.reason?.message || o.reason).slice(0, 160) };
    }
  } catch (e) { out.err = String(e?.message || e).slice(0, 160); }
  return out;
}

// PR #170: Propr's API has no balance or equity endpoint (openapi.json, read 7 Dec 2026: no GET /accounts/{id}), so we
// compute them the way Propr's rules define them:
//   balance = the current phase's starting balance + realized PnL of every position - their trading fees + funding
//   equity  = balance + unrealized PnL of the open positions (Propr's daily loss and drawdown are measured on equity)
// ASSUMED (to check against Propr's dashboard after the first trade): realizedPnl excludes fees (Propr's example shows
// realizedPnl 0.41 with fees 48.46), and cumulativeFunding is + when received.
export function phaseOf(attempt) {
  const ph = attempt?.currentPhase || (Array.isArray(attempt?.phases) ? attempt.phases.find((x) => x.status === 'active') || attempt.phases[0] : null);
  return ph || null;
}
export function proprMoney(attempt, positions) {
  const ph = phaseOf(attempt);
  const start = Number(ph?.startingBalance ?? attempt?.startingBalance ?? attempt?.initialBalance);
  if (!Number.isFinite(start) || start <= 0) return null;
  const since = ph?.startedAt ? Date.parse(ph.startedAt) : null;
  let realized = 0, fees = 0, funding = 0, unrealized = 0;
  for (const p of positions || []) {
    // Only this phase's positions (a 2-Step's phase 2 starts again from its own balance).
    if (since && p.createdAt && Date.parse(p.createdAt) < since) continue;
    realized += Number(p.realizedPnl) || 0; fees += Number(p.cumulativeTradingFees) || 0; funding += Number(p.cumulativeFunding) || 0;
    if (p.status === 'open') unrealized += Number(p.unrealizedPnl) || 0;
  }
  const balance = start + realized - fees + funding;
  return { start, realized, fees, funding, unrealized, balance, equity: balance + unrealized };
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
  const status = pick(a, ['status']), ph = phaseOf(a);
  lines.push(`  Challenge: ${status ?? '?'}${ph?.order != null ? `, phase ${ph.order}` : ''}, account ${String(a.accountId).slice(-8)}`);
  const m = L.money;
  if (m) {
    lines.push(`  Balance: ${num(m.balance)} USD (start ${num(m.start)}, realized ${num(m.realized)}, fees ${num(m.fees)}, funding ${num(m.funding)})`);
    lines.push(`  Equity: ${num(m.equity)} USD (balance + open PnL ${num(m.unrealized)}); computed by us from Propr's positions`);
    lines.push(`  Profit/loss: ${num(m.equity - m.start)} USD (${num((m.equity / m.start - 1) * 100)}%)`);
  } else {
    const bal = pick(a, ['balance', 'currentBalance', 'equity']), start = pick(a, ['initialBalance', 'startingBalance']);
    lines.push(bal != null || start != null ? `  Balance: ${num(bal)} USD (start ${num(start)})` : '  Balance: not given by Propr (no starting balance found)');
  }
  if (a.failureReason) lines.push(`  FAILED: ${a.failureReason}`);
  const pos = L.positions;
  if (pos?.err) lines.push(`  Positions: could not read (${pos.err})`);
  else if (pos) lines.push(pos.length ? `  Positions:\n${pos.map((x) => `    ${x.asset} ${x.positionSide} ${x.quantity} @ ${num(x.entryPrice, 1)}, mark ${num(x.markPrice, 1)}, PnL ${num(x.unrealizedPnl)} USD, fees ${num(x.cumulativeTradingFees)}`).join('\n')}` : '  Positions: none');
  const od = L.orders;
  if (od?.err) lines.push(`  Open orders: could not read (${od.err})`);
  else if (od) lines.push(od.length ? `  Open orders: ${od.length}\n${od.slice(0, 10).map((o) => `    ${o.side} ${o.quantity} ${o.asset ?? o.base} ${o.type}${o.price ? ` @ ${num(o.price, 1)}` : ''}`).join('\n')}` : '  Open orders: none');
  return lines.join('\n');
}
