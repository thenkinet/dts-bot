// rules-test.js (PR #192): checks Paradex's Retail/Pro trading rules, as Paradex support explained them (5 and 9 Dec
// 2026), with a handful of real, tiny orders. RUN ONLY BY THIERRY, from the DTS app (Commands tab, Face ID):
// "/latencytest rules go". Claude never runs it; Telegram cannot start it.
//
// Every order: BUY, minimum size (~$10), post-only (or RPI, which is post-only), 10% below the best bid, so it cannot
// fill. At most RULES_MAX_ORDERS orders in all, a few seconds apart, at most 4 open at once (never above MAX_POSITION).
// Everything still open at the end is cancelled and read back. Each order's state is read back over REST every
// pollMs (works on the main account and on a Retail subaccount alike; about +-10 ms).
//
// The checks (each line: what support said, what we expect, what we saw, confirmed / contradicted / unclear):
//   1 Retail new order: 300 ms speed bump              2 INTERACTIVE flag on a Retail order, not on a Pro one
//   3 cancel of an order older than 300 ms: instant     4 cancel of a younger order waits until it is 300 ms old
//   5 modify (PUT): 300 ms bump, keeps its id           6 a cancel costs nothing in the Retail budget (header)
//   7 a batch of 3 costs one unit (header)              8 6 orders at once: the per-second bucket (3) is empty for
//   9 ...the next order, a second later, is Retail again   the 4th, which goes out as Pro (no INTERACTIVE), no error
//  10 RPI order from the Pro login: no bump            11 RPI maker fee read from GET /markets (fee_config.rpi_fee)
//  12 the hourly header is the Retail one: limit 500, window 3600
//  19 (PR #200) when does the 300 ms quote life start: at sending or at resting? Cancels at fixed delays after SENDING
// PR #199: then, from the app (fills: true), the FILL part (fill-test.js): checks 13-18, the fees Paradex actually
// charges on one Pro, one RPI and one Retail maker fill (each closed at once with an IOC), Retail/Pro taker fees, FastFills.
import { floorToTick, ceilToStep } from './paradex-client.js';
import { runFillTest } from './fill-test.js';

export const RULES_MAX_ORDERS = 26;      // hard cap on orders (new + batch members + modifies) in one run
export const RULES_MAX_OPEN = 6;         // at most this many test orders open at once (PR #196: 6, to find where the 3-a-second bucket runs out)
const BUMP_MS = 250;                     // a leg this long or longer shows the 300 ms bump (Pro: ~14 ms to rest)
const FAST_MS = 120;                     // a leg shorter than this shows no bump
// PR #200 (Thierry 9 Dec disputes the ~650 ms blind window): one Retail order per delay, cancelled this long after it
// was SENT. Quote life from sending: every cancel answers at once. From resting (~315 ms after sending): a cancel at
// 400 ms waits ~230 ms, at 500 ~130, at 600 ~30, at 700 none.
export const QUOTE_LIFE_DELAYS = [320, 400, 500, 600, 700];
const HELD_MS = 100;                     // a cancel answer this slow or slower was held

const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
// Paradex's fee_config gives each fee as an object ({ fee: '0.00005', ... }, as the hourly watch reads it) or a number.
const feeOf = (x) => (x && typeof x === 'object' ? x.fee ?? null : x ?? null);
const hasFlag = (o, f) => Array.isArray(o?.flags) && o.flags.map(String).map((x) => x.toUpperCase()).includes(f);

// px: Retail client (interactive token; subaccount or main account). pro: the normal (Pro) client of the main
// account. stop: async check before each step (a halt stops the test). now/sleep: injectable for tests.
export async function runRulesTest({ px, pro, market, maxSize, stop = async () => null, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 20, timeoutMs = 3000, account = null, fills = false, fillOpts = {} }) {
  const spec = await px.market(market);
  const top = await px.bestPrices(market);
  const anchor = Number(top.bid || top.ask);
  if (!(anchor > 0)) return { refused: 'the order book is empty' };
  const tick = spec.price_tick_size;
  const price = floorToTick(anchor * 0.9, tick);
  const minSize = Number(spec.min_notional || 0) > 0 ? (Number(spec.min_notional) * 1.05) / Number(price) : Number(spec.order_size_increment);
  const size = ceilToStep(Math.max(minSize, Number(spec.order_size_increment)), spec.order_size_increment);
  if (maxSize != null && Number(size) * RULES_MAX_OPEN > Number(maxSize) + 1e-12) {
    return { refused: `${RULES_MAX_OPEN} orders of the minimum size ${size} are above MAX_POSITION ${maxSize}` };
  }
  const fee = spec.fee_config || {};

  // Each private reply's rate-limit headers, one request at a time.
  let last = null;
  const hook = (res) => {
    const g = (k) => res.headers.get(k);
    last = { limit: num(g('x-ratelimit-limit')), remaining: num(g('x-ratelimit-remaining')), window: num(g('x-ratelimit-window')), status: res.status };
  };
  for (const c of [px, pro]) { if (c) { if (c.ensureLogin) await c.ensureLogin(); c.onReply = hook; } }

  const open = new Map();          // id -> client, test orders not yet confirmed closed
  const events = [];               // the raw log, kept in the result
  const errors = [];
  let sent = 0, seq = 0;
  const budget = (k) => { if (sent + k > RULES_MAX_ORDERS) throw new Error(`order cap ${RULES_MAX_ORDERS} reached`); sent += k; };
  const order = (instruction = 'POST_ONLY', p = price) => ({ market, side: 'BUY', type: 'LIMIT', size, price: p, instruction, clientId: `dts-rules-${now()}-${++seq}` });

  // Reads an order back every pollMs until match(order); resolves with { at, o } or null.
  const pollFor = async (c, id, match) => {
    const end = now() + timeoutMs;
    while (now() < end) {
      try { const o = await c.getOrder(id); if (match(o)) return { at: now(), o }; } catch { /* not visible yet */ }
      await sleep(pollMs);
    }
    return null;
  };
  const place = async (c, label, instruction = 'POST_ONLY') => {
    budget(1);
    const o = order(instruction);
    last = null;
    const t0 = now();
    const r = await c.placeOrder(o);
    const tAck = now(), hdr = last;
    open.set(r.id, c);
    const rest = await pollFor(c, r.id, (x) => x?.status === 'OPEN');
    const e = { step: label, id: r.id, instruction, ackMs: tAck - t0, restMs: rest ? rest.at - t0 : null, restAt: rest?.at ?? null,
      flags: r.flags || rest?.o?.flags || [], status: r.status, hdr };
    events.push(e);
    return e;
  };
  const cancel = async (c, id, label) => {
    const c0 = now();
    await c.cancelOrder(id);
    const tAck = now();
    const gone = await pollFor(c, id, (x) => x?.status === 'CLOSED');
    if (gone) open.delete(id);
    const e = { step: label, id, sentAt: c0, cancelAckMs: tAck - c0, goneMs: gone ? gone.at - c0 : null };
    events.push(e);
    return e;
  };
  const checks = [];
  const check = (n, claim, source, expect, seen, verdict) => checks.push({ n, claim, source, expect, seen, verdict });
  const step = async (name, fn) => {
    const why = await stop();
    if (why) { errors.push(`stopped before "${name}": ${why}`); return false; }
    try { await fn(); } catch (e) { errors.push(`${name}: ${String(e.message || e).slice(0, 140)}`); }
    return true;
  };
  const ms = (x) => (x == null ? 'not seen' : `${Math.round(x)} ms`);

  const steps = async () => {
    // 11, 12 (no order): the fee as published, then the hourly header from the first order.
    const rpiMaker = feeOf(fee.rpi_fee?.maker_fee);
    check(11, 'RPI maker fee: read it from GET /markets fee_config.rpi_fee.maker_fee (staking discounts do not apply)', 'support 9 Dec',
      'a published value (our paper books assume 0.5 bp)', rpiMaker == null ? 'no rpi_fee.maker_fee in the market' : `${rpiMaker} = ${(Number(rpiMaker) * 10000).toFixed(2)} bp (Pro api_fee maker ${feeOf(fee.api_fee?.maker_fee) ?? '?'}, Retail interactive_fee maker ${feeOf(fee.interactive_fee?.maker_fee) ?? '?'})`,
      rpiMaker == null ? 'unclear' : 'confirmed');

    let r1 = null, pro1 = null;
    const go1 = await step('1 Retail order + old cancel', async () => {
      r1 = await place(px, '1 Retail new order');
      check(1, 'Retail session: 300 ms speed bump on a new order', 'docs + support 9 Dec', `rests after >= ${BUMP_MS} ms`,
        `ack ${ms(r1.ackMs)}, resting after ${ms(r1.restMs)}`, r1.restMs == null ? 'unclear' : r1.restMs >= BUMP_MS ? 'confirmed' : 'contradicted');
      const h = r1.hdr;
      check(12, 'POST /orders header on a Retail order = the hourly Retail bucket (500 per 3,600 s)', 'support 9 Dec', 'limit 500, window 3600',
        h ? `limit ${h.limit ?? '-'}, window ${h.window ?? '-'}, remaining ${h.remaining ?? '-'}` : 'no header seen',
        !h || h.limit == null ? 'unclear' : h.limit === 500 && (h.window == null || h.window === 3600) ? 'confirmed' : 'contradicted');
      await sleep(1000);
      const c = await cancel(px, r1.id, '3 cancel of an order > 300 ms old');
      // PR #196: judged on the cancel's answer (ack). "Gone" also holds the ~100 ms Paradex takes to show CLOSED, Pro too.
      check(3, 'No bump on a cancel when the order is older than 300 ms', 'support 9 Dec', `cancel answered in < ${FAST_MS} ms`,
        `ack ${ms(c.cancelAckMs)}, shown closed after ${ms(c.goneMs)} (order age ~${r1.restAt ? Math.round(c.sentAt - r1.restAt) : '?'} ms)`,
        c.cancelAckMs < FAST_MS ? 'confirmed' : c.cancelAckMs >= BUMP_MS - 50 ? 'contradicted' : 'unclear');
    });
    if (!go1) return;

    const go2 = await step('2 Pro order (flag reference)', async () => {
      pro1 = await place(pro, '2 Pro new order');
      await sleep(400);
      await cancel(pro, pro1.id, '2 Pro cancel');
      const rf = r1 ? hasFlag(r1, 'INTERACTIVE') : null, pf = hasFlag(pro1, 'INTERACTIVE');
      check(2, 'INTERACTIVE in an order\'s flags = it got Retail treatment', 'support 5 + 9 Dec', 'Retail order: yes; Pro order: no',
        `Retail order flags [${(r1?.flags || []).join(', ')}]; Pro order flags [${pro1.flags.join(', ')}], Pro rested after ${ms(pro1.restMs)}`,
        rf === true && !pf ? 'confirmed' : rf == null ? 'unclear' : 'contradicted');
    });
    if (!go2) return;

    await sleep(1200);
    const go3 = await step('4 young cancel', async () => {
      const y = await place(px, '4 Retail order, cancelled as soon as it rests');
      const c = await cancel(px, y.id, '4 cancel of an order < 300 ms old');
      check(4, '300 ms minimum quote life: cancelling a Retail order younger than 300 ms waits until it is 300 ms old', 'support 9 Dec',
        `cancel answered after >= ${BUMP_MS - 50} ms (about 300 ms minus its age)`, `cancel sent ~${y.restAt ? Math.max(0, Math.round(c.sentAt - y.restAt)) : '?'} ms after it was seen resting; ack ${ms(c.cancelAckMs)}, shown closed after ${ms(c.goneMs)}`,
        c.cancelAckMs >= BUMP_MS - 50 ? 'confirmed' : c.cancelAckMs < FAST_MS ? 'contradicted' : 'unclear');
    });
    if (!go3) return;

    // 19 (PR #200): the quote life clock. Each order: send, wait until DELAY ms after sending, cancel, time the answer.
    await sleep(1200);
    const goQ = await step('19 quote life clock', async () => {
      const rows = [];
      for (const d of QUOTE_LIFE_DELAYS) {
        budget(1);
        const t0 = now();
        const r = await px.placeOrder(order());
        const ackMs = now() - t0;
        open.set(r.id, px);
        if (now() - t0 < d) await sleep(d - (now() - t0));
        const sentAt = now();
        await px.cancelOrder(r.id);
        const cancelAckMs = now() - sentAt;
        const gone = await pollFor(px, r.id, (x) => x?.status === 'CLOSED');
        if (gone) open.delete(r.id);
        const row = { delay: d, sentAfterMs: sentAt - t0, placeAckMs: ackMs, cancelAckMs, answeredAfterMs: sentAt - t0 + cancelAckMs, retail: hasFlag(r, 'INTERACTIVE') };
        rows.push(row);
        events.push({ step: `19 cancel ${d} ms after sending`, id: r.id, ...row });
        await sleep(1200);                                  // stay inside the 3-a-second Retail bucket
      }
      const held = rows.filter((x) => x.sentAfterMs >= 380 && x.cancelAckMs >= HELD_MS);
      const allFast = rows.every((x) => x.cancelAckMs < HELD_MS);
      check(19, 'The 300 ms minimum quote life starts when the order RESTS (~315 ms after sending), not when it is sent: blind window ~650 ms (our reading of runs 1-3; Thierry: from sending, ~300 ms)', 'measured 9 Dec',
        'cancels sent 400-600 ms after sending are held (answer ~300 ms after the order rested); Thierry\'s reading: all answered at once',
        rows.map((x) => `cancel sent ${Math.round(x.sentAfterMs)} ms after sending -> answered in ${Math.round(x.cancelAckMs)} ms (${Math.round(x.answeredAfterMs)} ms after sending)`).join('; '),
        held.length ? 'confirmed' : allFast ? 'contradicted' : 'unclear');
    });
    if (!goQ) return;

    await sleep(1200);
    const go4 = await step('5 modify', async () => {
      const m = await place(px, '5 Retail order to modify');
      await sleep(1000);
      budget(1);
      const newPrice = floorToTick(Number(price) - 10 * Number(tick), tick);
      last = null;
      const t0 = now();
      let r;
      try { r = await px.modifyOrder(m.id, { market, side: 'BUY', type: 'LIMIT', size, price: newPrice }); }
      catch (e) { await sleep(400); await cancel(px, m.id, '5 cancel after a refused modify'); throw e; }
      const tAck = now(), hdr = last;
      const seen = await pollFor(px, m.id, (x) => x?.status === 'OPEN' && Number(x.price) === Number(newPrice));
      events.push({ step: '5 modify', id: m.id, ackMs: tAck - t0, seenMs: seen ? seen.at - t0 : null, flags: r?.flags || [], sameId: (r?.id ?? m.id) === m.id, hdr });
      const t = seen ? seen.at - t0 : null;
      check(5, 'Modify (PUT /orders/{id}) from a Retail session: 300 ms bump; the order keeps its id', 'support 9 Dec', `new price visible after >= ${BUMP_MS} ms, same id`,
        `ack ${ms(tAck - t0)}, new price visible after ${ms(t)}, id ${(r?.id ?? m.id) === m.id ? 'kept' : `changed to ${r?.id}`}, flags [${(r?.flags || []).join(', ')}]`,
        t == null ? 'unclear' : t >= BUMP_MS && (r?.id ?? m.id) === m.id ? 'confirmed' : t < FAST_MS ? 'contradicted' : 'unclear');
      // Not a support claim: does a modify restart the 300 ms quote life? Cancel at once and look.
      const c = await cancel(px, m.id, '5b cancel right after the modify');
      events.push({ step: '5b info', note: `cancel right after a modify: gone after ${ms(c.goneMs)}` });
    });
    if (!go4) return;

    // 6 + 7: the hourly header, read after each counted request, a second apart (it refills one unit every ~7 s).
    await sleep(1200);
    const go5 = await step('6-7 budget (header)', async () => {
      const a = await place(px, '6a Retail order A');
      await sleep(400);
      await cancel(px, a.id, '6a cancel A');
      await sleep(400);
      const b = await place(px, '6b Retail order B (after a cancel)');
      const ra = a.hdr?.remaining, rb = b.hdr?.remaining;
      const d1 = ra != null && rb != null ? ra - rb : null;
      check(6, 'A cancel does not count toward the Retail budget', 'support 5 + 9 Dec', 'remaining drops by 1 from order A to order B (0 if a unit came back)',
        `remaining ${ra ?? '-'} -> ${rb ?? '-'} (drop ${d1 ?? '-'}) over ${a.restAt && b.restAt ? ((b.restAt - a.restAt) / 1000).toFixed(1) : '?'} s`,
        d1 == null ? 'unclear' : d1 <= 1 ? 'confirmed' : 'contradicted');
      await sleep(400);
      await cancel(px, b.id, '6b cancel B');
      const c6 = checks.find((c) => c.n === 6);
      await sleep(400);
      budget(3);
      last = null;
      const t0 = now();
      const r = await px.placeBatch([order(), order(), order()]);
      const tAck = now(), hdr = last;
      const ids = (r?.orders || []).map((o) => o.id).filter(Boolean);
      for (const id of ids) open.set(id, px);
      const flags = (r?.orders || []).map((o) => (hasFlag(o, 'INTERACTIVE') ? 'I' : '-')).join('');
      events.push({ step: '7 batch of 3', ackMs: tAck - t0, ids, errors: r?.errors || [], flags, hdr });
      const rc = hdr?.remaining, d2 = rb != null && rc != null ? rb - rc : null;
      // PR #196 (9 Dec run: 498 -> 496 -> 499): the hourly header can go UP within a second, which a refill (one
      // unit every ~7 s) cannot explain. Support warned it is only a rough guide. A rise anywhere = both unclear.
      const noisy = rc != null && rb != null && ra != null && (rc > rb || rb > ra);
      if (noisy && c6) { c6.verdict = 'unclear'; c6.seen += ' (header not usable as a counter: it rose within the test)'; }
      check(7, 'A batch (POST /orders/batch) costs one unit, whatever its size', 'support 9 Dec', 'remaining drops by 1 from order B to the batch of 3 (not by 3)',
        `remaining ${rb ?? '-'} -> ${rc ?? '-'} (drop ${d2 ?? '-'}); ${ids.length}/3 orders accepted${(r?.errors || []).length ? `, errors ${JSON.stringify(r.errors).slice(0, 80)}` : ''}; INTERACTIVE per order: ${flags || '-'}`,
        noisy ? 'unclear' : d2 == null ? 'unclear' : d2 >= 0 && d2 <= 1 ? 'confirmed' : d2 >= 3 ? 'contradicted' : 'unclear');
      if (noisy) checks.at(-1).seen += ' (header not usable as a counter: it rose within the test)';
      await sleep(500);
      for (const id of ids) { await cancel(px, id, '7 cancel batch order'); }
    });
    if (!go5) return;

    // 8 + 9: 6 orders at once against the 3-a-second bucket.
    await sleep(2000);
    const go6 = await step('8-9 breach', async () => {
      budget(RULES_MAX_OPEN);
      const t0 = now();
      const rs = await Promise.allSettled(Array.from({ length: RULES_MAX_OPEN }, () => px.placeOrder(order())));
      const got = rs.filter((x) => x.status === 'fulfilled').map((x) => x.value);
      for (const r of got) open.set(r.id, px);
      const refused = rs.filter((x) => x.status === 'rejected').map((x) => String(x.reason?.message || x.reason).slice(0, 80));
      const rests = [];
      for (const r of got) { const p = await pollFor(px, r.id, (x) => x?.status === 'OPEN'); rests.push({ id: r.id, retail: hasFlag(r, 'INTERACTIVE') || hasFlag(p?.o, 'INTERACTIVE'), restMs: p ? p.at - t0 : null }); }
      const nRetail = rests.filter((x) => x.retail).length, pros = rests.filter((x) => !x.retail);
      events.push({ step: '8 four at once', rests, refused });
      const N = RULES_MAX_OPEN;
      check(8, 'Over the limit (3 a second): no error, no 429; the extra orders are simply handled as Pro (no INTERACTIVE)', 'support 9 Dec', `${N} sent at once: all accepted, 3 Retail, ${N - 3} Pro`,
        `${got.length}/${N} accepted${refused.length ? ` (refused: ${refused.join('; ')})` : ''}; Retail ${nRetail}, Pro ${pros.length}${pros.length ? ` (Pro ones rested ~${ms(pros[0].restMs)} after sending)` : ''}`,
        refused.length ? 'contradicted' : got.length === N && nRetail === 3 ? 'confirmed' : nRetail === N ? 'contradicted' : 'unclear');
      await sleep(400);
      for (const r of got) { await cancel(px, r.id, '8 cancel'); }
      await sleep(1000);
      const n = await place(px, '9 next order, a second later');
      check(9, 'No penalty: the next order, once a token is back (~0.33 s), is Retail again', 'support 9 Dec', 'INTERACTIVE again, bump again',
        `flags [${n.flags.join(', ')}], rested after ${ms(n.restMs)}`, hasFlag(n, 'INTERACTIVE') && (n.restMs ?? 0) >= BUMP_MS ? 'confirmed' : hasFlag(n, 'INTERACTIVE') ? 'unclear' : 'contradicted');
      await sleep(500);
      await cancel(px, n.id, '9 cancel');
    });
    if (!go6) return;

    await sleep(500);
    await step('10 RPI from Pro', async () => {
      const r = await place(pro, '10 Pro RPI order', 'RPI');
      check(10, 'An RPI order sent from the Pro (API) login gets no speed bump', 'support 9 Dec', `rests in < ${FAST_MS} ms`,
        `ack ${ms(r.ackMs)}, resting after ${ms(r.restMs)}, flags [${r.flags.join(', ')}]`, r.restMs == null ? 'unclear' : r.restMs < FAST_MS ? 'confirmed' : 'contradicted');
      await sleep(400);
      await cancel(pro, r.id, '10 cancel RPI');
    });
  };

  try {
    await steps();
  } finally {
    // Anything not seen closed: cancel again and read it back.
    for (const [id, c] of [...open.entries()]) {
      try {
        const o = await c.getOrder(id);
        if (o?.status !== 'CLOSED') await c.cancelOrder(id);
        // PR #196: Paradex shows CLOSED ~100 ms after the cancel's answer (and up to 300 ms for a young Retail order):
        // read it back until then, not just once (9 Dec: a closed order was reported as still open).
        const again = await pollFor(c, id, (x) => x?.status === 'CLOSED');
        if (again) open.delete(id);
      } catch (e) { errors.push(`clean-up ${id}: ${String(e.message || e).slice(0, 80)}`); }
    }
    for (const c of [px, pro]) if (c) c.onReply = null;
  }
  // PR #199 (Thierry 9 Dec): then the FILL part (fill-test.js): one order of each kind filled by a real trader and
  // closed at once, to read the fees Paradex charges. Only if everything above is confirmed closed.
  let fill = null;
  if (fills && !open.size && !(await stop())) {
    try {
      fill = await runFillTest({ px, pro, market, size, tick, step: spec.order_size_increment, fee, stop, now, sleep, ...fillOpts });
      checks.push(...fill.checks); events.push(...fill.events); errors.push(...fill.errors);
      for (const id of fill.leftOpen) open.set(id, null);
    } catch (e) { errors.push(`fill part: ${String(e.message || e).slice(0, 140)}`); }
  }
  checks.sort((a, b) => a.n - b.n);
  return { size, price, account, orders: sent + (fill?.orders || 0), checks, events, errors, leftOpen: [...open.keys()],
    fillPart: fill ? { orders: fill.orders, flat: fill.flat, skipped: !!fill.skipped } : null };
}

// Thierry 9 Dec: re-run regularly. The checks that place no order (fees, limits, settings) already run every hour in
// the Paradex settings watch (paradex-watch.js, WARNING on any change). This one places orders, so it never runs by
// itself: the cron only reminds Thierry, once a day at 08:00 UTC+1, when the last run is older than RULES_REMIND_DAYS.
export const RULES_REMIND_DAYS = 7;
export function rulesReminder(lastAt, now = Date.now()) {
  const days = lastAt ? (now - lastAt) / 86_400_000 : null;
  if (days != null && days < RULES_REMIND_DAYS) return null;
  return `Reminder: the Paradex rules test ${days == null ? 'has not been run yet' : `last ran ${Math.floor(days)} days ago`}. It checks the speed bump, quote life, Retail limits and RPI with ~23 tiny orders that cannot fill, then the real fees with up to 3 tiny fills closed at once. Run it from the DTS app: Commands > Latency test "Paradex rules" > Run (Face ID).`;
}
// Any claim the exchange contradicted: one WARNING (the guide must be corrected).
export function rulesWarning(r) {
  const bad = (r?.checks || []).filter((c) => c.verdict === 'contradicted');
  return bad.length ? `PARADEX RULES: ${bad.length} rule(s) did not hold in the live test: ${bad.map((c) => `#${c.n} ${c.claim.slice(0, 70)} (seen: ${String(c.seen).slice(0, 80)})`).join('; ')}. Our rules guide needs correcting before we rely on it.` : null;
}

// The answer (Telegram, and the R2 look-up file).
export function describeRulesTest(r) {
  if (r.refused) return `Paradex rules test refused: ${r.refused}`;
  const mark = { confirmed: 'CONFIRMED', contradicted: 'CONTRADICTED', unclear: 'unclear' };
  const lines = [`Paradex rules test (real orders): ${r.orders} orders; checks 1-12: BUY ${r.size} @ ${r.price} (10% below the bid, cannot fill)${r.fillPart ? '; checks 13+: tiny orders at the touch, filled by real traders and closed at once' : ''}${r.account ? `; Retail orders on the ${r.account}` : ''}`];
  const n = (v) => r.checks.filter((c) => c.verdict === v).length;
  lines.push(`${n('confirmed')} confirmed, ${n('contradicted')} contradicted, ${n('unclear')} unclear`, '');
  for (const c of r.checks) {
    lines.push(`${c.n}. ${mark[c.verdict] || c.verdict}: ${c.claim} (${c.source})`);
    lines.push(`   expected: ${c.expect}`);
    lines.push(`   seen:     ${c.seen}`);
  }
  const info = (r.events || []).filter((e) => e.note).map((e) => `Also seen: ${e.note}.`);
  if (info.length) lines.push('', ...info);
  lines.push('', 'Timings are read back over REST every ~20 ms (about +-10 ms). Our order signing (~4 ms) is not included.');
  if (r.errors.length) lines.push(`Errors: ${r.errors.join('; ')}`);
  lines.push(r.leftOpen.length ? `STILL OPEN: ${r.leftOpen.join(', ')}. Run /killall.` : 'All test orders are cancelled and confirmed closed.');
  if (r.fillPart && !r.fillPart.skipped) lines.push(r.fillPart.flat ? 'Fill part: the account is flat again.' : 'Fill part: A POSITION IS STILL OPEN. Use Flatten in the app (Face ID).');
  return lines.join('\n');
}
