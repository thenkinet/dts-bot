// guard.test.mjs: the guard with a pretend engine, the real brake and a pretend Paradex. No key, no network, no real order.
import assert from 'node:assert/strict';
import { world, START, PretendEngine } from './world.mjs';
import { Door } from '../src/index.js';
import worker from '../src/index.js';
import { PLAN, DAY_CAP_USD } from '../src/limits.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
console.log = ((log) => (...a) => { if (!/^(guard|brake):/.test(String(a[0]))) log(...a); })(console.log);
console.error = () => {};
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms < 5_000 ? Math.min(ms, 5) : ms, ...a);
const S = 1_000, MIN = 60_000, HOUR = 3_600_000;
const clean = (w) => assert.deepEqual(w.px.broken, []);

await t('a new engine waits for Resume, then trades', async () => {
  const w = world(); w.engine();
  await w.pass(5 * S);
  assert.deepEqual(await w.reasons(), ['restart']); assert.equal(w.px.quotes().length, 0);
  const r = await w.call(w.guard.resume('Thierry'));
  assert.equal(r.ok, true); await w.pass(2 * S);
  assert.equal(w.px.quotes().length, 2); assert.equal(w.eng.answer.forMs, 15_000); assert.equal(w.eng.answer.level, 'normal');
  await w.pass(10 * MIN);
  assert.equal(w.px.quotes().length, 2); assert.deepEqual(await w.reasons(), []); assert.equal(w.asked('cancel').length, 0);
  const looks = w.asked('look').length; assert.ok(looks >= 10 && looks <= 13, `${looks} looks`);
});

await t('Pause: the engine takes its quotes back within a second or two, the brake is not needed', async () => {
  const w = world(); w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  await w.guard.pause('Thierry'); await w.pass(1_100);
  assert.equal(w.px.quotes().length, 0); assert.equal(w.px.stops().length, 1);
  await w.pass(MIN); assert.equal(w.asked('cancel').length, 0); assert.deepEqual(await w.reasons(), ['you']);
});

await t('Pause, and the engine keeps its quotes: the brake cancels them after 5 s', async () => {
  const w = world(); w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.eng.stubborn = true; const from = w.clock.t;
  await w.guard.pause('Thierry'); await w.pass(4_900); assert.equal(w.asked('cancel').length, 0);
  await w.pass(5 * S);
  assert.equal(w.asked('cancel').length, 1); assert.equal(w.asked('cancel')[0].at - from, 5_000);
  assert.equal(w.px.quotes().length, 0); assert.equal(w.px.stops().length, 1); assert.equal(w.px.size(), '0.001'); clean(w);
});

await t('the engine freezes with quotes open: cancelled after 20 s, the stop stays, and it waits for Resume', async () => {
  const w = world(); w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.eng.frozen = true; const from = w.eng.heard;
  await w.pass(18 * S); assert.equal(w.px.quotes().length, 2);
  await w.pass(5 * S);
  assert.equal(w.asked('cancel')[0].at - from, 20_000); assert.equal(w.px.quotes().length, 0); assert.equal(w.px.stops().length, 1);
  assert.ok((await w.guard.status()).events.some((e) => e.level === 'critical' && /silent/.test(e.text)));
  w.eng.frozen = false; await w.pass(5 * S);
  assert.deepEqual(await w.reasons(), ['silence']); assert.equal(w.px.quotes().length, 0);
  assert.equal((await w.call(w.guard.resume('Thierry'))).ok, true); await w.pass(2 * S); assert.equal(w.px.quotes().length, 2); clean(w);
});

await t('the line to the guard is cut: the engine pulls its quotes after 10 s; a cut of 8 s changes nothing', async () => {
  const w = world(); await w.trading();
  w.eng.deaf = true; await w.pass(8 * S); w.eng.deaf = false; await w.pass(3 * S);
  assert.equal(w.px.quotes().length, 2); assert.deepEqual(await w.reasons(), []);
  w.eng.deaf = true; await w.pass(12 * S); assert.equal(w.px.quotes().length, 0); assert.equal(w.asked('cancel').length, 0);
  w.eng.deaf = false; await w.pass(2 * S); assert.deepEqual(await w.reasons(), ['silence']);
});

await t('the engine crashes and a new one starts: no permission before the old one has ended, then Resume', async () => {
  const w = world(); await w.trading();
  const old = w.eng, last = old.heard; old.stop(); await w.pass(2 * S);
  const next = w.engine('run-2'); await w.pass(15 * S);
  assert.match(next.answer.why[0], /earlier start/); assert.equal((await w.guard.status()).engine.run, 'run-1');
  await w.pass(6 * S); const st = await w.guard.status();
  assert.equal(st.engine.run, 'run-2'); assert.ok(w.clock.t - last >= 20_000); assert.equal(w.px.quotes().length, 0); assert.equal(next.answer.ok, false);
  assert.ok(await w.said('restarted without leaving'));
  await w.pass(5 * S);
  assert.equal((await w.call(w.guard.resume('Thierry'))).ok, true); await w.pass(2 * S); assert.equal(next.may(), true);
});

await t('two engines at once never hold a permission together', async () => {
  const w = world(); await w.trading();
  const a = w.eng, b = new PretendEngine(w, 'run-b'); let both = 0;
  for (let i = 0; i < 60; i++) {
    if (i === 10) a.deaf = true;
    if (i === 40) a.deaf = false;
    if (i > 32 && i % 3 === 0) w.guard.resume('Thierry');
    await w.pass(S); if (a.may() && b.may()) both++;
  }
  assert.equal(both, 0); assert.equal(b.may(), true); assert.equal(a.may(), false);
});

await t('an engine that leaves properly gives its permission back: the next one is accepted at once', async () => {
  const w = world(); await w.trading();
  w.eng.leave(); await w.pass(S);
  const next = w.engine('run-2'); await w.pass(2 * S);
  assert.equal((await w.guard.status()).engine.run, 'run-2'); assert.deepEqual(await w.reasons(), ['restart']); assert.equal(next.answer.ok, false);
  await w.pass(MIN); assert.equal(w.asked('cancel').length, 0);
});

await t('the guard restarts: trading goes on, and what it knew is still there', async () => {
  const w = world(); await w.trading();
  const before = (await w.guard.status()).account.start;
  w.startGuard(); await w.pass(5 * S);
  assert.equal(w.eng.may(), true); assert.equal(w.px.quotes().length, 2); assert.deepEqual(await w.reasons(), []); assert.equal((await w.guard.status()).account.start, before);
  await w.guard.pause('Thierry'); w.startGuard(); await w.pass(2 * S); assert.deepEqual(await w.reasons(), ['you']);
  assert.ok(await w.said('resumed by Thierry'));
});

await t('the guard falls asleep while the engine is silent: its alarm still rings', async () => {
  const w = world(); await w.trading();
  w.eng.frozen = true; await w.pass(12 * S); w.startGuard(); await w.pass(12 * S);
  assert.equal(w.asked('cancel').length, 1); assert.equal(w.px.quotes().length, 0);
});

await t('the guard stays away: the engine pulls its quotes, and after 3 minutes the brake cancels what is left', async () => {
  const w = world(); await w.trading();
  w.guard.ask = () => Promise.reject(new Error('gone')); w.guardBox.ring = async () => {};
  w.eng.stubborn = true;
  for (let i = 0; i < 3; i++) { await w.pass(MIN); await w.call(w.brake.look()); }
  assert.ok(w.px.quotes().length); await w.pass(MIN); await w.call(w.brake.look()); await w.pass(10 * S);
  assert.equal(w.px.quotes().length, 0); assert.match((await w.brake.status()).job.by, /guard has been silent/);
});

await t('the brake does not answer for 3 minutes: no trading; when it is back, trading goes on by itself', async () => {
  const w = world(); await w.trading();
  for (const how of ['fails', 'hangs']) {
    w.brakeDown = how; await w.pass(2 * MIN); assert.equal(w.eng.may(), true);
    await w.pass(2.3 * MIN); assert.equal(w.eng.may(), false); assert.deepEqual(await w.reasons(), ['brake']); assert.equal(w.px.quotes().length, 0);
    w.brakeDown = null; await w.pass(30 * S); assert.deepEqual(await w.reasons(), []); assert.equal(w.eng.may(), true);
  }
});

await t('the brake misses our order: the guard asks again until it is taken', async () => {
  const w = world(); await w.trading();
  w.eng.frozen = true; w.brakeDown = 'fails'; await w.pass(30 * S);
  assert.ok(w.asked('cancel').length > 2); assert.ok(await w.said('does not answer our order'));
  w.brakeDown = null; await w.pass(8 * S); assert.equal(w.px.quotes().length, 0);
});

await t('loss limits: smaller at 60%, closing only at 80%, everything closed at 90%', async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  const lose = async (usd) => { w.px.value = 151 - usd; w.eng.value = 151 - usd; await w.pass(65 * S); };
  await lose(2.6); assert.equal(w.eng.answer.level, 'normal');
  await lose(2.75); assert.equal(w.eng.answer.level, 'smaller'); assert.equal(w.eng.answer.ok, true);
  await lose(3.65); assert.equal(w.eng.answer.level, 'closing'); assert.equal(w.eng.answer.ok, true); assert.equal(w.px.quotes().length, 0);
  const looks = w.asked('look').length; await w.pass(MIN); assert.ok(w.asked('look').length - looks >= 5, 'every 10 s from 80% on');
  await lose(2); assert.equal(w.eng.answer.level, 'closing', 'a level never goes back down during the day');
  await lose(4.09);
  assert.equal(w.asked('close').length, 1); assert.equal(w.px.size(), '0'); assert.equal(w.px.open().length, 0); assert.equal(w.eng.answer.ok, false); clean(w);
  assert.ok(await w.said("closed: the account was seen empty twice"));
  const r = await w.call(w.guard.resume('Thierry')); assert.equal(r.ok, false); assert.match(r.why.join(), /00:00 UTC/);
});

await t('the engine counts 90% first: stopped at once, closed as soon as Paradex confirms it', async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.px.value = 146.8; w.eng.value = 146.8; await w.pass(1_100);
  assert.equal(w.eng.answer.level, 'stopped'); assert.equal(w.px.quotes().length, 0);
  await w.pass(6 * S); assert.equal(w.asked('close').length, 1); assert.equal(w.px.size(), '0'); clean(w);
});

await t('the engine counts wrong: we stop, but nothing is closed and no limit is locked', async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.eng.value = 100; await w.pass(MIN); assert.equal(w.eng.may(), false); assert.equal(w.asked('close').length, 0);
  w.eng.value = 151; await w.pass(3 * S); assert.equal(w.eng.may(), true); assert.equal(w.eng.answer.level, 'normal');
});

await t("Paradex's figure can't be read: after 10 s the engine's own count decides", async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.px.value = 'unreadable'; w.eng.value = 146.8; await w.pass(9 * S); assert.equal(w.asked('close').length, 0);
  await w.pass(10 * S); assert.equal(w.asked('close').length, 1); assert.equal(w.px.size(), '0');
});

await t('the brake is away when the limit is reached, and then the engine freezes: it still closes, not only cancels', async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.px.value = w.eng.value = 146.8; const close = w.brake.close.bind(w.brake); w.brake.close = async () => { throw new Error('busy'); };
  await w.pass(5 * S); w.eng.frozen = true; await w.pass(25 * S); assert.ok(w.asked('close').length > 2); assert.equal(w.px.size(), '0.001');
  w.brake.close = close; await w.pass(10 * S); assert.equal(w.px.size(), '0'); assert.equal(w.asked('cancel').length, 0); clean(w);
});

await t('a new day lifts the daily limit, but only after Resume; the total limit stays', async () => {
  const w = world(); w.px.value = 151; await w.trading();
  w.px.value = w.eng.value = 146.8; w.eng.result = -4.2; await w.pass(70 * S); assert.deepEqual(await w.reasons(), ['limit']);
  w.clock.t = START + 15 * HOUR - 30 * S; w.eng.heard = w.clock.t; await w.pass(2 * MIN);
  const st = await w.guard.status(); assert.ok(st.reasons.some((r) => r.key === 'limit')); assert.equal(st.account.dayStart, 146.8);
  assert.equal((await w.call(w.guard.resume('Thierry'))).ok, true); await w.pass(2 * S); assert.equal(w.eng.may(), true);
  // 151 - 90% of 9.06 = 142.846
  w.px.value = w.eng.value = 142.8; w.eng.result = -8.2; await w.pass(70 * S); assert.match((await w.guard.status()).why.join(), /total/);
  w.clock.t = START + 39 * HOUR; await w.pass(2 * MIN);
  const r = await w.call(w.guard.resume('Thierry')); assert.equal(r.ok, false); assert.match(r.why.join(), /total/);
});

await t('a loss in the minute around midnight counts for the new day', async () => {
  const w = world(); w.px.value = 151; await w.trading();
  w.clock.t = START + 15 * HOUR - 20 * S; w.eng.heard = w.clock.t; await w.pass(10 * S);
  w.px.value = w.eng.value = 149; w.eng.result = -2; await w.pass(MIN);
  assert.equal((await w.guard.status()).account.dayStart, 151);
});

await t('something shows up after the loss limit closed everything: closed again', async () => {
  const w = world(); w.px.value = 151; await w.trading();
  w.px.value = w.eng.value = 146.8; w.eng.result = -4.2; await w.pass(70 * S);
  w.px.hold('0.001'); await w.pass(70 * S); assert.equal(w.asked('close').length, 2); assert.equal(w.px.size(), '0');
});

await t('a withdrawal that Paradex lists is no loss, in either order', async () => {
  for (const first of ['list', 'value']) {
    const w = world(); w.px.value = 151; await w.trading();
    const list = () => w.px.moves.push({ id: 'w1', status: 'COMPLETED', token: 'USDC', direction: 'OUT', amount: '50', created_at: w.clock.t });
    const value = () => { w.px.value = 101; w.eng.value = 101; };
    if (first === 'list') list(); else value();
    await w.pass(MIN + S); assert.equal(w.asked('close').length, 0);
    if (first === 'list') value(); else list();
    await w.pass(MIN + S);
    const st = await w.guard.status(); assert.equal(st.account.start, 101); assert.equal(st.account.dayStart, 101); assert.equal(st.level, 'normal');
    assert.deepEqual(await w.reasons(), []); assert.equal(w.asked('close').length, 0); await w.pass(2 * S); assert.equal(w.eng.may(), true);
  }
});

await t('money disappears and nothing explains it: we pause and ask, and do not close', async () => {
  for (const what of ['moved', 'loss']) {
    const w = world(); w.px.value = 151; w.px.hold('0.0001'); w.px.stop('0.0001'); await w.trading();
    w.px.value = 111; w.eng.value = 111; await w.pass(62 * S);
    assert.deepEqual(await w.reasons(), ['money']); assert.equal(w.asked('close').length, 0); assert.equal(w.px.quotes().length, 0);
    assert.equal((await w.call(w.guard.resume('Thierry'))).ok, false);
    assert.equal((await w.guard.settle(what, 'Thierry')).ok, true); await w.pass(5 * S);
    assert.equal(w.asked('close').length, what === 'loss' ? 1 : 0);
    assert.equal((await w.guard.status()).level, what === 'loss' ? 'stopped' : 'normal');
  }
});

await t('a real loss in a trade is never taken for moved money', async () => {
  const w = world(); w.px.value = 151; w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
  w.px.value = 143; w.eng.value = 143; await w.pass(70 * S); assert.equal(w.asked('close').length, 1);
  // opened and closed between two looks: the engine's own result explains it
  const v = world(); v.px.value = 151; await v.trading();
  v.px.value = 140; v.eng.value = 140; v.eng.result = -11; await v.pass(70 * S); assert.equal(v.asked('close').length, 1);
});

await t('the engine and Paradex show different positions, twice in a row: pause', async () => {
  const w = world(); await w.trading();
  w.eng.position = '0.001'; await w.pass(65 * S); assert.deepEqual(await w.reasons(), []);
  await w.pass(18 * S); assert.deepEqual(await w.reasons(), ['difference']); assert.equal(w.px.quotes().length, 0);
  let r = await w.call(w.guard.resume('Thierry')); assert.equal(r.ok, false); assert.match(r.why.join(), /different positions/);
  w.eng.position = null; await w.pass(2 * S); r = await w.call(w.guard.resume('Thierry')); assert.equal(r.ok, true);
});

await t('a position that changes while the brake looks is no difference', async () => {
  const w = world(); await w.trading();
  w.px.onCall = (m, path) => { if (path === '/positions') w.px.hold(w.px.size() === '0' ? '0.001' : '0'); };
  await w.pass(5 * MIN); assert.ok(!(await w.reasons()).includes('difference'));
});

await t('the engine stops itself: only Resume lifts it, and an old Resume never lifts a newer stop', async () => {
  const w = world(); await w.trading();
  w.eng.halt = { n: 1, why: 'an order it does not know' }; w.eng.strangers = 1; await w.pass(2 * S);
  assert.deepEqual(await w.reasons(), ['halt']); let r = await w.call(w.guard.resume('Thierry')); assert.match(r.why.join(), /unknown order/);
  w.eng.strangers = 0; await w.pass(2 * S); r = await w.call(w.guard.resume('Thierry')); assert.equal(r.ok, true); await w.pass(2 * S);
  assert.equal(w.eng.halt, null); assert.equal(w.eng.may(), true);
  w.eng.halt = { n: 2, why: 'again' }; await w.pass(3 * S); assert.equal(w.eng.answer.lift, 1); assert.deepEqual(await w.reasons(), ['halt']); assert.ok(w.eng.halt);
});

await t('Resume refuses when the stop order is missing, the engine is silent, or the brake is at work', async () => {
  const w = world(); w.engine(); w.px.hold('0.001'); await w.pass(3 * S);
  let r = await w.call(w.guard.resume('Thierry')); assert.match(r.why.join(), /stop order/);
  w.px.stop('0.001'); w.eng.frozen = true; await w.pass(5 * S);
  r = await w.call(w.guard.resume('Thierry')); assert.match(r.why.join(), /does not answer/);
  w.eng.frozen = false; w.px.faults.stuck = [w.px.quote('BUY', '0.001')]; w.px.faults.refuse = 1; await w.pass(S); w.brake.cancel('Thierry'); await w.pass(200);
  r = await w.call(w.guard.resume('Thierry')); assert.match(r.why.join(), /at work/);
});

await t('Pause while Resume is still checking: Pause wins', async () => {
  const w = world(); w.engine(); await w.pass(3 * S);
  let free; const look = w.brake.look.bind(w.brake); w.brake.look = async (by) => { await new Promise((r) => { free = r; }); return look(by); };
  const resuming = w.guard.resume('Thierry'); await w.pass(200); await w.guard.pause('Thierry'); free();
  await w.call(resuming); await w.pass(2 * S);
  assert.deepEqual(await w.reasons(), ['you']); assert.equal(w.eng.may(), false);
});

await t('old and wrong questions change nothing', async () => {
  const w = world(); await w.trading();
  const good = { run: 'run-1', n: 1, mode: 'live', market: 'BTC-USD-PERP', position: '5', quotes: 0, strangers: 3, value: 1, result: 0, halt: null };
  await w.guard.ask(good); assert.equal((await w.guard.status()).engine.position, 0);
  for (const bad of [null, {}, { ...good, n: -1 }, { ...good, position: 'x' }, { ...good, value: NaN }, { ...good, run: '' }, { ...good, quotes: '2' }, { ...good, mode: 'paper', n: 999_999 }]) assert.equal((await w.guard.ask(bad)).ok, false);
  await w.pass(3 * S); assert.equal(w.eng.may(), true);
});

await t('on paper: the same rules, and the brake is never called', async () => {
  const w = world({ mode: 'paper' }); w.engine(); await w.pass(3 * S);
  assert.equal((await w.call(w.guard.resume('Thierry'))).ok, true); await w.pass(2 * S); assert.equal(w.eng.may(), true);
  w.eng.frozen = true; await w.pass(25 * S); assert.ok(await w.said('on paper: the brake would cancel'));
  w.eng.frozen = false; await w.pass(2 * S); await w.call(w.guard.resume('Thierry'));
  w.eng.value = 140; await w.pass(2 * S); assert.equal(w.eng.answer.flat, true); assert.ok(await w.said('on paper: the brake would close'));
  assert.equal(w.brakeCalls.length, 0);
});

await t('it writes and rings little: about one write per question, a few alarms a minute', async () => {
  const w = world(); await w.trading(); let rings = 0; const ring = w.guardBox.ring; w.guardBox.ring = () => { rings++; return ring(); };
  const before = w.guardBox.writes; await w.pass(10 * MIN);
  assert.ok(w.guardBox.writes - before < 700, `${w.guardBox.writes - before} writes`); assert.ok(rings <= 60, `${rings} alarms`);
});

// Found by the Gemini review of 24 December 2026.
await t("Paradex can't be read, no position, the engine's result unknown: its count still closes, and is not taken for moved money", async () => {
  const w = world(); w.px.value = 151; await w.trading(); w.eng.result = null; await w.pass(2 * S);
  w.px.value = 'unreadable'; w.eng.value = 146.5; await w.pass(20 * S);
  assert.deepEqual(await w.reasons(), ['limit']); assert.equal(w.asked('close').length, 1);
});

await t('the list of transfers fails at first: no limits before it is known, and an old deposit never counts as new', async () => {
  const w = world(); w.px.value = 151; const list = w.px.moves; list.push({ id: 'old', status: 'COMPLETED', token: 'USDC', direction: 'IN', amount: '9', created_at: START - 86_400_000 });
  w.px.moves = 'broken'; w.engine(); await w.pass(5 * S);
  assert.equal((await w.guard.status()).account, null); assert.ok((await w.reasons()).includes('brake')); assert.equal((await w.call(w.guard.resume('Thierry'))).ok, false);
  w.px.moves = list; await w.pass(12 * S); assert.equal((await w.call(w.guard.resume('Thierry'))).ok, true); await w.pass(2 * MIN);
  assert.equal((await w.guard.status()).account.start, 151); assert.deepEqual(await w.reasons(), []);
});

await t('"it was moved money", and Paradex lists the transfer only later: it counts once, and the next one counts again', async () => {
  for (const [direction, usd] of [['OUT', -50], ['IN', 50]]) {
    const w = world(); w.px.value = 151; await w.trading();
    const move = (id) => w.px.moves.push({ id, status: 'COMPLETED', token: 'USDC', direction, amount: '50', created_at: w.clock.t });
    const at = w.clock.t; w.px.value = w.eng.value = 151 + usd; await w.pass(65 * S); await w.guard.settle('moved', 'Thierry'); await w.pass(5 * S);
    move('a'); w.px.moves[0].created_at = at; await w.pass(65 * S);
    assert.deepEqual(await w.reasons(), []); assert.equal((await w.guard.status()).account.start, 151 + usd);
    move('b'); w.px.value = w.eng.value = 151 + 2 * usd; await w.pass(65 * S); assert.equal((await w.guard.status()).account.start, 151 + 2 * usd);
  }
});

await t('a transfer that is neither in nor out is not guessed: we pause and ask', async () => {
  const w = world(); w.px.value = 151; await w.trading();
  w.px.moves.push({ id: 'x', status: 'COMPLETED', token: 'USDC', direction: '', amount: '50', created_at: w.clock.t }); w.px.value = w.eng.value = 101; await w.pass(65 * S);
  assert.deepEqual(await w.reasons(), ['money']); assert.equal((await w.guard.status()).account.start, 151);
});

await t("the guard calls in the middle of the brake's own look: the call counts, also after a restart", async () => {
  const w = world(); await w.trading(); await w.pass(MIN - 5 * S);
  const read = w.brake.gate.read.bind(w.brake.gate); w.brake.gate.read = async () => { await new Promise((r) => w.at(400, r)); return read(); };
  w.brake.look(); await w.pass(200); const at = w.clock.t; w.brake.look('guard'); await w.pass(S); assert.equal(w.brake.guardAt, at);
  w.startBrake(); await w.brake.status(); assert.equal(w.brake.guardAt, at);
});

await t('Resume works in the first second of the new day', async () => {
  const w = world(); w.px.value = 151; await w.trading();
  w.px.value = w.eng.value = 146.8; w.eng.result = -4.2; await w.pass(70 * S);
  w.clock.t = START + 15 * HOUR - 5 * S; w.eng.heard = w.clock.t; await w.pass(4_900); w.guard.ask = () => new Promise(() => {}); await w.pass(200);
  assert.doesNotMatch((await w.call(w.guard.resume('Thierry'))).why.join(), /loss limit/);
});

// Made-up accidents, one after the other, from a fixed list of numbers. What must hold every second, whatever happens:
//   no quote of an engine without a permission lives longer than it takes the engine or the brake to remove it;
//   two engines never hold a permission together; Pause is never lost; the brake never breaks its own rules.
await t('40 made-up stories of ten minutes', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    let x = seed * 2_654_435_761 >>> 0; const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
    const w = world(); w.px.hold('0.001'); w.px.stop('0.001'); await w.trading();
    const engines = [w.eng]; let bareSince = null, pausedAt = null, log = [];
    for (let s = 0; s < 600; s++) {
      if (rnd() < 0.03) {
        const e = engines.at(-1), what = Math.floor(rnd() * 11); log.push(`${s}:${what}`);
        if (what === 0) e.frozen = !e.frozen;
        if (what === 1) e.deaf = !e.deaf;
        if (what === 2) { e.stop(); engines.push(w.engine(`run-${engines.length + 1}`)); }
        if (what === 3) { e.leave(); engines.push(w.engine(`run-${engines.length + 1}`)); }
        if (what === 4) w.startGuard();
        if (what === 5) w.startBrake();
        if (what === 6) w.brakeDown = w.brakeDown ? null : rnd() < 0.5 ? 'fails' : 'hangs';
        if (what === 7) { w.guard.pause('Thierry').catch(() => {}); pausedAt = w.clock.t; }
        if (what >= 8) { const at = w.clock.t; w.guard.resume('Thierry').then((r) => { if (pausedAt !== null && pausedAt < at && r.ok) pausedAt = null; }).catch(() => {}); }
        if (what === 10) e.stubborn = !e.stubborn;
      }
      await w.pass(S);
      const holders = engines.filter((e) => !e.stopped && e.may()).length, where = `story ${seed}, second ${s}: ${log.join(' ')}`;
      assert.ok(holders <= 1, `two permissions, ${where}`);
      if (pausedAt !== null && w.clock.t - pausedAt > 16_000) assert.equal(holders, 0, `trades although paused, ${where}`);
      const loose = w.px.quotes().length && !holders;
      bareSince = loose && !w.brakeDown ? bareSince ?? w.clock.t : null;
      assert.ok(bareSince === null || w.clock.t - bareSince <= 45_000, `quotes without permission for 45 s, ${where}`);
    }
    assert.equal(w.px.size(), '0.001'); assert.ok(w.px.stops().length >= 1); clean(w);
  }
});

await t('the door: five words, no public page; and the limits are the agreed ones', async () => {
  const calls = [], stub = new Proxy({}, { get: (_, word) => (...a) => { calls.push([word, ...a]); return word; } });
  const env = { GUARD_DO: { getByName: () => stub } }, door = new Door({}, env);
  door.ask(1); door.status(); door.pause('a'); door.resume('b'); door.settle('loss', 'c');
  assert.deepEqual(calls, [['ask', 1], ['status'], ['pause', 'a'], ['resume', 'b'], ['settle', 'loss', 'c']]);
  assert.equal((await worker.fetch()).status, 404); assert.equal(PLAN, 'propr-1step'); assert.equal(DAY_CAP_USD, 10);
});

if (fails) { console.log(`${fails} failed (guard)`); process.exit(1); }
console.log('all passed (guard)');
process.exit(0);
