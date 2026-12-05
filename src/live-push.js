// live-push.js: the dashboard's live push (PR #66). READ-ONLY.
//
// The chart page opens one WebSocket to the engine (through the Worker, after Telegram sign-in) and gets,
// every 250 ms (4 times a second, Thierry's choice), the newest 100 ms row (Paradex best bid/ask, fair
// price, Binance perp), the paper quotes, position and PnL, the paper orders resting now, and the paper
// orders and fills that ended since the last push. Nothing comes back from the page: messages it sends are
// ignored. Polling stays as the fallback when the push drops.
import { SNAPSHOT_COLS } from './feed.js';
import { quoteRow, orderRow } from './dashboard.js';

export const PUSH_MS = 250;
export const PUSH_MAX_CLIENTS = 4;
const IX = Object.fromEntries(['t', 'bid', 'ask', 'fair', 'perpUsd', 'lastTrade'].map((c) => [c, SNAPSHOT_COLS.indexOf(c)]));

export class LivePush {
  // source(): { obs, maker, rec } now (the engine can restart them). rec (PR #94): where that maker's orders and
  // fills are recorded (the Observer for the main book, obs.book('rpi') for Pro + RPI); default obs. timers: for tests.
  // PR #128: the default timers are wrapped. Kept as properties and called as this.si(...), Cloudflare's setInterval refuses
  // to run ("Illegal invocation", the PR #24 bug), so the first page that connected got an error and fell back to polling.
  constructor(source, { everyMs = PUSH_MS, setInterval: si = (f, ms) => setInterval(f, ms), clearInterval: ci = (id) => clearInterval(id), now = () => Date.now() } = {}) {
    Object.assign(this, { source, everyMs, si, ci, now });
    this.clients = new Set();
    this.timer = null;
    this.orders = []; this.fills = [];
    this.lastRow = null;
    this.hooked = null;
  }

  add(ws) {
    if (this.clients.size >= PUSH_MAX_CLIENTS) { const old = this.clients.values().next().value; this.drop(old); try { old.close(1013, 'too many viewers'); } catch { /* already closed */ } }
    this.clients.add(ws);
    const bye = () => this.drop(ws);
    ws.addEventListener?.('close', bye);
    ws.addEventListener?.('error', bye);
    if (!this.timer) this.timer = this.si(() => this.push(), this.everyMs);
    this.push();
  }

  drop(ws) {
    this.clients.delete(ws);
    if (!this.clients.size && this.timer) { this.ci(this.timer); this.timer = null; this.orders = []; this.fills = []; }
  }

  // The Observer tells us about each ended order and each fill (only kept while someone watches).
  hook(rec) {
    if (this.hooked === rec) return;
    this.hooked = rec;
    rec.onRecord = (kind, row) => {
      if (!this.clients.size) return;
      const list = kind === 'order' ? this.orders : kind === 'fill' ? this.fills : null;
      if (list && list.length < 2000) list.push(row);
    };
  }

  frame(t = this.now()) {
    const { obs, maker, rec } = this.source() || {};
    if (!obs) return null;
    this.hook(rec || obs);
    const rows = obs.rows || [];
    if (rows.length) this.lastRow = rows[rows.length - 1];
    const r = this.lastRow;
    const f = { k: 'p', t, at: r ? r[IX.t] : null, bid: r?.[IX.bid] ?? null, ask: r?.[IX.ask] ?? null, fair: r?.[IX.fair] ?? null, perp: r?.[IX.perpUsd] ?? null, last: r?.[IX.lastTrade] ?? null };   // last: PR #82 (Monitor)
    if (maker) {
      const q = quoteRow(maker, t);
      // PR #82: exit and entry too, so the Monitor moves live
      Object.assign(f, { qBid: q[1], qAsk: q[2], position: q[3], pnl: q[4], exit: q[6] ?? null, entry: q[8] ?? null, centre: maker.last?.quoting ? maker.last.centre.price : null,
        resting: maker.oms.resting().map((o) => orderRow(o, null, -1)) });
    }
    f.orders = this.orders; f.fills = this.fills;
    this.orders = []; this.fills = [];
    return f;
  }

  push() {
    if (!this.clients.size) return;
    let msg;
    try { const f = this.frame(); if (!f) return; msg = JSON.stringify(f); } catch { return; }
    for (const ws of [...this.clients]) { try { ws.send(msg); } catch { this.drop(ws); } }
  }
}

// A short-lived ticket for the WebSocket (a browser cannot add Telegram's sign-in header to it): the Worker
// hands it out with /app/data after checking the sign-in, and checks it on /app/ws. HMAC with a key derived
// from the bot token; valid 5 minutes; tied to the Telegram id, which must still be allowed.
const enc = (s) => new TextEncoder().encode(s);
async function sign(botToken, text) {
  const k0 = await crypto.subtle.importKey('raw', enc(`dts-live-ticket:${botToken}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k0, enc(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export async function makeTicket(botToken, userId, now = Date.now(), ttlMs = 5 * 60_000) {
  const exp = now + ttlMs;
  return `${userId}.${exp}.${await sign(botToken, `${userId}.${exp}`)}`;
}
export async function checkTicket(botToken, ticket, { allowedIds = [], now = Date.now() } = {}) {
  if (!botToken || typeof ticket !== 'string' || ticket.length > 200) return false;
  const [id, exp, sig] = ticket.split('.');
  if (!id || !(Number(exp) > now) || !/^[0-9a-f]{64}$/.test(sig || '')) return false;
  if (!allowedIds.map(String).includes(id)) return false;
  const want = await sign(botToken, `${id}.${exp}`);
  let d = 0;
  for (let i = 0; i < 64; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return d === 0;
}
