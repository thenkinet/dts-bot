// lookups.test.mjs (PR #179): read-only look-ups saved to the archive; risk actions never.
import assert from 'node:assert/strict';
import { lookupName, saveLookup, cronLookups, lookupFile, CRON_EVERY, CRON_HOURLY, CRON_DAILY } from '../src/lookups.js';
import { runCommand } from '../src/commands.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
const bucket = () => { const m = new Map(); return { m, put: async (k, v) => { m.set(k, v); } }; };

await t('only read-only look-ups are saved: risk actions, jobs and /leader with a slot never', () => {
  for (const l of ['/feed', '/status', '/incidents 7d', '/cro', '/leader', '/placeprobe', '/archive@dtsbot']) assert.ok(lookupName(l), l);
  for (const l of ['/killall', '/flatten', '/resume', '/leader 5', '/leader home', '/replay 12h', '/flow', '/export', '/latencytest go', '/check', 'hello']) assert.equal(lookupName(l), null, l);
});

await t('a saved answer: latest + a dated copy, with the time in UTC and UTC+1 and where it came from', async () => {
  const b = bucket(), at = Date.parse('2026-12-07T17:04:05Z');
  const day = await saveLookup(b, '/placeprobe', [{ kind: 'pre', text: 'engine apac-ne ~5 NRT' }], { at, via: 'app' });
  assert.equal(day, 'lookups/placeprobe/2026-12-07/170405.txt');
  const body = b.m.get('lookups/placeprobe/latest.txt');
  assert.equal(body, b.m.get(day));
  assert.match(body, /^\/placeprobe · 2026-12-07 17:04:05 UTC \(18:04 UTC\+1\) · via app\n-+\nengine apac-ne ~5 NRT\n$/);
  assert.equal(await saveLookup(b, '/killall', [{ text: 'x' }]), null);
  assert.equal(lookupFile('/x', [{ text: 'a' }, { text: 'b' }], { at }).split('\n').slice(2).join('\n'), 'a\n\nb\n');
});

await t('runCommand: the answer goes to the person AND the archive; without a bucket nothing changes', async () => {
  const b = bucket(), seen = [];
  await runCommand({ ARCHIVE: b, ENGINE_SLOT: '3', ENGINE_STANDBY_SLOT: '5', CONTROL: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json({ leader: null }) }) } }, '/leader', { text: async (x) => seen.push(x), pre: async (x) => seen.push(x) });
  assert.equal(seen.length, 1); assert.match(seen[0], /Leading engine: slot 3 \(home\)/);
  assert.match(b.m.get('lookups/leader/latest.txt'), /via telegram[\s\S]*Leading engine: slot 3/);
});

await t('cron: every run the core set, hourly and daily extras; a hung look-up is cut and listed', async () => {
  const ran = [];
  const r = await cronLookups({ at: Date.parse('2026-12-07T00:02:00Z'), run: async (l) => { ran.push(l); return [{ text: 'ok' }]; }, save: async () => {} });
  assert.deepEqual(ran, [...CRON_EVERY, ...CRON_HOURLY, ...CRON_DAILY]); assert.equal(r.failed.length, 0);
  ran.length = 0;
  await cronLookups({ at: Date.parse('2026-12-07T14:32:00Z'), run: async (l) => { ran.push(l); return []; }, save: async () => {} });
  assert.deepEqual(ran, CRON_EVERY);
  assert.ok(!ran.includes('/binance') && !ran.includes('/egress'), 'the slow listening checks only on demand');
  const bad = await cronLookups({ at: Date.parse('2026-12-07T14:32:00Z'), run: async (l) => { if (l === '/feed') throw new Error('engine: no answer in 15 s'); return []; }, save: async () => {} });
  assert.deepEqual(bad.failed, ['/feed: engine: no answer in 15 s']);
});

if (fails) { console.log(`lookups: ${fails} failed`); process.exit(1); }
console.log('lookups: all passed');
