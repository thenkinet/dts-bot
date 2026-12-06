// paradex-watch.js (PR #141): did Paradex change its rules? Asked by the Worker's cron once an hour, off the trading path.
//
// 5 Dec 2026: Paradex support told us the real Retail limits (3/s, 30/min, 500/h, 2,000/day), which differ from the
// docs. A rule change like that can quietly break what the bot assumes. So once an hour the Worker reads Paradex's own
// public settings for our market (GET /v1/markets?market=BTC-USD-PERP: tick size, size step, minimum order value, max
// open orders, price bands, fees by profile, funding, trading mode ...) and the exchange's system settings
// (GET /v1/system/config: chain id, contract addresses, liquidation fee ...). Both are public: no key, no account.
//
// The first run saves them (one INFO with the main values). After that, any difference = one WARNING in the app with
// the old and new value of every setting that changed, and the new values become the reference. Paradex not answering
// is not alerted every hour (the feed and the engine watch see outages); only 6 failed hours in a row = one WARNING,
// because then the address may have moved. The saved settings are one small file in the archive bucket.
import { timed } from './common.js';
import { PRO_FEES } from './order-budget.js';

export const RULES_KEY = 'v1/_index/paradex-rules.json';   // next to the engine watch and the archive's last-run.json
export const RULES_WAIT_MS = 10_000;
export const RULES_FAIL_ALERT = 6;      // failed hourly reads in a row before one WARNING
export const HISTORY_KEEP = 20;         // last changes kept in the file

// Settings that touch our orders directly: marked ★ in the alert so they stand out.
const KEY_FIELDS = /^market\.(price_tick_size|order_size_increment|min_notional|max_order_size|max_open_orders|position_limit|price_bands_width|max_slippage|max_tob_spread|trading_mode|fee_config\..*)$|^system\.(starknet_chain_id|paraclear_address)$/;

// { a: { b: 1 }, c: [2] } -> { 'a.b': '1', 'c': '[2]' }. Arrays stay whole (tags); every value becomes text.
export function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = Array.isArray(v) ? JSON.stringify(v) : String(v);
  }
  return out;
}

// prev, next: flat settings. A setting added or removed counts as a change ("none").
export function diffRules(prev, next) {
  const keys = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort();
  return keys.filter((k) => prev[k] !== next[k]).map((k) => ({ key: k, old: prev[k] ?? 'none', new: next[k] ?? 'none', key_field: KEY_FIELDS.test(k) }));
}

// getJson(path) -> parsed JSON of base + path. Returns the flat settings, or throws with a plain reason.
export async function readRules(getJson, market) {
  const [m, s] = await Promise.all([getJson(`/markets?market=${encodeURIComponent(market)}`), getJson('/system/config')]);
  const row = (m?.results || []).find((r) => r.symbol === market);
  if (!row) throw new Error(`Paradex sent no settings for ${market}`);
  if (!s || typeof s !== 'object' || !Object.keys(s).length) throw new Error('Paradex sent empty system settings');
  return { ...flatten(row, 'market'), ...flatten(s, 'system') };
}

// A Worker getJson for a Paradex REST base (e.g. https://api.prod.paradex.trade/v1).
export const httpGetJson = (base, fetchFn = fetch) => async (path) => {
  const r = await fetchFn(`${base}${path}`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`GET ${path} -> HTTP ${r.status}`);
  return r.json();
};

const pct = (x) => (Number.isFinite(+x) ? `${+(x * 100).toFixed(4)}%` : x);
const bp = (x) => (Number.isFinite(+x) ? `${+(x * 10_000).toFixed(2)} bp` : x);

// The main values, in plain words, for the first-run INFO.
export function rulesSummary(r, market) {
  const f = (k) => r[`market.${k}`] ?? '?';
  return [
    `${market}: tick ${f('price_tick_size')}, size step ${f('order_size_increment')}, min order $${f('min_notional')}, max order ${f('max_order_size')}, max open orders ${f('max_open_orders')}, position limit ${f('position_limit')}.`,
    `Price band ±${pct(f('price_bands_width'))}, trading mode ${f('trading_mode')}.`,
    `Fees: Pro (API) maker ${bp(f('fee_config.api_fee.maker_fee.fee'))} / taker ${bp(f('fee_config.api_fee.taker_fee.fee'))}; Retail maker ${bp(f('fee_config.interactive_fee.maker_fee.fee'))} / taker ${bp(f('fee_config.interactive_fee.taker_fee.fee'))}; RPI maker ${bp(f('fee_config.rpi_fee.maker_fee.fee'))}.`,
    // PR #156: Paradex's base settings, not what we charge: say so, so the two are never confused.
    `(These are Paradex's base settings. Our paper books and replay charge the fee page's Pro rates: taker ${PRO_FEES.takerFeeBps} bp, maker ${PRO_FEES.makerFeeBps} bp.)`,
  ].join('\n');
}

export function changeText(changes, market) {
  const lines = changes.slice(0, 25).map((c) => `${c.key_field ? '★ ' : ''}${c.key}: ${c.old} → ${c.new}`);
  if (changes.length > 25) lines.push(`… and ${changes.length - 25} more (see ${RULES_KEY} in the archive bucket).`);
  const key = changes.some((c) => c.key_field);
  return `Paradex changed ${changes.length} setting${changes.length > 1 ? 's' : ''} (${market} or exchange-wide)${key ? '; ★ = touches our orders' : ''}:\n${lines.join('\n')}\nThe bot keeps running; check whether our limits or quoting rules need a change.`;
}

// read(): flat settings (readRules). load()/save(state): the rules file. alert(level, text). now(): ms.
export async function paradexRulesWatch({ read, load, save, alert, market = 'BTC-USD-PERP', now = () => Date.now() }) {
  const t = now();
  const prev = (await load().catch(() => null)) || {};
  let rules;
  try {
    rules = await timed(read(), RULES_WAIT_MS, 'Paradex');
  } catch (e) {
    const error = String(e?.message || e);
    const fails = (prev.fails || 0) + 1;
    if (fails === RULES_FAIL_ALERT) {
      await alert('warning', `Paradex rules watch: could not read Paradex's settings for ${fails} hours in a row (${error}). Trading is not affected; the address may have moved. It keeps trying every hour.`);
    }
    await save({ ...prev, fails, error, failedAt: t });
    return { ok: false, fails };
  }
  if (!prev.rules) {
    await save({ rules, savedAt: t, checkedAt: t, fails: 0, history: [] });
    await alert('info', `Paradex rules watch started: ${Object.keys(rules).length} settings saved as the reference. You will hear from it only when one changes.\n${rulesSummary(rules, market)}`);
    return { ok: true, first: true };
  }
  const changes = diffRules(prev.rules, rules);
  if (!changes.length) {
    // Written at most once a day when nothing changed, so the file shows the watch is alive without an hourly write.
    if (prev.fails || t - (prev.checkedAt || 0) >= 86_400_000) await save({ ...prev, checkedAt: t, fails: 0, error: null });
    return { ok: true, changes: 0 };
  }
  const history = [{ at: t, changes }, ...(prev.history || [])].slice(0, HISTORY_KEEP);
  await save({ rules, savedAt: t, checkedAt: t, fails: 0, history });
  await alert('warning', changeText(changes, market));
  return { ok: true, changes: changes.length };
}
