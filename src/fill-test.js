// fill-test.js (PR #199, Thierry 9 Dec): the FILL part of the Paradex rules test. The rules test (rules-test.js)
// places orders that cannot fill; this part lets one tiny order of each kind fill against a REAL trader, so the fees
// Paradex actually charges (and its fill flags) can be read back. Same safety: run only by Thierry from the DTS app
// (Face ID), never by itself, never by Claude.
//
// For each kind of order, one after the other:
//   Pro maker (post-only, Pro login)      -> closed with a Pro IOC     (Pro taker fee; FastFills if it hits a Retail order)
//   RPI maker (RPI, Pro login)            -> closed with a Retail IOC  (Retail taker fee: 0)
//   Retail maker (post-only, Retail login) -> closed with a Pro IOC     (Pro taker fee; FastFills if it hits a Retail order)
// one BUY at the best bid and one SELL at the best ask, at the minimum size (~$10), at the same time. We wait up to
// FILL_WAIT_MS for one of them to be hit by someone else (never by us: one order at a time per side, our own two
// orders cannot meet). The moment one is hit: cancel the other side, close the position at once (reduce-only),
// check it is flat. Then the next kind. At the end, every fill is read back from GET /fills: fee, liquidity, flags.
//
// Limits: only starts on a FLAT account; one minimum-size position at most (far under MAX_POSITION); at most
// FILL_MAX_ORDERS orders in all; a halt stops it (orders cancelled, any position closed: both only reduce risk).
import { floorToTick, ceilToTick, floorToStep } from './paradex-client.js';
import { paradexPosition } from './ledger.js';

export const FILL_WAIT_MS = 240_000;     // per kind: wait up to 4 minutes for a real trader
export const FILL_REQUOTE_MS = 15_000;   // re-join the touch at most every 15 s if it moved (a Retail re-join = 1 budget unit)
export const FILL_MAX_QUOTES = 6;        // PR #201: at most 6 (re-)quotes per kind (12 maker orders); after that the orders stay put
export const FILL_MAX_CLOSES = 9;        // PR #201: closing orders have their OWN cap (3 tries x 3 kinds): makers can never use it up
export const FILL_MAX_ORDERS = 3 * 2 * FILL_MAX_QUOTES + FILL_MAX_CLOSES;   // 45: all orders of the fill part
export const PRO_TAKER_BP = 4.5;         // Thierry 6 Dec: our Pro taker fee
export const PRO_MAKER_BP = 0.5;         // docs: Pro maker, flat, all perp maker orders
export const FASTFILL_OFF = 0.3;         // docs: FastFills = 30% off the Pro taker fee against a resting Retail order
const CLOSE_CAP_BP = 30;                 // a closing IOC may trade up to 30 bp through the touch (min size: cents)
const BP_TOL = 0.05;

const num = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const feeOf = (x) => (x && typeof x === 'object' ? x.fee ?? null : x ?? null);
const flagsOf = (f) => (Array.isArray(f?.flags) ? f.flags.map((x) => String(x).toLowerCase()) : []);
export const feeBp = (f) => {
  const fee = num(f?.fee), px = num(f?.price), sz = num(f?.size);
  return fee == null || !px || !sz ? null : Math.round((fee / (px * sz)) * 1e4 * 1000) / 1000;
};

// px: Retail client, pro: Pro client (main account). size: the minimum order size. fee: the market's fee_config.
// checkNo: the first check number to use. Returns { checks, events, errors, leftOpen, orders, flat }.
export async function runFillTest({ px, pro, market, size, tick, step, fee = {}, stop = async () => null, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 300, waitMs = FILL_WAIT_MS, requoteMs = FILL_REQUOTE_MS, checkNo = 13 }) {
  const events = [], errors = [], checks = [];
  const open = new Map();                 // id -> client
  let sent = 0, seq = 0;
  // PR #201 (9 Dec 17:41 run: 8 Retail re-quotes used up the shared cap of 30 and the close was refused, leaving a
  // short open): makers and closes are counted apart, so a close is never refused because of re-quotes.
  let closesSent = 0;
  const budget = (k) => { sent += k; };
  const closeBudget = () => { if (closesSent + 1 > FILL_MAX_CLOSES) throw new Error(`fill-test close cap ${FILL_MAX_CLOSES} reached`); closesSent++; sent++; };
  const cid = (k) => `dts-fill-${now()}-${++seq}-${k}`;
  const t0 = now();

  const position = async () => paradexPosition(await pro.positions(), market)?.size ?? 0;
  const startPos = await position();
  if (Math.abs(startPos) > 1e-12) {
    errors.push(`the account is not flat (${startPos} ${market}): fill part skipped`);
    return { checks, events, errors, leftOpen: [], orders: 0, flat: false, skipped: true };
  }

  const cancelQuiet = async (c, id) => {
    try { await c.cancelOrder(id); } catch { /* already closed or filled */ }
  };
  const filledOf = (o) => {
    const rem = num(o?.remaining_size), sz = num(o?.size);
    return rem != null && sz != null ? Math.max(0, sz - rem) : 0;
  };

  // Close whatever position there is, reduce-only: first the planned way, then a Pro IOC, then a wider Pro IOC.
  // (No MARKET orders: an aggressive IOC limit does the same job with a price cap, and is the order type we know.)
  const closePosition = async (how) => {
    const closes = [];
    const ways = [[how, CLOSE_CAP_BP], ['pro-ioc', CLOSE_CAP_BP], ['pro-ioc', 3 * CLOSE_CAP_BP]];
    for (const [way, cap] of ways) {
      const pos = await position();
      if (Math.abs(pos) < 1e-12) break;
      const side = pos > 0 ? 'SELL' : 'BUY';
      const sz = floorToStep(String(Math.abs(pos)), step);
      const c = way === 'retail-ioc' ? px : pro;
      const top = await c.bestPrices(market);
      const touch = num(side === 'SELL' ? top.bid : top.ask);
      if (!touch) { errors.push(`close: no ${side === 'SELL' ? 'bids' : 'asks'} in the book`); continue; }
      const p = side === 'SELL' ? ceilToTick((touch * (1 - cap / 1e4)).toFixed(8), tick) : floorToTick((touch * (1 + cap / 1e4)).toFixed(8), tick);
      closeBudget();
      const s0 = now();
      try {
        const r = await c.placeOrder({ market, side, type: 'LIMIT', size: sz, price: p, instruction: 'IOC', flags: ['REDUCE_ONLY'], clientId: cid('close') });
        closes.push({ way, id: r.id, side, size: sz, price: p, ackMs: now() - s0, flags: r.flags || [] });
      } catch (e) { errors.push(`close (${way}): ${String(e.message || e).slice(0, 100)}`); }
      await sleep(way === 'retail-ioc' ? 900 : 400);     // a Retail IOC waits out the 300 ms bump
    }
    return closes;
  };

  const kinds = [
    { key: 'pro', label: 'Pro maker (post-only, Pro login)', c: pro, instruction: 'POST_ONLY', view: pro, close: 'pro-ioc' },
    { key: 'rpi', label: 'RPI maker (Pro login)', c: pro, instruction: 'RPI', view: px, close: 'retail-ioc' },
    { key: 'retail', label: 'Retail maker (post-only, Retail login)', c: px, instruction: 'POST_ONLY', view: pro, close: 'pro-ioc' },
  ];
  const results = {};

  for (const k of kinds) {
    const why = await stop();
    if (why) { errors.push(`stopped before "${k.label}": ${why}`); break; }
    const res = results[k.key] = { label: k.label, quotes: 0, hit: null, closes: [] };
    let bid = null, ask = null, placedAt = 0, qb = null, qa = null;
    const end = now() + waitMs;
    try {
      while (now() < end && !res.hit) {
        if (await stop()) { errors.push(`${k.key}: stopped while waiting (halt)`); break; }
        // (Re-)join the touch: both sides in one batch (Retail: one budget unit).
        const top = await k.view.bestPrices(market);
        const b = num(top.bid), a = num(top.ask);
        const moved = !bid || !ask || String(b) !== String(qb) || String(a) !== String(qa);
        if (b && a && moved && res.quotes < FILL_MAX_QUOTES && now() - placedAt >= (bid ? requoteMs : 0)) {
          if (bid || ask) {
            for (const id of [bid, ask]) if (id) await cancelQuiet(k.c, id);
            // A cancelled order may still have been hit just before: look before placing new ones.
            const [ob, oa] = await Promise.all([bid ? k.c.getOrder(bid).catch(() => null) : null, ask ? k.c.getOrder(ask).catch(() => null) : null]);
            const fb = filledOf(ob), fa = filledOf(oa);
            if (fb || fa) { res.hit = { side: fb ? 'BUY' : 'SELL', id: fb ? bid : ask, at: now(), filled: fb || fa }; break; }
            open.delete(bid); open.delete(ask);
          }
          budget(2);
          const mk = (side, p) => ({ market, side, type: 'LIMIT', size, price: String(p), instruction: k.instruction, clientId: cid(k.key) });
          const r = await k.c.placeBatch([mk('BUY', b), mk('SELL', a)]);
          const ids = (r?.orders || []).map((o) => o?.id ?? null);
          bid = ids[0] || null; ask = ids[1] || null;
          for (const id of [bid, ask]) if (id) open.set(id, k.c);
          qb = b; qa = a; placedAt = now(); res.quotes++;
          events.push({ step: `fill ${k.key} quote`, bid: b, ask: a, ids, errors: r?.errors || [], flags: (r?.orders || []).map((o) => o?.flags || []) });
          if (!bid && !ask) { errors.push(`${k.key}: both orders refused ${JSON.stringify(r?.errors || []).slice(0, 120)}`); await sleep(2000); continue; }
        }
        await sleep(pollMs);
        const [ob, oa] = await Promise.all([bid ? k.c.getOrder(bid).catch(() => null) : null, ask ? k.c.getOrder(ask).catch(() => null) : null]);
        const fb = filledOf(ob), fa = filledOf(oa);
        if (fb || fa) res.hit = { side: fb ? 'BUY' : 'SELL', id: fb ? bid : ask, at: now(), filled: fb || fa };
        // An order closed without a fill (e.g. post-only refused after the bump): forget it, re-join next round.
        if (!fb && ob?.status === 'CLOSED') { open.delete(bid); bid = null; }
        if (!fa && oa?.status === 'CLOSED') { open.delete(ask); ask = null; }
      }
    } catch (e) { errors.push(`${k.key}: ${String(e.message || e).slice(0, 140)}`); }
    // Hit, timed out or stopped: cancel both, then close any position.
    for (const id of [bid, ask]) if (id) await cancelQuiet(k.c, id);
    await sleep(k.c === px ? 400 : 150);
    for (const id of [bid, ask]) if (id) open.delete(id);
    try { res.closes = await closePosition(k.close); } catch (e) { errors.push(`${k.key} close: ${String(e.message || e).slice(0, 120)}`); }
    events.push({ step: `fill ${k.key}`, hit: res.hit, quotes: res.quotes, closes: res.closes, waitedMs: res.hit ? res.hit.at - placedAt : null });
    // Never start the next kind with a position on.
    let left = null;
    try { left = await position(); } catch (e) { errors.push(`position read: ${String(e.message || e).slice(0, 80)}`); }
    if (left == null || Math.abs(left) > 1e-12) { errors.push(`${k.key}: not flat after the close (${left ?? 'unknown'}): fill part stopped`); break; }
  }

  // Leftovers (should be none), then flat?
  for (const [id, c] of open) await cancelQuiet(c, id);
  let flat = false;
  try { flat = Math.abs(await position()) < 1e-12; } catch (e) { errors.push(`position read: ${String(e.message || e).slice(0, 80)}`); }
  if (!flat) { try { await closePosition('pro-ioc'); flat = Math.abs(await position()) < 1e-12; } catch { /* reported below */ } }

  // Every fill of this part, read back from Paradex: fee, liquidity, flags.
  await sleep(1500);
  const fills = [];
  for (const c of new Set([pro, px])) {
    try {
      const r = await c.fills(market, t0 - 1000);
      for (const f of r?.results || []) if (!fills.some((x) => x.id === f.id)) fills.push(f);
    } catch (e) { errors.push(`fills read: ${String(e.message || e).slice(0, 80)}`); }
  }
  const byOrder = (id) => fills.filter((f) => String(f.order_id) === String(id));
  const show = (f) => `${f.side} ${f.size} @ ${f.price} ${f.liquidity}, fee ${f.fee} ${f.fee_currency || ''} = ${feeBp(f)} bp${flagsOf(f).length ? `, flags [${flagsOf(f).join(', ')}]` : ''}`;
  events.push({ step: 'fills', fills: fills.map((f) => ({ id: f.id, order_id: f.order_id, side: f.side, size: f.size, price: f.price, liquidity: f.liquidity, fee: f.fee, bp: feeBp(f), flags: flagsOf(f), fill_type: f.fill_type })) });

  let n = checkNo;
  const check = (claim, source, expect, seen, verdict) => checks.push({ n: n++, claim, source, expect, seen, verdict });
  const near = (a, b) => a != null && Math.abs(a - b) <= BP_TOL;
  const makerFill = (k) => (results[k]?.hit ? byOrder(results[k].hit.id).filter((f) => String(f.liquidity).toUpperCase() === 'MAKER') : []);
  const noFill = (k) => (results[k] ? `no trader hit our orders within ${Math.round(waitMs / 60000)} min (${results[k].quotes} quote${results[k].quotes === 1 ? '' : 's'})` : 'not reached');

  // Maker fees.
  const rpiPub = num(feeOf(fee.rpi_fee?.maker_fee));
  const makerChecks = [
    ['pro', `Pro maker fee = ${PRO_MAKER_BP} bp (flat, all perp maker orders)`, 'docs', PRO_MAKER_BP],
    ['rpi', `RPI maker fee = the published fee_config.rpi_fee.maker_fee (${rpiPub == null ? '?' : `${rpiPub * 1e4} bp`}; our paper books assume 0.5 bp)`, 'support 9 Dec', rpiPub == null ? null : rpiPub * 1e4],
    ['retail', 'Retail maker fee = 0', 'docs', 0],
  ];
  for (const [k, claim, source, want] of makerChecks) {
    const fs = makerFill(k);
    check(claim, source, want == null ? 'a fee we can read' : `${want} bp on our maker fill`,
      fs.length ? fs.map(show).join('; ') : noFill(k),
      !fs.length || want == null ? 'unclear' : fs.every((f) => near(feeBp(f), want)) ? 'confirmed' : 'contradicted');
  }
  // Taker fees on the closes.
  const takerFills = (way) => Object.values(results).flatMap((r) => r.closes.filter((c) => c.way === way)).flatMap((c) => byOrder(c.id));
  const retailTaker = takerFills('retail-ioc');
  check('Retail taker fee = 0 (our Retail IOC that closed the RPI fill)', 'docs', '0 bp',
    retailTaker.length ? retailTaker.map(show).join('; ') : 'no Retail IOC close filled',
    !retailTaker.length ? 'unclear' : retailTaker.every((f) => near(feeBp(f), 0)) ? 'confirmed' : 'contradicted');
  const proTaker = takerFills('pro-ioc');
  const wantPro = (f) => (flagsOf(f).includes('fastfill') ? PRO_TAKER_BP * (1 - FASTFILL_OFF) : PRO_TAKER_BP);
  check(`Pro taker fee = ${PRO_TAKER_BP} bp (${(PRO_TAKER_BP * (1 - FASTFILL_OFF)).toFixed(2)} bp on a FastFill)`, 'Thierry 6 Dec + docs', `${PRO_TAKER_BP} bp, or 30% less with the fastfill flag`,
    proTaker.length ? proTaker.map(show).join('; ') : 'no Pro close filled',
    !proTaker.length ? 'unclear' : proTaker.every((f) => near(feeBp(f), wantPro(f))) ? 'confirmed' : 'contradicted');
  const ff = proTaker.filter((f) => flagsOf(f).includes('fastfill'));
  check('FastFills still exist: a Pro taker fill against a resting Retail order carries the fastfill flag, 30% off', 'docs (Thierry thought it was removed)',
    'fastfill flag on a Pro taker fill', ff.length ? ff.map(show).join('; ') : `${proTaker.length ? 'our Pro closes did not carry it (they may not have met a Retail order)' : 'no Pro close filled'}`,
    ff.length ? 'confirmed' : 'unclear');

  return { checks, events, errors, leftOpen: [...open.keys()], orders: sent, flat, results };
}
