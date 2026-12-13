// room.js (PR #210): the signals room, step 1 = LISTENING ONLY.
// Design: architecture/dts-signals-inside-our-system.pdf (Thierry, 13 Dec 2026: drop charting platforms, compute signals
// from our own data, in their own Durable Object beside the engine, never inside it).
//
// What it does now:
//   - opens its OWN read-only feeds: Binance perp (a "tap" on the engine's relay: a copy of what the engine's
//     connection already reads, bundled every RELAY_BATCH_MS, no extra Binance connection), Binance spot (light
//     stream, 10 a second), Hyperliquid, Paradex (trades and best bid/ask). Public data only, no key.
//   - counts updates, trades and messages per feed, and how old the data is on arrival;
//   - measures how busy it is (the engine's gauge, busy.js);
//   - once a minute writes its status to the archive: lookups/signals/latest.txt (+ a copy every 10 minutes).
// What it never does: send anything to the engine (that is step 3), hold a key, or place, change or cancel an order.
// It shares no thread with the engine: if it is slow or stuck, the engine does not wait for it.
import { DurableObject } from 'cloudflare:workers';
import { binancePerpSocket, binanceSockets } from '../../src/binance-ws.js';
import { hyperliquidSocket } from '../../src/hyperliquid-ws.js';
import { paradexSocket } from '../../src/paradex-ws.js';
import { BusyGauge } from '../../src/busy.js';
import { VERSION } from '../../src/version.js';
import { FeedStats, describeRoom } from './feed-stats.js';

export const MARKET = 'BTC-USD-PERP';
export const SYMBOL = 'BTCUSDT';
export const WATCH_MS = 1000;
export const STATUS_PREFIX = 'lookups/signals/';
export const COPY_EVERY_MIN = 10;
export const PERP_TAP_SILENT_MS = 90_000;   // the tap carries health notes every 30 s even when quiet

// Pure helper (tested): the next minute boundary + 1 s, so each status covers a whole minute.
export const nextMinute = (t) => Math.floor(t / 60_000) * 60_000 + 61_000;

// Which feed an event belongs to, and whether it is a trade, with the exchange's time. null = not a market event.
export function classify(e) {
  switch (e?.kind) {
    case 'perpBbo': return ['binancePerp', false];
    case 'perpTrade': return ['binancePerp', true];
    case 'bbo': return ['binanceSpot', false];
    case 'trade': return ['binanceSpot', true];
    case 'hlBbo': return ['hyperliquid', false];
    case 'hlTrade': return ['hyperliquid', true];
    default: return null;
  }
}

export class SignalsRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.socks = null;
    this.stats = new FeedStats();
    this.since = null;
    this.where = null;
  }

  on() { return this.env.ROOM !== 'off'; }

  // Called by the Worker's cron every minute (and by the alarm): start if needed, or stop if switched off.
  async kick() {
    if (!this.on()) { this.stop(); await this.ctx.storage.deleteAlarm(); return { room: 'off' }; }
    this.start();
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(nextMinute(Date.now()));
    return { room: 'on', since: this.since, version: VERSION };
  }

  start() {
    if (this.socks) return;
    const now = () => Date.now();
    this.since = now();
    const ev = (e) => {
      if (e?.kind === 'perpRelayHealth') { this.stats.relay = e; return; }
      const c = classify(e);
      if (c) this.stats.event(c[0], e.at, e.exchTs, c[1]);
    };
    const s = {};
    const slot = this.env.PERP_RELAY_SLOT;
    if (this.env.PERP_RELAY && slot && slot !== 'off') {
      const batch = Math.min(Math.max(Number(this.env.RELAY_BATCH_MS) || 250, 50), 1000);
      s.binancePerp = [binancePerpSocket({ relayFetch: (u, i) => this.env.PERP_RELAY.fetch(u, i), slot, symbol: SYMBOL, onEvent: ev,
        extra: `&tap=1&batch=${batch}`, silentMs: PERP_TAP_SILENT_MS })];
    }
    s.binanceSpot = binanceSockets({ symbol: SYMBOL, onEvent: ev, spotBook: 'light' });
    s.hyperliquid = [hyperliquidSocket({ coin: 'BTC', onEvent: ev })];
    s.paradex = [paradexSocket({ market: MARKET, only: [`bbo.${MARKET}`, `trades.${MARKET}`], name: 'paradex (signals)',
      onData: (fam, d, at) => {
        if (fam === 'trades') this.stats.event('paradex', at, Number(d?.created_at) || null, true);
        else if (fam === 'bbo') this.stats.event('paradex', at, Number(d?.last_updated_at) || null, false);
      } })];
    this.socks = s;
    for (const list of Object.values(s)) for (const k of list) k.start();
    this.watchTimer = setInterval(() => { for (const list of Object.values(this.socks || {})) for (const k of list) { try { k.watch(); } catch { /* next second */ } } }, WATCH_MS);
    this.busy = new BusyGauge().start();
    this.locate();
  }

  stop() {
    if (!this.socks) return;
    for (const list of Object.values(this.socks)) for (const k of list) { try { k.stop(); } catch { /* closed */ } }
    clearInterval(this.watchTimer);
    this.busy?.stop();
    this.socks = null;
  }

  async locate() {
    try {
      const t = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })).text();
      this.where = t.split('\n').filter((l) => /^colo=/.test(l)).join(' ') || null;
    } catch { /* unknown */ }
  }

  messages() {
    const out = {};
    for (const [f, list] of Object.entries(this.socks || {})) out[f] = list.reduce((a, k) => a + (k.stats?.messages || 0), 0);
    return out;
  }

  sockets() {
    const out = {};
    for (const [f, list] of Object.entries(this.socks || {})) {
      const bad = list.find((k) => k.state !== 'open') || list[0];
      out[f] = { state: bad.state, drops: list.reduce((a, k) => a + (k.stats?.drops || 0), 0), lastError: bad.stats?.lastError || null };
    }
    return out;
  }

  async alarm() {
    if (!this.on()) { this.stop(); return; }
    this.start();
    const t = Date.now();
    try {
      const row = this.stats.close(Math.floor((t - 1000) / 60_000) * 60_000 - 60_000, this.messages(), this.busy?.status() ?? null);
      const text = describeRoom({ row, hour: this.stats.hour(), since: this.since, version: VERSION, where: this.where, relay: this.stats.relay, sockets: this.sockets(), now: t });
      const bucket = this.env.ARCHIVE;
      if (bucket) {
        const meta = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } };
        const jobs = [bucket.put(`${STATUS_PREFIX}latest.txt`, text, meta),
          bucket.put(`${STATUS_PREFIX}latest.json`, JSON.stringify({ at: t, version: VERSION, since: this.since, where: this.where, row, hour: this.stats.hour(), relay: this.stats.relay }), { httpMetadata: { contentType: 'application/json' } })];
        const d = new Date(t);
        if (d.getUTCMinutes() % COPY_EVERY_MIN === 0) jobs.push(bucket.put(`${STATUS_PREFIX}${d.toISOString().slice(0, 10)}/${d.toISOString().slice(11, 16).replace(':', '')}.txt`, text, meta));
        await Promise.all(jobs);
      }
    } finally {
      await this.ctx.storage.setAlarm(nextMinute(Date.now()));
    }
  }

  // PR #211: where this object runs (Cloudflare's trace: colo=NRT = Tokyo), WITHOUT starting anything. Used by the Worker's
  // one-time location search: candidates that land elsewhere are only asked this and then sleep (free).
  async whereIs() {
    if (!this.where) await this.locate();
    return { where: this.where };
  }

  // PR #211: the old room after the move: closes its feeds, no more alarms, forgets its storage. Safe to call twice.
  async retire() {
    this.stop();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll?.();
    return { retired: true };
  }

  // A tiny status for the Worker (no public address; for tests and future app use).
  async status() {
    return { room: this.on() ? 'on' : 'off', version: VERSION, since: this.since, where: this.where, sockets: this.sockets(), hour: this.stats.hour() };
  }
}
