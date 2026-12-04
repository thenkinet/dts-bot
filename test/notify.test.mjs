// notify.test.mjs: PR #108, one door for alerts with a level (● CRITICAL, ▲ WARNING, ■ INFO).
import assert from 'node:assert/strict';
import { LEVELS, levelOf, alertText, notify } from '../src/notify.js';
import { FeedHealth, START_GRACE_MS, ALERT_AFTER_MS, RECOVER_AFTER_MS } from '../src/health.js';
import { ParadexState } from '../src/paradex-state.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

await t('Levels: shape + word, no colour needed', () => {
  assert.equal(alertText('critical', 'MAX_DAILY_LOSS: halted'), '● CRITICAL · MAX_DAILY_LOSS: halted');
  assert.equal(alertText('warning', 'x'), '▲ WARNING · x');
  assert.equal(alertText('info', 'x'), '■ INFO · x');
  assert.deepEqual(Object.keys(LEVELS), ['critical', 'warning', 'info']);
  const marks = Object.values(LEVELS).map((l) => l.mark);
  assert.equal(new Set(marks).size, 3, 'three different shapes');
});

await t('Unknown or missing level counts as a warning, never dropped', () => {
  assert.equal(levelOf(undefined), 'warning');
  assert.equal(levelOf('loud'), 'warning');
  assert.equal(levelOf('toString'), 'warning');
  assert.equal(alertText(undefined, 'x'), '▲ WARNING · x');
});

await t('HTML text passes through unchanged after the prefix', () => {
  assert.equal(alertText('info', '<pre>a &lt; b</pre>'), '■ INFO · <pre>a &lt; b</pre>');
});

await t('notify sends once with the level; a failing send is logged, not thrown', async () => {
  const sent = [];
  assert.equal(await notify(async (txt, lvl) => { sent.push([txt, lvl]); return true; }, 'critical', 'RECONCILE: gap'), true);
  assert.deepEqual(sent, [['● CRITICAL · RECONCILE: gap', 'critical']]);
  const logs = [];
  assert.equal(await notify(async () => { throw new Error('telegram down'); }, 'info', 'x', (l) => logs.push(l)), false);
  assert.match(logs[0], /"event":"notify.failed","level":"info","error":"telegram down"/);
});

// Feed health: Paradex (needed to quote) stale = critical; a Binance feed stale = warning; back only = info.
const healthRig = (keys) => {
  const alerts = [], last = Object.fromEntries(keys.map((k) => [k, 0])), now = { t: START_GRACE_MS };
  const h = new FeedHealth({ keys, lastAt: (k) => last[k], reference: () => ({ src: 'spot', price: 1, basisBps: 0 }), onAlert: (x, l) => alerts.push([x, l]), startedAt: 0 });
  const run = (ms, stale = []) => { const end = now.t + ms; for (; now.t <= end; now.t += 100) { for (const k of keys) if (!stale.includes(k)) last[k] = now.t; h.evaluate(now.t); } };
  return { alerts, run };
};

await t('Feed alerts carry a level: Paradex stale = critical, back = info', async () => {
  const r = healthRig(['paradex', 'spot']);
  r.run(1_000); r.run(ALERT_AFTER_MS + 4_000, ['paradex']); await flush();
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0][1], 'critical');
  assert.match(r.alerts[0][0], /^FEED STALE: Paradex connection/);
  r.run(RECOVER_AFTER_MS + 1_000); await flush();
  assert.equal(r.alerts.length, 2);
  assert.equal(r.alerts[1][1], 'info');
  assert.match(r.alerts[1][0], /^FEED BACK: Paradex connection/);
});

await t('Feed alerts carry a level: a Binance feed stale = warning', async () => {
  const r = healthRig(['paradex', 'spot']);
  r.run(1_000); r.run(ALERT_AFTER_MS + 3_000, ['spot']); await flush();
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0][1], 'warning');
  assert.match(r.alerts[0][0], /^FEED STALE: Binance spot/);
});

await t('Paradex release: start = warning, settled = info', async () => {
  const alerts = [];
  const p = new ParadexState({ read: async () => 'ok', onAlert: (x, l) => alerts.push([x, l]), settleMs: 1_000 });
  p.onStatus('cancel_only', 0); p.onStatus('ok', 60_000); p.onStatus('ok', 61_500);
  await flush();
  assert.equal(alerts.length, 2);
  assert.deepEqual(alerts.map((a) => a[1]), ['warning', 'info']);
  assert.match(alerts[0][0], /^PARADEX CANCEL_ONLY/);
  assert.match(alerts[1][0], /^PARADEX OK again/);
});

if (fails) { console.log(`${fails} notify test(s) failed`); process.exit(1); }
console.log('notify tests passed');
