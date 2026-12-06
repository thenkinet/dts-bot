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

t('propr profile: 7.5 bp maker and taker, guessed 150 ms delays, own new-order cap under Propr 1,200 a minute', () => {
  const oms = applyProfile(new PaperOms({ exchange: new PaperExchange() }), 'propr');
  assert.equal(oms.makerFeeBps, PROPR_FEES.makerFeeBps); assert.equal(oms.takerFeeBps, 7.5);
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
  assert.equal(oms.takerFeeBps, 7.5, 'Propr fee on the solo slot');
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

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\npropr: all passed');
