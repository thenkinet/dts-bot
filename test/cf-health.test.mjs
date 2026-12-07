// cf-health.test.mjs (PR #174): Cloudflare status line, black box copy to R2, optional analytics.
import assert from 'node:assert/strict';
import { cfStatus, summariseStatus, copyBlackBox, cfAnalytics, analyticsQuery, BB_COPY_KEY, BB_DAY_PREFIX } from '../src/cf-health.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };

await t('status: a Durable Objects or Tokyo problem is named; others are only counted', () => {
  const s = summariseStatus({ incidents: [{ name: 'Durable Objects errors', status: 'investigating', components: [] }, { name: 'R2 in Dar es Salaam', status: 'identified' }],
    components: [{ name: 'Tokyo, Japan - (NRT)', status: 'partial_outage' }, { name: 'Workers Builds', status: 'degraded_performance' }, { name: 'Paris', status: 'operational' }] });
  assert.equal(s.ok, false);
  assert.match(s.line, /REPORTS a problem/); assert.match(s.line, /Durable Objects errors/); assert.match(s.line, /NRT\): partial outage/);
  assert.doesNotMatch(s.line, /Dar es Salaam|Workers Builds/);
  const q = summariseStatus({ incidents: [{ name: 'R2 in Dar es Salaam', status: 'identified' }], components: [] });
  assert.equal(q.ok, true); assert.match(q.line, /nothing reported for Workers, Durable Objects or Tokyo \(1 other item elsewhere\)/);
  assert.equal(summariseStatus({ incidents: [{ name: 'Durable Objects', status: 'resolved' }] }).ok, true, 'resolved incidents are ignored');
});

await t('status: a page that fails or hangs gives a plain line, never an error', async () => {
  assert.match((await cfStatus(async () => ({ ok: false, status: 503 }))).line, /could not read it \(HTTP 503\)/);
  assert.match((await cfStatus(() => new Promise(() => {}), 20)).line, /could not read it \(no answer/);
  assert.equal((await cfStatus(async () => ({ ok: true, json: async () => ({ incidents: [], components: [] }) }))).ok, true);
});

await t('black box copy: last 24 h file + one file per covered day; an older partial day is not overwritten', async () => {
  const now = Date.parse('2026-12-07T15:00:00Z');
  const rows = [[Date.parse('2026-12-06T10:00:00Z'), 'info', 'x', 'engine', {}], [Date.parse('2026-12-07T14:03:08Z'), 'critical', 'silent', 'desk', {}]];
  const put = new Map(); let asked = null;
  const r = await copyBlackBox({ read: async (q) => { asked = q; return { rows, last: { beatAt: 1 } }; }, put: async (k, v) => put.set(k, JSON.parse(v)), now });
  assert.equal(asked.since, now - 86_400_000);
  assert.equal(put.get(BB_COPY_KEY).rows.length, 2); assert.deepEqual(put.get(BB_COPY_KEY).last, { beatAt: 1 });
  assert.ok(put.has(`${BB_DAY_PREFIX}2026-12-07.json`));
  assert.ok(!put.has(`${BB_DAY_PREFIX}2026-12-06.json`), '6 Dec is only partly inside the 24 h: its day file stays as it was');
  assert.deepEqual(r, { rows: 2, files: 2 });
});

await t('analytics: skipped without the optional token; reads outcomes per script; errors come back as text', async () => {
  assert.match((await cfAnalytics({})).skipped, /optional/);
  let sent = null;
  const ok = await cfAnalytics({ token: 'tok', account: 'acc', from: 0, to: 3_600_000, fetchFn: async (u, o) => { sent = o; return { ok: true, json: async () => ({ data: { viewer: { accounts: [{ durableObjectsInvocationsAdaptiveGroups: [
    { dimensions: { scriptName: 'dts-bot', status: 'success' }, sum: { requests: 900 } }, { dimensions: { scriptName: 'dts-bot', status: 'exceededResources' }, sum: { requests: 2 } }] }] } } }) }; } });
  assert.deepEqual(ok.byOutcome, { 'dts-bot:success': 900, 'dts-bot:exceededResources': 2 });
  assert.equal(sent.headers.authorization, 'Bearer tok');
  assert.match(JSON.parse(sent.body).query, /durableObjectsInvocationsAdaptiveGroups/);
  assert.match((await cfAnalytics({ token: 't', account: 'a', from: 0, to: 1, fetchFn: async () => ({ ok: true, json: async () => ({ errors: [{ message: 'unknown field status' }] }) }) })).error, /unknown field/);
  assert.equal(analyticsQuery('a', 0, 1).variables.from, '1970-01-01T00:00:00.000Z');
});

if (fails) { console.log(`cf-health: ${fails} failed`); process.exit(1); }
console.log('cf-health: all passed');
