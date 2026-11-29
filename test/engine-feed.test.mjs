// The Engine's /feed route and the Worker's /feed and Telegram /feed. Network is mocked.
import assert from 'node:assert/strict';
const { default: worker, Engine } = await import('../src/worker.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// Every outbound fetch answers 503 (no WebSocket), so the sockets just wait to retry.
// Like Cloudflare, fetch and the timers refuse to run as a method of another object
// ("Illegal invocation"): the bug PR #24 shipped, which Node alone does not catch.
const strict = (name, fn) => function (...a) {
  if (this !== undefined && this !== globalThis) throw new TypeError(`Illegal invocation: ${name} called with incorrect \`this\` reference`);
  return fn(...a);
};
const calls = [];
const illegal = [];
globalThis.fetch = strict('fetch', async (url, init = {}) => { calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return new Response('{}', { status: 503 }); });
for (const k of ['setTimeout', 'setInterval', 'clearInterval']) {
  const real = globalThis[k];
  globalThis[k] = function (...a) { try { return strict(k, real).apply(this, a); } catch (e) { illegal.push(e.message); throw e; } };
}

function fakeStorage() {
  const m = new Map(); let alarm = null;
  return {
    m,
    get: async (k) => m.get(k), put: async (k, v) => { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) m.set(a, b); else m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async () => new Map(), getAlarm: async () => alarm, setAlarm: async (x) => { alarm = x; }, deleteAlarm: async () => { alarm = null; },
  };
}
const env = (extra = {}) => ({ PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', PARADEX_ACCOUNT: 'later', PARADEX_PRIVATE_KEY: 'later', ...extra });

await t('Engine /feed: off unless H1_FEED = "on"', async () => {
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env());
  const r = await e.fetch(new Request('https://engine/feed'));
  assert.match(await r.text(), /H1 feed is off/);
  assert.equal(e._h1, null);
});

await t('Engine /feed with H1 on: starts the feed (public data only without keys) and reports it', async () => {
  calls.length = 0;
  const e = new Engine({ storage: fakeStorage(), id: { toString: () => 'x' } }, env({ H1_FEED: 'on' }));
  const text = await (await e.fetch(new Request('https://engine/feed'))).text();
  assert.match(text, /H1 live feed \(read-only\)/);
  assert.match(text, /Own orders\/fills: off \(no login\)/);
  const j = await (await e.fetch(new Request('https://engine/feed?json=1'))).json();
  assert.equal(j.snapshotMs, 100);
  assert.equal(j.sockets.length, 4);
  // Only WebSocket upgrades to Paradex's and Binance's public hosts: no order route was called.
  const urls = calls.map((c) => c.url);
  assert.ok(urls.includes('https://ws.api.prod.paradex.trade/v1'));
  assert.ok(urls.every((u) => /ws\.api\.prod\.paradex\.trade\/v1$|data-stream\.binance\.vision\/ws\//.test(u)), urls.join(' '));
  // Every socket really reached fetch, then was refused (503) and is waiting to retry: no Illegal invocation.
  await new Promise((r) => setImmediate(r));
  for (const s of j.sockets) assert.ok(!/Illegal invocation/.test(s.lastError || ''), `${s.name}: ${s.lastError}`);
  const now = (await (await e.fetch(new Request('https://engine/feed?json=1'))).json()).sockets;
  for (const s of now) assert.match(s.lastError, /^HTTP 503/, `${s.name}: ${s.lastError}`);
  assert.match(text, /Fair \(VAMP, \$25k a side\)/, 'the depth is shown even before any data');
  e._h1.stop();
  assert.deepEqual(illegal, []);
});

await t('Worker /feed needs the admin token', async () => {
  const r = await worker.fetch(new Request('https://x.workers.dev/feed'), { ...env(), ADMIN_TOKEN: 'a'.repeat(20) });
  assert.equal(r.status, 403);
});

console.log(fails ? `\n${fails} engine feed check(s) FAILED` : '\nAll engine feed checks passed');
process.exit(fails ? 1 : 0);
