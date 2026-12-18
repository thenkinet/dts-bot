// The cancel-on-disconnect test (src/cod-test.js) against a fake Paradex and fake connections: verdicts, safety
// (cannot fill, flat account only, order cap, clean-up), WebSocket framing, and that only the app (Face ID) starts it.
// Nothing here reaches Paradex.
import assert from 'node:assert/strict';
import { runCodTest, verdictOf, describeCodTest, frame, unframe, session, openAbrupt, COD_MAX_ORDERS } from '../src/cod-test.js';
const { Engine } = await import('../src/worker.js');
const { runCommand } = await import('../src/commands.js');

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };

// A fake venue. behaviour: what Paradex does to our orders when a connection drops, per mode.
// e.g. { abrupt: { quote: true, stop: false }, clean: { quote: false, stop: false } }; reduceOnlyOk: accepts a
// reduce-only stop with no position.
function venue({ behaviour = {}, reduceOnlyOk = true, position = null, closeStopAtOnce = false, answers = {} } = {}) {
  let n = 0;
  const orders = new Map(), log = [];
  let clock = 1_000_000;
  const px = {
    jwt: 'jwt-x',
    market: async () => ({ price_tick_size: '0.1', order_size_increment: '0.00001', min_notional: '10' }),
    bestPrices: async () => ({ bid: '90000', ask: '90001' }),
    ensureLogin: async () => {},
    positions: async () => ({ results: position ? [position] : [] }),
    placeOrder: async (o) => {
      log.push(['place', o]);
      if (o.flags?.includes('REDUCE_ONLY') && !reduceOnlyOk) throw new Error('REDUCE_ONLY_WOULD_INCREASE_POSITION');
      const id = `o${++n}`;
      orders.set(id, { id, status: 'OPEN', client_id: o.clientId, kind: o.type === 'LIMIT' ? 'quote' : 'stop', o });
      if (closeStopAtOnce && o.type === 'STOP_MARKET') Object.assign(orders.get(id), { status: 'CLOSED', reason: 'REJECTED' });
      return { id, status: 'NEW' };
    },
    getOrder: async (id) => { const x = orders.get(id); if (x.unreadable && x.status === 'CLOSED') throw new Error('500'); return { status: x.status, cancel_reason: x.reason || null }; },
    cancelOrder: async (id) => { log.push(['cancel', id]); const x = orders.get(id); if (x.status === 'OPEN') { x.status = 'CLOSED'; x.reason = 'USER_CANCELED'; } return {}; },
    openOrders: async () => ({ results: [...orders.values()].filter((x) => x.status === 'OPEN').map((x) => ({ id: x.id, client_id: x.client_id })) }),
  };
  // A fake connection: answers auth/cod/sub, "sees" every order placed while it is open; on drop, applies behaviour.
  const conn = (mode) => async ({ jwt }) => {
    assert.equal(jwt, 'jwt-x');
    const seen = new Set(), before = new Set(orders.keys());
    const answer = (k) => (k in answers ? answers[k] : { ok: true });
    return {
      status: new Map(),
      seen: { has: (id) => { for (const k of orders.keys()) if (!before.has(k)) seen.add(k); return seen.has(id); } },
      answer,
      drop: async () => {
        log.push(['drop', mode]);
        const b = behaviour[mode] || {};
        for (const id of seen) { const x = orders.get(id); if (x.status === 'OPEN' && b[x.kind]) { x.status = 'CLOSED'; x.reason = 'CANCEL_ON_DISCONNECT'; } }
      },
    };
  };
  return { px, orders, log, open: { clean: conn('clean'), abrupt: conn('abrupt') }, sleep: async () => {}, now: () => ++clock };
}
const run = (v, extra = {}) => runCodTest({ px: v.px, market: 'BTC-USD-PERP', maxSize: '0.002', open: v.open, sleep: v.sleep, now: v.now, ...extra });

await t('Paradex as hoped: abrupt cut cancels the quote, clean close does not, stops kept; everything cleaned up', async () => {
  const v = venue({ behaviour: { abrupt: { quote: true } } });
  const r = await run(v);
  assert.deepEqual(r.verdict, { abruptCancelsQuotes: 'yes', cleanCancelsQuotes: 'no', stopsKept: 'yes', stopKind: 'reduce-only' });
  assert.equal(r.sent, 4);
  assert.ok([...v.orders.values()].every((x) => x.status === 'CLOSED'), 'no test order left open');
  assert.deepEqual(r.errors, []);
  assert.equal(r.rounds.find((x) => x.mode === 'clean').quote.afterOurCancel, 'CLOSED');
  const txt = describeCodTest(r);
  assert.match(txt, /cut without a goodbye.*\? yes/);
  assert.match(txt, /closed politely.*\? no/);
  assert.match(txt, /Stops kept\? yes \(reduce-only stop\)/);
  assert.doesNotMatch(txt, /WARNING/);
});

await t('Safety: the quote cannot fill (post-only, 10% below the bid), the stop is reduce-only 20% below, size within MAX_POSITION', async () => {
  const v = venue();
  await run(v);
  const places = v.log.filter((x) => x[0] === 'place').map((x) => x[1]);
  for (const o of places.filter((o) => o.type === 'LIMIT')) { assert.equal(o.side, 'BUY'); assert.equal(o.instruction, 'POST_ONLY'); assert.equal(Number(o.price), 81000); }
  for (const o of places.filter((o) => o.type === 'STOP_MARKET')) { assert.equal(o.side, 'SELL'); assert.deepEqual(o.flags, ['REDUCE_ONLY']); assert.equal(Number(o.triggerPrice), 72000); }
  for (const o of places) { assert.ok(Number(o.size) <= 0.002); assert.match(o.clientId, /^dts-cod-/); }
});

await t('Stops cancelled too -> verdict NO and a WARNING line', async () => {
  const v = venue({ behaviour: { abrupt: { quote: true, stop: true } } });
  const r = await run(v);
  assert.equal(r.verdict.stopsKept, 'NO');
  assert.match(describeCodTest(r), /WARNING: cancel on disconnect would leave a position without its stop/);
});

await t('Reduce-only stop refused with no position -> a plain stop 50% below is tested instead, and the answer says so', async () => {
  const v = venue({ reduceOnlyOk: false, behaviour: { abrupt: { quote: true } } });
  const r = await run(v);
  assert.equal(r.verdict.stopKind, 'plain');
  assert.equal(r.verdict.stopsKept, 'yes');
  assert.ok(r.sent <= COD_MAX_ORDERS);
  const plain = v.log.filter((x) => x[0] === 'place' && x[1].type === 'STOP_MARKET' && !x[1].flags);
  assert.equal(plain.length, 2);
  assert.equal(Number(plain[0][1].triggerPrice), 45000);
  assert.match(describeCodTest(r), /Paradex refused a reduce-only stop with no position/);
  assert.ok([...v.orders.values()].every((x) => x.status === 'CLOSED'));
});

await t('Refuses when the account holds a position, or when MAX_POSITION is below the minimum size', async () => {
  const v = venue({ position: { market: 'BTC-USD-PERP', size: '0.001' } });
  const r = await run(v);
  assert.match(r.refused, /holds a BTC-USD-PERP position/);
  assert.equal(v.log.length, 0);
  const w = venue();
  const r2 = await run(w, { maxSize: '0.0001' });
  assert.match(r2.refused, /above MAX_POSITION/);
  assert.equal(w.log.length, 0);
  const x = venue(); x.px.positions = async () => { throw new Error('down'); };
  assert.match((await run(x)).refused, /could not read the account position/);
});

await t('/killall between rounds stops it; an unavailable abrupt mode is skipped, not failed', async () => {
  const v = venue();
  let calls = 0;
  const r = await run(v, { stop: async () => (++calls > 1 ? 'a halt (/killall) was sent' : null) });
  assert.equal(v.log.filter((x) => x[0] === 'drop').length, 1);
  assert.equal(r.rounds.length, 1);
  assert.match(r.errors.join(), /stopped before the abrupt round/);
  const w = venue();
  w.open.abrupt = async () => { throw new Error('sockets not allowed'); };
  const r2 = await run(w);
  assert.match(r2.rounds.find((x) => x.mode === 'abrupt').skipped, /could not open the connection: sockets not allowed/);
  assert.equal(r2.verdict.abruptCancelsQuotes, 'not tested');
});

await t('verdictOf: skipped rounds count as not tested; unreadable = unknown; stops only judged when the quote was cancelled', () => {
  assert.deepEqual(verdictOf([{ mode: 'clean', skipped: 'x' }]), { abruptCancelsQuotes: 'not tested', cleanCancelsQuotes: 'not tested', stopsKept: 'not tested', stopKind: null });
  const st = (s) => ({ id: 's', kind: 'reduce-only', status: s }), qu = (s) => ({ id: 'q', status: s });
  assert.equal(verdictOf([{ mode: 'abrupt', quote: qu('unreadable'), stop: st('OPEN') }]).abruptCancelsQuotes, 'unknown');
  assert.equal(verdictOf([{ mode: 'abrupt', quote: qu('CLOSED'), stop: st('unreadable') }]).stopsKept, 'unknown');
  assert.equal(verdictOf([{ mode: 'abrupt', quote: qu('OPEN'), stop: st('OPEN') }]).stopsKept, 'not tested (cancel on disconnect never fired)');
  assert.equal(verdictOf([{ mode: 'abrupt', quote: qu('OPEN'), stop: st('CLOSED') }]).stopsKept, 'NO', 'a cancelled stop is always a NO');
});

await t('An order Paradex closed BEFORE the cut is not blamed on cancel on disconnect', async () => {
  const v = venue({ closeStopAtOnce: true, behaviour: { abrupt: { quote: true } } });
  const r = await run(v);
  assert.equal(r.verdict.stopsKept, 'not tested');
  assert.match(r.rounds[0].stop.notOpenBeforeCut, /CLOSED \(REJECTED\)/);
  assert.match(describeCodTest(r), /already CLOSED \(REJECTED\) before the cut \(not counted\)/);
  assert.doesNotMatch(describeCodTest(r), /WARNING/);
});

await t('No order unless login, cancel-on-disconnect and the orders channel are all answered OK', async () => {
  const v = venue({ answers: { sub: { error: { code: 401 } } } });
  const r = await run(v);
  assert.equal(v.log.filter((x) => x[0] === 'place').length, 0);
  assert.match(r.rounds[0].skipped, /the orders channel was not accepted/);
  const w = venue({ answers: { cod: null } });
  const r2 = await run(w);
  assert.match(r2.rounds[0].skipped, /cancel on disconnect was not accepted: "no answer"/);
});

await t('An error in the middle still runs the clean-up; a leftover stop is flagged for the Paradex app, not /killall', async () => {
  const v = venue();
  const orig = v.px.getOrder;
  let n = 0;
  v.px.getOrder = async (id) => { if (++n === 3) throw Object.assign(new Error('boom'), {}); return orig(id); };
  const read0 = v.open.clean;
  v.open.clean = async (a) => { const c = await read0(a); const d = c.drop; c.drop = async () => { await d(); throw new Error('drop failed'); }; return c; };
  const r = await run(v);
  assert.match(r.errors.join(), /the test stopped on an error: drop failed/);
  assert.ok([...v.orders.values()].every((x) => x.status === 'CLOSED'), 'final sweep cancelled everything');
  const w = venue();
  w.px.cancelOrder = async () => ({});   // cancels silently fail
  const r2 = await run(w);
  assert.match(r2.errors.join(), /still open .*cancel them in the Paradex app; \/killall would keep a stop/);
});

await t('Session: cancel-on-disconnect and the subscription go out only after the login is answered OK', () => {
  const out = [];
  const s = session((t) => out.push(JSON.parse(t)), 'M', 'J');
  s.start();
  assert.deepEqual(out.map((m) => m.method), ['auth']);
  s.onText(JSON.stringify({ id: out[0].id, result: {} }));
  assert.deepEqual(out.map((m) => m.method), ['auth', 'order.cancel_on_disconnect', 'subscribe']);
  assert.deepEqual(out[1].params, { enabled: true }); assert.deepEqual(out[2].params, { channel: 'orders.M' });
  s.onText(JSON.stringify({ method: 'subscription', params: { data: { id: 'o1', status: 'NEW' } } }));
  assert.ok(s.seen.has('o1')); assert.equal(s.status.get('o1'), 'NEW');
  const bad = []; const s2 = session((t) => bad.push(JSON.parse(t)), 'M', 'J'); s2.start();
  s2.onText(JSON.stringify({ id: bad[0].id, error: { code: 40110 } }));
  assert.equal(bad.length, 1, 'nothing more after a refused login'); assert.ok(s2.answer('auth').error); assert.equal(s2.answer('cod'), null);
});

// A fake raw socket for the abrupt mode: answers the handshake, then lets the test push server frames.
function fakeSocket({ handshake = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n', silent = false } = {}) {
  const written = [], queue = [], waiting = [];
  let closed = 0, cancelled = 0, aborted = 0;
  const push = (b) => { const w = waiting.shift(); if (w) w({ value: b, done: false }); else queue.push(b); };
  const sock = {
    writable: { getWriter: () => ({ write: async (b) => { written.push(b); if (written.length === 1 && !silent) push(new TextEncoder().encode(handshake)); }, abort: async () => { aborted++; } }) },
    readable: { getReader: () => ({ read: () => (queue.length ? Promise.resolve({ value: queue.shift(), done: false }) : new Promise((r) => waiting.push(r))), cancel: async () => { cancelled++; } }) },
    close: async () => { closed++; },
  };
  return { sock, written, push, counts: () => ({ closed, cancelled, aborted }) };
}
const serverFrame = (text, { fin = true, op = 1 } = {}) => { const p = new TextEncoder().encode(text); return new Uint8Array([(fin ? 0x80 : 0) | op, p.length, ...p]); };

await t('Abrupt mode: handshake, login sent masked, fragmented answers joined, pings answered; the cut releases everything', async () => {
  const f = fakeSocket();
  const c = await openAbrupt({ env: 'prod', market: 'M', jwt: 'J', connectFn: (addr, opt) => { assert.equal(addr.hostname, 'ws.api.prod.paradex.trade'); assert.equal(opt.secureTransport, 'on'); return f.sock; } });
  assert.match(new TextDecoder().decode(f.written[0]), /^GET \/v1\?sbeSchemaId=1&sbeSchemaVersion=1 HTTP\/1\.1\r\nHost: ws\.api\.prod\.paradex\.trade/);
  assert.equal(f.written[1][0], 0x81); assert.ok(f.written[1][1] & 0x80, 'client frames are masked');
  const msg = JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} });
  f.push(new Uint8Array([...serverFrame(msg.slice(0, 10), { fin: false }), ...serverFrame(msg.slice(10), { op: 0 })]));
  f.push(serverFrame('hi', { op: 9 }));
  for (let i = 0; i < 20 && !c.answer('auth'); i++) await new Promise((r) => setTimeout(r, 1));
  assert.deepEqual(c.answer('auth'), { ok: {} });
  for (let i = 0; i < 20 && !f.written.some((b) => b[0] === 0x8a); i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(f.written.some((b) => b[0] === 0x8a), 'pong sent');
  await c.drop();
  assert.deepEqual(f.counts(), { closed: 1, cancelled: 1, aborted: 1 });
});

await t('Abrupt mode: a refused handshake closes the socket and is reported', async () => {
  const f = fakeSocket({ handshake: 'HTTP/1.1 403 Forbidden\r\n\r\n' });
  await assert.rejects(openAbrupt({ market: 'M', jwt: 'J', connectFn: () => f.sock }), /handshake refused: HTTP\/1\.1 403 Forbidden/);
  assert.equal(f.counts().closed, 1);
});

await t('WebSocket framing: our frames are masked and decode back; server frames are read across partial buffers', () => {
  const f = frame('{"a":1}', new Uint8Array([1, 2, 3, 4]));
  assert.equal(f[0], 0x81); assert.equal(f[1], 0x80 | 7);
  const unmasked = f.slice(6).map((b, i) => b ^ [1, 2, 3, 4][i & 3]);
  assert.equal(new TextDecoder().decode(unmasked), '{"a":1}');
  const big = 'x'.repeat(300), enc = new TextEncoder().encode(big);
  const server = new Uint8Array([0x81, 126, 1, 44, ...enc, 0x89, 2, 7, 8]);
  const part = unframe(server.slice(0, 100));
  assert.equal(part.frames.length, 0); assert.equal(part.rest.length, 100);
  const all = unframe(server);
  assert.equal(all.frames.length, 2);
  assert.equal(new TextDecoder().decode(all.frames[0].payload), big);
  assert.deepEqual([all.frames[1].op, ...all.frames[1].payload], [9, 7, 8]);
});

// ---------- who can start it ----------
const sent = [], engineCalls = [];
globalThis.fetch = async (url, init = {}) => { sent.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true, result: true }); };
const env = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on', TELEGRAM_CHAT_ID: '1',
  ENGINE: { idFromName: () => 'e', get: () => ({ fetch: async (u, init) => { engineCalls.push({ url: String(u), body: init?.body ? JSON.parse(init.body) : null }); return Response.json({ started: true, cod: true }); } }) } };
const capture = (to) => { const outs = []; return { outs, out: { to, text: async (x) => { outs.push(x); }, pre: async (x) => { outs.push(x); } } }; };

await t('Only the app starts it: "/latencytest cod go" from Telegram is refused; "cod" alone only explains', async () => {
  const tg = capture('telegram');
  await runCommand(env, '/latencytest cod go', tg.out);
  assert.equal(engineCalls.length, 0);
  assert.match(tg.outs.join(), /starts only from the DTS app, with Face ID/);
  const ex = capture('app');
  await runCommand(env, '/latencytest cod', ex.out);
  assert.equal(engineCalls.length, 0);
  assert.match(ex.outs.join(), /CANCEL-ON-DISCONNECT TEST.*At most 6 orders/s);
  const app = capture('app');
  await runCommand(env, '/latencytest cod go', app.out);
  assert.deepEqual(engineCalls.map((c) => c.body), [{ cod: true }]);
  assert.match(app.outs.join(), /Cancel-on-disconnect test started/);
});

function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, m };
}
await t('Engine: LATENCY_TEST must be on; the test runs on the bot\'s own client and saves its answer to R2 lookups/codtest/', async () => {
  const r2 = new Map();
  const eenv = { PARADEX_ENV: 'prod', MARKET: 'BTC-USD-PERP', MAX_POSITION: '0.002', PARADEX_ACCOUNT: '0xabc', PARADEX_PRIVATE_KEY: '0xdef', TELEGRAM_CHAT_ID: '1', TELEGRAM_BOT_TOKEN: 'b', TELEGRAM_ON: 'on',
    CONTROL: { idFromName: () => 'a', get: () => ({ fetch: async () => Response.json({ halted: { at: 1 }, lastHaltAt: 0 }) }) },
    ARCHIVE: { put: async (k, v) => { r2.set(k, v); } } };
  const post = (e) => e.fetch(new Request('https://engine/latencytest', { method: 'POST', body: JSON.stringify({ cod: true }) })).then((x) => x.json());
  const mk = (extra) => new Engine({ storage: fakeStorage(), id: { toString: () => 'x' }, waitUntil: () => {} }, { ...eenv, ...extra });
  assert.match((await post(mk({}))).refused, /LATENCY_TEST is not "on"/);
  const e = mk({ LATENCY_TEST: 'on' });
  const v = venue({ behaviour: { abrupt: { quote: true } } });
  e.px = () => v.px;
  e.paradexBlocking = () => null;
  // The route uses the real connections: here fetch gives no WebSocket and cloudflare:sockets is missing, so both
  // rounds are skipped cleanly and no order is sent.
  const r = await post(e);
  await e._latencyTest;
  assert.equal(r.started, true); assert.equal(r.cod, true);
  assert.ok(r2.has('lookups/codtest/latest.txt') && r2.has('lookups/codtest/latest.json'));
  assert.match(r2.get('lookups/codtest/latest.txt'), /PARADEX CANCEL ON DISCONNECT/);
  assert.equal(v.log.filter((x) => x[0] === 'place').length, 0, 'no order without a connection');
  assert.match(sent.map((c) => c.body?.text || '').join('\n'), /CANCEL ON DISCONNECT/);
});

console.log(fails ? `\n${fails} FAILED` : '\nall cod-test tests passed');
process.exit(fails ? 1 : 0);
