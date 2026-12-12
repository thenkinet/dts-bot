// guardian.js (PR #175, resilience): when the engine goes silent, something OUTSIDE it takes our quotes off Paradex.
//
// 7 Dec 2026 the engine was silent 34 min (5 Dec: 45 min) (PR #183: stuck at ~100% CPU in its own code, not a Cloudflare hang as first thought). While live, its resting
// quotes would have stayed on the book with nobody watching them. The CRO object (cro-do.js), which already lives
// apart from the engine and hears from it every 30 s, runs this after GUARD_SILENT_MS without a report:
//   1. the pause flag is set first (nothing may trade until Thierry's /resume),
//   2. our open LIMIT orders on the market are cancelled one by one; STOP / TAKE-PROFIT orders are NEVER touched:
//      the stop losses on the exchange are the last resort and stay in place at all times (Thierry's rule),
//   3. the disaster stop is checked and re-placed if a position has none (disaster.js syncDisasterStop),
//   4. one CRITICAL alert says what was done.
// Only when the bot was NOT already paused (a paused bot has no live quotes). It uses the kill-switch subkey, like
// /killall. It never adds risk: it only cancels resting limit orders and keeps or restores protection.
//
// Why not Paradex's own "cancel on disconnect" (WebSocket order.cancel_on_disconnect, read 7 Dec)? It is tied to
// one connection and cancels the orders "placed or tracked" on it when it drops: our feed connections reconnect
// several times a day by design, and it is not documented whether it also cancels STOP orders, which would leave a
// position unprotected. Paradex has no order expiry (only GTC / IOC / POST_ONLY / RPI) and no cancel-all-after timer.
import { syncDisasterStop, DEFAULT_STOP_BPS } from './disaster.js';

export const GUARD_SILENT_MS = 60_000;     // two missed 30-s reports
export const GUARD_CHECK_MS = 20_000;      // the CRO's alarm while the engine reports
const rows = (r) => (Array.isArray(r) ? r : r?.results || []);
// Resting orders the guardian may cancel: plain LIMIT orders only (quotes, exits). Anything with a trigger stays.
export const isQuote = (o, market) => o && o.market === market && o.type === 'LIMIT' && !['CLOSED', 'CANCELED', 'CANCELLED'].includes(o.status);

// halt(): sets the pause flag, returns its state. px: a Paradex client (kill-switch subkey).
export async function guardianCancel({ px, market, halt, bps = DEFAULT_STOP_BPS, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const out = { halted: false, cancelled: 0, failed: 0, left: null, protection: null };
  try { out.halted = Boolean((await halt())?.halted); } catch (e) { out.haltError = String(e?.message || e).slice(0, 120); }
  const quotes = rows(await px.openOrders(market)).filter((o) => isQuote(o, market));
  for (const o of quotes) {
    try { await px.cancelOrder(o.id); out.cancelled++; } catch { out.failed++; }
  }
  if (quotes.length) await wait(1000);
  out.left = rows(await px.openOrders(market)).filter((o) => isQuote(o, market)).length;
  try {
    const s = await syncDisasterStop(px, market, { bps });
    out.protection = s.action === 'none' ? 'no position' : s.action === 'kept' ? 'stop in place' : s.action === 'placed' ? 'stop RE-PLACED' : s.action;
  } catch (e) { out.protection = `STOP CHECK FAILED: ${String(e?.message || e).slice(0, 120)}`; }
  return out;
}

// PR #205 (monte review: "start Stopped after a restart and cancel what an earlier run left"). After a restart the
// engine has forgotten the orders it had on Paradex, so the CRO runs the same guardian steps as for a silence:
// pause first, cancel our resting LIMIT orders one by one, keep every stop loss, check the disaster stop. Only when
// the bot was running (a paused bot has no live quotes). A deploy is a restart too: after a merge, a running bot
// waits for Thierry's /resume (app, 2 taps + Face ID).
export function restartText(r, gapMs) {
  const s = Math.round(Math.max(0, gapMs) / 1000);
  return `RESTART GUARD: the engine restarted (a deploy or a Cloudflare restart; ${s} s since its last report), so it no longer knows its orders. `
    + `Pause flag: ${r.halted ? 'SET' : `NOT CONFIRMED${r.haltError ? ` (${r.haltError})` : ''}`}. `
    + `Left-over limit orders cancelled: ${r.cancelled}${r.failed ? `, ${r.failed} failed` : ''}; still open: ${r.left ?? '?'}${r.left ? ' -> /killall or act manually' : ''}. `
    + `Stop losses untouched; disaster stop: ${r.protection}. The bot stays paused until /resume.`;
}

export function guardianText(r, silentMs) {
  const s = Math.round(silentMs / 1000);
  return `GUARDIAN: the engine has been silent ${s} s, so its quotes were taken off Paradex. `
    + `Pause flag: ${r.halted ? 'SET' : `NOT CONFIRMED${r.haltError ? ` (${r.haltError})` : ''}`}. `
    + `Limit orders cancelled: ${r.cancelled}${r.failed ? `, ${r.failed} failed` : ''}; still open: ${r.left ?? '?'}${r.left ? ' -> /killall or act manually' : ''}. `
    + `Stop losses untouched; disaster stop: ${r.protection}. The bot stays paused until /resume.`;
}
