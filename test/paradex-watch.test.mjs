// paradex-watch.test.mjs (PR #141): the hourly Paradex rules watch (src/paradex-watch.js).
import assert from 'node:assert/strict';
import { paradexRulesWatch, readRules, flatten, diffRules, httpGetJson, RULES_FAIL_ALERT } from '../src/paradex-watch.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };

// Paradex's real answer for BTC-USD-PERP, read 5 Dec 2026 (GET /v1/markets?market=BTC-USD-PERP).
const MARKET = { results: [{ symbol: 'BTC-USD-PERP', base_currency: 'BTC', quote_currency: 'USD', settlement_currency: 'USDC', order_size_increment: '0.00001', price_tick_size: '0.1', min_notional: '10', open_at: 1696431006398, expiry_at: 0, asset_kind: 'PERP', market_kind: 'cross', position_limit: '300', price_bands_width: '0.05', max_slippage: '0.001', max_open_orders: 150, max_funding_rate: '0.02', delta1_cross_margin_params: { imf_base: '0.02', imf_shift: '0', imf_factor: '0', mmf_factor: '0.5' }, price_feed_id: 'GVXRSBjFk6e6J3NbVPXohDJetcTjaeeuykUpbQF8UoMU', oracle_ewma_factor: '0.12945779635696708', max_order_size: '100', max_funding_rate_change: '0.0002', max_tob_spread: '0.01', interest_rate: '0.0001', clamp_rate: '0.0005', funding_period_hours: 8, funding_multiplier: 1, tags: ['LAYER-1'], fee_config: { interactive_fee: { maker_fee: { fee: '0' }, taker_fee: { fee: '0' } }, api_fee: { maker_fee: { fee: '0' }, taker_fee: { fee: '0.0002' } }, rpi_fee: { maker_fee: { fee: '0' }, taker_fee: { fee: '0.0002' } } }, fee_provision_rate: '0.00045', trading_mode: 'STANDARD' }] };
const SYSTEM = { environment: 'prod', starknet_chain_id: 'PRIVATE_SN_PARACLEAR_MAINNET', paraclear_address: '0x3ca9', liquidation_fee: '0.7', bridged_tokens: [{ name: 'USDC', decimals: 6 }] };
const clone = (x) => JSON.parse(JSON.stringify(x));
const getJsonOf = (market, system) => async (path) => (path.startsWith('/markets') ? market : system);

await t('flatten: nested objects become dotted names, arrays stay whole, values become text', () => {
  assert.deepEqual(flatten({ a: { b: 1 }, c: [2, 'x'], d: true }), { 'a.b': '1', c: '[2,"x"]', d: 'true' });
});

await t('readRules: our market and the system settings, flat; a missing market is a plain error', async () => {
  const r = await readRules(getJsonOf(MARKET, SYSTEM), 'BTC-USD-PERP');
  assert.equal(r['market.price_tick_size'], '0.1');
  assert.equal(r['market.max_open_orders'], '150');
  assert.equal(r['market.fee_config.api_fee.taker_fee.fee'], '0.0002');
  assert.equal(r['system.starknet_chain_id'], 'PRIVATE_SN_PARACLEAR_MAINNET');
  await assert.rejects(() => readRules(getJsonOf({ results: [] }, SYSTEM), 'BTC-USD-PERP'), /no settings for BTC-USD-PERP/);
  await assert.rejects(() => readRules(getJsonOf(MARKET, {}), 'BTC-USD-PERP'), /empty system settings/);
});

await t('diffRules: changed, added and removed settings; key fields marked', () => {
  const d = diffRules({ 'market.price_tick_size': '0.1', 'market.tags': '[]', 'market.gone': 'x' }, { 'market.price_tick_size': '0.5', 'market.tags': '[]', 'market.new': 'y' });
  assert.deepEqual(d.map((c) => [c.key, c.old, c.new, c.key_field]), [
    ['market.gone', 'x', 'none', false], ['market.new', 'none', 'y', false], ['market.price_tick_size', '0.1', '0.5', true]]);
});

await t('httpGetJson: reads base + path; an HTTP error is a plain reason', async () => {
  let asked;
  const ok = httpGetJson('https://p/v1', async (u) => { asked = u; return { ok: true, json: async () => ({ a: 1 }) }; });
  assert.deepEqual(await ok('/system/config'), { a: 1 }); assert.equal(asked, 'https://p/v1/system/config');
  await assert.rejects(() => httpGetJson('https://p/v1', async () => ({ ok: false, status: 503 }))('/x'), /HTTP 503/);
});

await t('watch: first run = reference + one INFO; same = quiet; a change = one WARNING with old and new', async () => {
  let file = null, clock = 1_000_000, market = clone(MARKET);
  const alerts = [], saves = [];
  const run = () => paradexRulesWatch({ read: () => readRules(getJsonOf(market, SYSTEM), 'BTC-USD-PERP'), load: async () => file, save: async (s) => { file = s; saves.push(s); }, alert: async (l, x) => alerts.push([l, x]), now: () => clock });
  assert.deepEqual(await run(), { ok: true, first: true });
  assert.equal(alerts[0][0], 'info'); assert.match(alerts[0][1], /tick 0\.1, size step 0\.00001, min order \$10/);
  assert.match(alerts[0][1], /Pro \(API\) maker 0 bp \/ taker 2 bp/); assert.match(alerts[0][1], /Price band ±5%/);
  assert.match(alerts[0][1], /Our paper books and replay charge the fee page's Pro rates: taker 4\.5 bp, maker 0\.5 bp/);   // PR #156
  clock += 3_600_000;
  assert.deepEqual(await run(), { ok: true, changes: 0 });
  assert.equal(alerts.length, 1, 'nothing changed: no alert'); assert.equal(saves.length, 1, 'and no hourly write');
  market.results[0].max_open_orders = 100; market.results[0].fee_config.api_fee.maker_fee.fee = '0.00005';
  clock += 3_600_000;
  assert.deepEqual(await run(), { ok: true, changes: 2 });
  const [lvl, text] = alerts.at(-1);
  assert.equal(lvl, 'warning');
  assert.match(text, /Paradex changed 2 settings/);
  assert.match(text, /★ market\.max_open_orders: 150 → 100/);
  assert.match(text, /★ market\.fee_config\.api_fee\.maker_fee\.fee: 0 → 0\.00005/);
  assert.equal(file.rules['market.max_open_orders'], '100', 'new values are the new reference');
  assert.equal(file.history.length, 1);
  clock += 3_600_000;
  assert.deepEqual(await run(), { ok: true, changes: 0 }, 'told once, not every hour');
  assert.equal(alerts.length, 2);
});

await t('watch: Paradex not answering = quiet until 6 hours in a row, then one WARNING; the reference is kept', async () => {
  let file = { rules: { 'market.price_tick_size': '0.1' }, checkedAt: 0 }, clock = 1_000_000;
  const alerts = [];
  const run = (read) => paradexRulesWatch({ read, load: async () => file, save: async (s) => { file = s; }, alert: async (l, x) => alerts.push([l, x]), now: () => clock });
  for (let i = 1; i <= RULES_FAIL_ALERT + 2; i++) { assert.equal((await run(() => Promise.reject(new Error('GET /markets -> HTTP 502')))).fails, i); clock += 3_600_000; }
  assert.equal(alerts.length, 1); assert.equal(alerts[0][0], 'warning'); assert.match(alerts[0][1], /6 hours in a row \(GET \/markets -> HTTP 502\)/);
  assert.equal(file.rules['market.price_tick_size'], '0.1');
  await run(() => Promise.resolve({ 'market.price_tick_size': '0.1' }));
  assert.equal(file.fails, 0, 'a good read resets the count');
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\nparadex-watch: all passed');
