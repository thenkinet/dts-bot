// propr.test.mjs: PR #166, the Propr challenge on paper: the 'propr' profile (fees, request limit, guessed delays) and
// slot "ptf", the trend follower sized as a $5k Propr Classic 1-Step account. Paper only: nothing talks to Propr.
import assert from 'node:assert/strict';
import { StrategyRunner } from '../src/runner.js';
import { trendEma } from '../src/strategies/trend-ema.js';
import { STRATEGY_SLOTS, runningSlots, SLOT_IDS } from '../src/slots.js';
import { PaperOms } from '../src/paper-oms.js';
import { PaperExchange } from '../src/paper-exchange.js';
import { OrderBudget, applyProfile, PROPR_FEES, PROFILE_DELAYS, PRO_FEES } from '../src/order-budget.js';
import { LEDGER_NAMES } from '../src/ledger.js';
import { SLOT_VIEWS } from '../src/dashboard.js';
import { paperBalance, planOf } from '../src/cro.js';
import { Indicators } from '../src/indicators.js';
import { hyperliquidView, viewFor, HL_FRESH_MS } from '../src/venue-view.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const MIN = 60_000;
const ptf = STRATEGY_SLOTS.find((s) => s.id === 'ptf');

t('slot ptf: trend-ema, solo, Propr profile, on by its flag, recorded and on the dashboard', () => {
  assert.equal(ptf.strategy, 'trend-ema');
  assert.equal(ptf.account, 'solo');
  assert.equal(ptf.profile, 'propr');
  assert.deepEqual(runningSlots({ SLOT_PTF: 'on' }).map((s) => s.id), ['ptf']);
  assert.ok(SLOT_IDS.includes('ptf') && LEDGER_NAMES.includes('ptf') && SLOT_VIEWS.includes('ptf'));
});

t('sized as a $5k Propr 1-Step: CRO paper balance $5,000, 6% drawdown $300, at most 0.05 BTC', () => {
  const plan = planOf('propr-1step');
  assert.equal(paperBalance(ptf.budget.dailyLossUsd, plan), 5_000);
  assert.equal(Math.round(plan.ddPct / 100 * paperBalance(ptf.budget.dailyLossUsd, plan)), 300);
  assert.equal(Math.round(ptf.budget.maxLots * ptf.budget.lot * 1e8) / 1e8, 0.05);
  assert.ok(ptf.settings.enterBps >= 15, 'enters only past a round trip of Propr fees');
});

t('propr profile: taker 4.5 bp, maker 1.5 bp (Propr support, 7 Dec), guessed 150 ms delays, own new-order cap under Propr 1,200 a minute', () => {
  const oms = applyProfile(new PaperOms({ exchange: new PaperExchange() }), 'propr');
  assert.equal(oms.makerFeeBps, 1.5); assert.equal(oms.takerFeeBps, 4.5); assert.equal(PROPR_FEES.takerFeeBps, 4.5);
  assert.equal(oms.exchange.ackMs, PROFILE_DELAYS.propr.ackMs);
  const b = new OrderBudget('propr');
  assert.equal(b.profile, 'propr');
  for (let i = 0; i < 5; i++) assert.equal(b.full(1000 + i, 1), null), b.add(1000 + i);
  assert.equal(b.full(1006, 1), 'a second');
  assert.ok(Math.max(...b.windows.filter((w) => w.ms === 60_000).map((w) => w.max)) < 1200);
  // Pro and Retail unchanged
  const pro = applyProfile(new PaperOms(), 'pro');
  assert.equal(pro.takerFeeBps, PRO_FEES.takerFeeBps);
});

t('runner gives a solo ptf slot the Propr fees; warms up 60 min, then a steady up-trend -> long 0.025 BTC, never more', () => {
  const mk = { ref: 60_000 };
  const market = { gate: () => ({ ok: true, reasons: [] }),
    snapshot: () => ({ apiVamp: mk.ref, apiBid: mk.ref - 3, apiAsk: mk.ref + 3, reference: { price: mk.ref, src: 'perp' } }) };
  const oms = new PaperOms({ idPrefix: 'ptf' }), ind = new Indicators();
  const r = new StrategyRunner(ptf, { strategy: trendEma, market, oms, ind });
  assert.equal(oms.takerFeeBps, 4.5, 'Propr fee on the solo slot');
  let tt = 0;
  const run = (minutes, slope) => { for (let i = 0; i < minutes * 60; i++, tt += 1000) { mk.ref += slope / 60; ind.onRef(tt, mk.ref); r.tick(tt); } };
  run(30, 0);
  assert.match(r.status(tt).last.note, /warming up/);
  run(31, 0);
  assert.equal(oms.position, 0, 'flat market: no trade');
  run(40, 12);                      // +12 USD a minute (~2 bp/min): the 15-min average pulls 20 bp above the 60-min one
  assert.equal(r.state.side, 1);
  assert.ok(Math.abs(oms.position - 0.025) < 1e-9, `long 0.025 BTC (got ${oms.position})`);
  assert.equal(oms.counts.placed, 0, 'never rests an order');
  assert.ok(oms.fees > 0);
});

t('PR #169: ptf trades on Hyperliquid prices: HL best bid/ask and mid, Binance reference kept; gate closes when HL is stale', () => {
  assert.equal(ptf.venue, 'hyperliquid');
  const base = { gate: () => ({ ok: false, reasons: ['Paradex down'] }),
    snapshot: () => ({ apiVamp: 60_100, apiBid: 60_050, apiAsk: 60_150, apiBidSz: 1, apiAskSz: 1, reference: { price: 60_000, src: 'perp' } }) };
  const feed = { hl: { bid: 59_999, ask: 60_001, bidSize: 3, askSize: 4, at: 1_000 } };
  const v = viewFor(ptf, base, feed);
  const s = v.snapshot(2_000);
  assert.deepEqual([s.apiBid, s.apiAsk, s.apiBidSz, s.apiAskSz, s.apiVamp, s.venue], [59_999, 60_001, 3, 4, 60_000, 'hyperliquid']);
  assert.equal(s.reference.price, 60_000, 'Binance reference unchanged');
  assert.deepEqual(v.gate(2_000), { ok: true, reasons: [] }, 'a Paradex outage does not stop it');
  assert.equal(v.gate(1_000 + HL_FRESH_MS + 1).ok, false);
  assert.equal(v.snapshot(1_000 + HL_FRESH_MS + 1).apiBid, null);
  assert.deepEqual(hyperliquidView(base, { hl: null }).gate(0).reasons, ['no Hyperliquid prices yet']);
  assert.equal(viewFor({ id: 'trd' }, base, feed), base, 'Paradex slots unchanged');
});

t('PR #169: a ptf taker order fills at Hyperliquid best ask (not Paradex), with the Propr taker fee (4.5 bp)', () => {
  const mk = { ref: 60_000 }, feed = { hl: null };
  const base = { gate: () => ({ ok: true, reasons: [] }),
    snapshot: () => ({ apiVamp: mk.ref + 50, apiBid: mk.ref + 40, apiAsk: mk.ref + 60, reference: { price: mk.ref, src: 'perp' } }) };
  const oms = new PaperOms({ idPrefix: 'ptf' }), ind = new Indicators();
  const r = new StrategyRunner(ptf, { strategy: trendEma, market: viewFor(ptf, base, feed), oms, ind });
  let tt = 0;
  const hlAsk = new Map();
  const run = (minutes, slope) => { for (let i = 0; i < minutes * 60; i++, tt += 1000) { mk.ref += slope / 60; feed.hl = { bid: mk.ref - 1, ask: mk.ref + 1, bidSize: 5, askSize: 5, at: tt }; hlAsk.set(tt, mk.ref + 1); ind.onRef(tt, mk.ref); r.tick(tt); } };
  run(61, 0); run(40, 12);
  assert.ok(Math.abs(oms.position - 0.025) < 1e-9, `long 0.025 BTC (got ${oms.position})`);
  assert.ok(oms.fills.length >= 1 && oms.fills.every((f) => f.side === 'BUY'));
  // Each fill at Hyperliquid's best ask at that moment (ref + 1), never Paradex's (ref + 60).
  for (const f of oms.fills) assert.equal(f.price, hlAsk.get(f.at), `fill at ${f.at}: ${f.price} vs HL ask ${hlAsk.get(f.at)}`);
  const feeRate = oms.fees / (0.025 * mk.ref) * 10_000;
  assert.ok(feeRate > 4.3 && feeRate < 4.7, `~4.5 bp taker fees (${feeRate.toFixed(2)})`);
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\npropr: all passed');
