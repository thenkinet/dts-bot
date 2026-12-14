// Disaster stop: every open position carries ONE reduce-only STOP_MARKET order resting at Paradex,
// DISASTER_STOP_BPS (default 500 = 5%) beyond the position's average entry price. Paradex triggers it
// on the mark price, so it protects the position even if the bot, Cloudflare or the phone are down.
//
// syncDisasterStop() makes the exchange match that rule and is safe to call any time:
//   - no position          -> cancel our stops
//   - right stop in place  -> nothing
//   - otherwise            -> place the new stop FIRST, then cancel the old ones (never unprotected)
// Our stops are recognised by type STOP_MARKET, the REDUCE_ONLY flag and a client id starting dts-stop-.
import { floorToTick, ceilToTick, floorToStep, toInt8, fromInt8 } from './paradex-client.js';
import { signedPosition } from './executor.js';

export const DEFAULT_STOP_BPS = 500;
const rows = (r) => (Array.isArray(r) ? r : r?.results || []);
const abs = (n) => (n < 0n ? -n : n);

// Trigger for a position: below the entry for a long (rounded down, further away), above it for a short.
export function stopTrigger(isLong, entry, bps, tick) {
  const k = bps / 10_000;
  return isLong ? floorToTick(Number(entry) * (1 - k), tick) : ceilToTick(Number(entry) * (1 + k), tick);
}

export const isOurStop = (o, market) => o.market === market && o.type === 'STOP_MARKET'
  && (o.flags || []).includes('REDUCE_ONLY') && String(o.client_id || '').startsWith('dts-stop-')
  && o.status !== 'CLOSED';

export async function syncDisasterStop(px, market, { bps = DEFAULT_STOP_BPS, now = Date.now } = {}) {
  const spec = await px.market(market);
  const tick = spec.price_tick_size, step = spec.order_size_increment;
  const positions = await px.positions();
  const pos = signedPosition(positions, market);
  const stops = rows(await px.openOrders(market)).filter((o) => isOurStop(o, market));

  if (abs(pos) < toInt8(step)) {
    for (const o of stops) await px.cancelOrder(o.id);
    return { action: stops.length ? 'cancelled' : 'none', cancelled: stops.length };
  }

  const isLong = pos > 0n;
  const p = rows(positions).find((r) => r.market === market && (!r.status || r.status === 'OPEN')) || {};
  let entry = Number(p.average_entry_price || p.avg_entry_price || 0);
  if (!(entry > 0)) { const b = await px.bestPrices(market); entry = Number(isLong ? b.bid : b.ask) || Number(b.bid || b.ask); }
  if (!(entry > 0)) throw new Error('disaster stop: no entry price and an empty book');

  const side = isLong ? 'SELL' : 'BUY';
  const size = floorToStep(fromInt8(abs(pos)), step);
  const trigger = stopTrigger(isLong, entry, bps, tick);
  const same = stops.find((o) => o.side === side && toInt8(o.size) === toInt8(size)
    && Math.abs(Number(o.trigger_price) - Number(trigger)) <= Number(tick));
  if (same && stops.length === 1) return { action: 'kept', side, size, trigger, id: same.id };

  const r = await px.placeOrder({
    market, side, type: 'STOP_MARKET', size, triggerPrice: trigger, instruction: 'GTC',
    flags: ['REDUCE_ONLY'], clientId: `dts-stop-${now()}`,
  });
  for (const o of stops) await px.cancelOrder(o.id);
  return { action: 'placed', side, size, trigger, entry: String(entry), id: r.id, replaced: stops.length };
}

export const describeStop = (s) => (s.action === 'none' ? 'Disaster stop: none needed (no position).'
  : s.action === 'cancelled' ? `Disaster stop: ${s.cancelled} cancelled (no position).`
  : `Disaster stop ${s.action}: ${s.side} ${s.size} if the mark price ${s.side === 'SELL' ? 'falls to' : 'rises to'} ${s.trigger}.`);

// PR #212 (Thierry, 14 Dec 2026): one failed check is not an emergency. On 14 Dec at 04:32 UTC, the first minute after
// Paradex maintenance, "GET /positions" answered HTTP 500 once; the bot was paused and flat, yet a CRITICAL went
// out, repeated 3 times in the app and ended on the Telegram backup. Now the minute check raises CRITICAL only
// after STOP_FAIL_RUNS failures in a row (about 3 min); a single Paradex hiccup is only logged. Once it works
// again after a CRITICAL, an INFO says so, and the next failure can alert again (before, an identical error
// text was never alerted twice).
export const STOP_FAIL_RUNS = 3;
// w: the watch state kept between minutes ({} to start). err: the error of this minute's check, or null if it
// worked. Returns { level, text } to alert, or null.
export function stopCheckAlert(w, err) {
  if (!err) {
    const was = w.alerted;
    w.fails = 0; w.alerted = false; w.msg = null;
    return was ? { level: 'info', text: 'RECONCILE: disaster stop check works again (Paradex answers).' } : null;
  }
  w.fails = (w.fails || 0) + 1; w.msg = String(err?.message || err).slice(0, 200);
  if (w.fails < STOP_FAIL_RUNS || w.alerted) return null;
  w.alerted = true;
  return { level: 'critical', text: `RECONCILE: DISASTER STOP FAILED ${w.fails} checks in a row (about ${w.fails} min): ${w.msg}` };
}

// PR #202: cancelling while KEEPING the stop losses.
// Paradex changed "cancel all orders in one market" on 9 Dec 2026 (changelog v1.175.2): it now also cancels
// untriggered stop and TP/SL orders and orders still in the speed bump. Calling it on a kill would wipe the
// disaster stop and leave any open position with no protection if the connection then dropped. Rule (Thierry,
// 10 Dec): cancel first, then close; a position is never left without a stop. So the kill switch cancels
// orders ONE BY ONE and keeps every protective order: a reduce-only order with a trigger (stop or take-profit).
// Exchange cancel-all is only the last resort, when single cancels fail, and the disaster stop goes back at once.
export const TRIGGER_TYPES = ['STOP_MARKET', 'STOP_LIMIT', 'STOP_LOSS_MARKET', 'STOP_LOSS_LIMIT', 'TAKE_PROFIT_MARKET', 'TAKE_PROFIT_LIMIT'];
const DONE = ['CLOSED', 'CANCELED', 'CANCELLED'];
// A protective order can only shrink a position: a trigger type AND the REDUCE_ONLY flag. A trigger order
// WITHOUT reduce-only could open or grow a position, so a kill cancels it like any other order.
export const isProtective = (o) => TRIGGER_TYPES.includes(o?.type) && (o.flags || []).includes('REDUCE_ONLY');
const isLive = (o) => o && !DONE.includes(o.status);

// px: a Paradex client. market: one market, or none = every market (the kill switch's scope).
// Returns { cancelled, failed, left, kept, fallback, protection }; protection is the disaster stop's state
// (describeStop text) after the cancels, re-checked or re-placed for env.MARKET (stopMarket).
export async function cancelKeepingStops(px, { market, stopMarket, bps = DEFAULT_STOP_BPS, tries = 3,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const out = { cancelled: 0, failed: 0, left: 0, kept: 0, fallback: false, protection: null };
  const read = async () => rows(await px.openOrders(market)).filter(isLive);
  let open = await read();
  for (let i = 0; i < tries; i++) {
    const todo = open.filter((o) => !isProtective(o));
    if (!todo.length) break;
    // In parallel: the kill must be quick (Pro limit 800/s; at most 150 open orders per market).
    const res = await Promise.allSettled(todo.map((o) => px.cancelOrder(o.id)));
    for (const r of res) r.status === 'fulfilled' ? out.cancelled++ : out.failed++;
    await wait(1000);
    open = await read();
  }
  out.left = open.filter((o) => !isProtective(o)).length;
  out.kept = open.filter(isProtective).length;
  if (out.left > 0) {
    // Single cancels did not work: the kill must still kill. Exchange cancel-all (it also removes the stops),
    // then the disaster stop goes straight back below.
    out.fallback = true;
    try { await px.cancelAll(market); } catch { /* reported through `left` */ }
    await wait(1000);
    open = await read();
    out.left = open.filter((o) => !isProtective(o)).length;
    out.kept = open.filter(isProtective).length;
  }
  // Always: the position must carry its disaster stop (kept -> nothing sent; missing -> placed now).
  try { out.protection = describeStop(await syncDisasterStop(px, stopMarket || market, { bps })); }
  catch (e) { out.protection = `DISASTER STOP FAILED: ${String(e?.message || e).slice(0, 200)}`; }
  return out;
}
