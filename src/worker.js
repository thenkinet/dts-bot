// DTS bot Worker. Routes:
//   GET  /health     liveness, plus which secrets are set (names only, never values)
//   GET  /probe      can Cloudflare reach Paradex and Binance, near the caller and from the engine? No key needed
//   GET  /binance    can Cloudflare receive Binance's live streams (WebSocket), from the engine and near the caller? Read-only, no key
//   GET  /egress     from the engine: which country we are seen from (normal path and Gateway path), does Binance perp answer, other perps. Read-only, no key
//   GET  /setup      one-time page: links Telegram to this bot (asks for the admin token)
//   GET  /check      the Paradex check: tiny orders far from the price, cancelled (header x-admin-token required)
//   (POST /alert, /tick and /signal answer 503 unless WEBHOOKS = "on")
//   POST /alert      relays a TradingView/MMT test alert to Telegram (secret + fresh ts in the body)
//   POST /tick       a charting tool's 1-minute bar-close alert {src?, bar, ts?, price}: delays per tool, for /latency. Never trades.
//   POST /signal     Track A: a directional signal {id, side: long|short|flat, price?, size?} for the Engine
//   GET  /engine     the Engine's state: last report, target, queue (header x-admin-token required)
//   GET  /version    which code is live: the Worker's and the engine's (they differ for up to 5 min after a deploy). No key
//   GET  /feed       H1 live feed: Paradex + Binance spot, fair price, who leads (header x-admin-token; ?json=1). Read-only
//   (Telegram /replay [hours] and /export [hours]: the recorded data, no Terminal; PR #62. Read-only)
//   (Telegram /flow [hours]: Binance order-flow study, Retail trend follower + maker flow alarm, paper only; PR #67)
//   GET  /quotes     step 2 in shadow: what the bot would quote now, with paper fills (header x-admin-token). Never trades
//   GET  /app        the trade dashboard, a Telegram Mini App (page only, no data). Read-only
//   GET  /app/data   its data: prices, paper quotes and fills, side panel (header x-telegram-init-data: Telegram's
//                    signed launch data, owner's Telegram ids only). Read-only. ?view=orders|perf (PR #66)
//   GET  /app/ws     its live push, 4 frames a second (PR #66), WebSocket with a ticket from /app/data. Read-only
//   POST /telegram   Telegram webhook, allowed chat only:
//                    /status, /check, /spread [7d|full] (Paradex health: price vs mark, spread, speed), /latency [7d], /binance (live-feed check), /feed (H1 live prices, who leads), /quotes (step 2 shadow: what it would quote), /version (what is live), /killall (halt + cancel all + verify + re-protect), /flatten (capped reduce-only IOC, needs halt), /resume,
//                    /dashboard (opens the trade dashboard), /latencytest (explains) then /latencytest go [n] (real-order latency test, run only by Thierry; /latencytest retail [go n]: the same with a Retail token, PR #68), /placeprobe (where would a new engine land; read-only), /egress (seen-from country, Binance perp, other perps; read-only)
//                    (allowed chat AND allowed sender ids)
import { DurableObject } from 'cloudflare:workers';
import { Paradex, BASES } from './paradex-client.js';
import { warmPedersen } from './paradex-sign.js';
import { runCheck } from './check.js';
import { executeSignal, signedPosition, DEFAULTS } from './executor.js';
import { toInt8, fromInt8, floorToStep, floorToTick, ceilToTick } from './paradex-client.js';
import { syncDisasterStop, describeStop, DEFAULT_STOP_BPS } from './disaster.js';
import { takeSample, summarise, describeNow, pingParadex, timedClient, timingLine, priceLine, binanceSymbol, SAMPLE_PREFIX, KEEP_MS,
  TICK_PREFIX, ORDER_PREFIX, TG_PREFIX, fromToolPayload, tickDelays, summariseTicks, describeTicks, markGaps, describeMark, shortReport, latencyReport, moduleReport } from './market-watch.js';
import { VERSION } from './version.js';
import { BusyGauge, describeBusy } from './busy.js';
import { listenAll, describeBinance } from './binance-stream.js';
import { Observer, h1Config, describeFeed, placeLabel, describePlaceProbe, restBooks, snapshotsCsv, tradesCsv, H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, h1Key } from './strategy.js';
import { egressProbe, describeEgress } from './egress-probe.js';
import { runLatencyTest, describeLatencyTest, LATENCY_TEST_MAX_CYCLES, RETAIL_TEST_MAX_CYCLES } from './latency-test.js';
import { Maker, marketFromFeed, attachMaker, describeMaker, describeBooks } from './maker.js';
import { quoteConfig } from './quoter.js';
import { PaperOms } from './paper-oms.js';
import { replayStored, replayVariants, describeReplay, QuoteReplay, rowsToEvents, tradesToEvents, chunkText } from './replay-quotes.js';
import { flowStored, makerFlowVariants, describeFlow } from './flow.js';
import { openInterest, describeOi } from './binance-rest.js';
import { notify } from './notify.js';
import { parseHours, window, gzipCsv, fileName, mb, EXPORT_MAX_HOURS, REPLAY_MAX_HOURS, TELEGRAM_FILE_MAX } from './data-jobs.js';
import { LivePush, makeTicket, checkTicket } from './live-push.js';
import { checkInitData, readChart, readBars, readOrders, readPerf, livePanel, backfillSummaries, acctRow, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX, BOOKS, BOOK_LABEL, parseBook, bookStarts, sameStart } from './dashboard.js';
import { DASHBOARD_HTML } from './dashboard-page.js';
import { handleApp, appUser, createEnrolLink, FRESH_MS } from './app/routes.js';
import { randomId } from './app/passkey.js';
import { runArchive, archiveStatus, LAST_RUN_KEY } from './archive/archive.js';
import { SOURCES } from './archive/sources.js';
import { DTS_PREFIXES } from './archive/source-dts.js';
import { BINANCE_LIVE_PREFIXES } from './archive/source-binance-live.js';
export { AppDesk } from './app/desk.js';   // PR #109: the DTS app's own store (passkeys' public keys, setup links)

// ---------- small helpers ----------
const enc = new TextEncoder();
// Constant-time comparison; false when either side is missing or empty.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
// Accepts seconds, milliseconds or an ISO string; returns milliseconds or NaN.
function toMs(ts) {
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  if (typeof ts === 'string' && /^\d+$/.test(ts)) return toMs(Number(ts));
  return Date.parse(ts);
}
const MAX_ALERT_AGE_MS = 30_000;

// ---------- Durable Objects ----------
// One Control object per account: the persistent HALT flag. Any engine must read
// it before EVERY order, and a halted engine places nothing until /resume.
// It lives next to the engine (same ENGINE_REGION hint), so that read is short. A new Control object
// starts HALTED: moving to a new region never lets the bot trade without a /resume.
export class Control extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    // /placeprobe (read-only): where this object was placed and its round trip to Paradex. It writes one
    // marker so the placement sticks if this name is adopted later; no alarm, no flag, no order.
    if (url.pathname === '/placeprobe') return Response.json(await placeProbe(this.ctx.storage, this.env));
    if (!(await this.ctx.storage.get('createdAt'))) {
      await this.ctx.storage.put({ createdAt: Date.now(), halted: { at: Date.now(), by: 'new pause flag (starts paused)' } });
    }
    // Read-only: which Cloudflare data centre this object lives in (it never moves), for /feed.
    if (url.pathname === '/where') return Response.json({ where: await whereAmI() });
    if (url.pathname === '/halt') {
      if (!(await this.ctx.storage.get('halted'))) await this.ctx.storage.put('halted', { at: Date.now(), by: url.searchParams.get('by') || 'telegram' });
      // Every halt request is counted, even when already paused: a running /latencytest stops on it.
      await this.ctx.storage.put('lastHaltAt', Date.now());
    }
    if (url.pathname === '/resume') await this.ctx.storage.delete('halted');
    return Response.json({ halted: (await this.ctx.storage.get('halted')) || null, lastHaltAt: (await this.ctx.storage.get('lastHaltAt')) || 0 });
  }
}
// Track A engine: one per market. Signals are queued by fetch and executed one at a time
// in the alarm handler (alarms never overlap). Latest signal wins: older queued signals are
// skipped, because the strategy only cares about the position it should hold now.
const execConfig = (env) => ({
  market: env.MARKET,
  mode: env.EXEC_MODE || DEFAULTS.mode,
  size: env.ORDER_SIZE || DEFAULTS.size,
  maxPosition: env.MAX_POSITION,
  maxSlippageBps: Number(env.MAX_SLIPPAGE_BPS || DEFAULTS.maxSlippageBps),
  reference: env.PRICE_REFERENCE || 'venue',                  // the cap is set around the Paradex mid
  maxMarkGapBps: Number(env.MAX_MARK_GAP_BPS || 50),          // mid more than 0.5% from mark: don't trade
  takerAttempts: Number(env.TAKER_ATTEMPTS || DEFAULTS.takerAttempts),
  makerWindowMs: Number(env.MAKER_WINDOW_MS || DEFAULTS.makerWindowMs),
  makerReposts: Number(env.MAKER_REPOSTS || DEFAULTS.makerReposts),
  pollMs: DEFAULTS.pollMs,
});
const RECONCILE_MS = 60_000;
const RETRY_MS = 10_000;              // a signal that could not start is retried this soon
const MAX_START_TRIES = 3;
const SIGNAL_HOLD_MAX_MS = 20 * 60_000;   // PR #61: a signal waits at most this long for a Paradex release to end
const SEEN_TTL_MS = 7 * 86_400_000;   // idempotency keys kept 7 days
const stopBps = (env) => Number(env.DISASTER_STOP_BPS || DEFAULT_STOP_BPS);

// Settings the Engine refuses to trade without (review D2, D6).
function missingSettings(env) {
  const miss = [];
  if (!(Number(env.MAX_POSITION) > 0)) miss.push('MAX_POSITION');
  if (!(Number(env.MAX_DAILY_LOSS) > 0)) miss.push('MAX_DAILY_LOSS');
  if (env.PARADEX_ENV === 'prod' && !env.PARADEX_KILL_PRIVATE_KEY) miss.push('PARADEX_KILL_PRIVATE_KEY (required on prod)');
  return miss;
}

export class Engine extends DurableObject {
  // When this copy of the engine started: it restarts on each deploy (up to 5 min later) or eviction.
  bornAt = Date.now();

  // One Paradex client per Engine instance, so its login token is reused (review D8).
  // How long reading the pause flag takes from here, and where both objects live. Read-only: the
  // Control object only answers its state; nothing is set or cleared.
  async controlPing(n = 5) {
    const env = this.env, ms = [];
    for (let i = 0; i < n; i++) {
      const t0 = Date.now();
      try { await controlCall(env, ''); ms.push(Date.now() - t0); } catch { /* counted as missing */ }
    }
    if (!this._where) this._where = placeLabel(await whereAmI());
    if (!this._controlWhere) this._controlWhere = placeLabel((await controlCall(env, '/where').catch(() => null))?.where);
    const s = [...ms].sort((a, b) => a - b);
    return { n: ms.length, median: s.length ? s[Math.floor(s.length / 2)] : null, min: s.length ? s[0] : null, engineWhere: this._where, controlWhere: this._controlWhere };
  }

  // PR #68: a fresh Retail (interactive-token) client for "/latencytest retail go" (see retailParadex).
  pxRetail(sub) { warmPedersen(); return retailParadex(this.env, sub); }

  px() {
    // Fast order signing (PR #56): build the Pedersen tables once, with the client. px() is first used
    // by the minute reconcile after a start, so a real order never waits for this.
    if (!this._px) { warmPedersen(); this._px = paradex(this.env); }
    return this._px;
  }

  // H1: the read-only live feed (strategy.js), started here and kept running while the engine is in
  // memory. The minute alarm restarts it after a deploy or an eviction. It never trades.
  ensureFeed() {
    const cfg = h1Config(this.env);
    if (!cfg.on) { this._busy?.stop(); this._busy = null; this._h1?.stop(); this._h1 = null; this._maker = null; this._makerRpi = null; this._makerNohang = null; this._makerRpiNohang = null; return null; }
    if (this._h1) return this._h1;
    // PR #117: the "engine busy" gauge (busy.js), read-only: how long a message waits while the engine does
    // something else (dashboard, export, archive). Shown in /feed; one log line a minute.
    this._busy ||= new BusyGauge({ onMinute: (r) => console.log(JSON.stringify({ event: 'engine.busy', ...r })) }).start();
    const st = this.ctx.storage, env = this.env;
    const loggedIn = looksSet(env.PARADEX_ACCOUNT) && looksSet(env.PARADEX_PRIVATE_KEY);
    this._h1 = new Observer(cfg, {
      // Binance perp through the dts-probe relay (a private service binding), when it is set up.
      relayFetch: env.PERP_RELAY ? (u, i) => env.PERP_RELAY.fetch(u, i) : null,
      // PR #59: one Telegram message when a feed goes stale, one when it is back (health.js).
      onAlert: (text, level) => alert(env, level, text),   // PR #108: level from health.js / paradex-state.js
      // PR #61: Paradex's system state (public, no key): releases every weekday ~04:30 UTC (paradex-state.js).
      readState: async () => {
        const r = await fetch(`${BASES[env.PARADEX_ENV || 'prod'] || BASES.prod}/system/state`, { headers: { 'User-Agent': 'dts-bot (Cloudflare Workers)' } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!j?.status) throw new Error('no status in answer');
        return j.status;
      },
      // Our own orders and fills need the login token; without keys, public data only.
      getJwt: loggedIn ? async () => { await this.px().ensureLogin(); return this.px().jwt; } : null,
      save: async (entries) => {
        await st.put(entries);
        for (const prefix of [H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.keepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
        // PR #116: Binance trades are kept a shorter time (H1_BINANCE_TRADES_KEEP_HOURS); the archive has them by then.
        for (const prefix of [H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.binanceKeepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
      },
    }).start();
    // Step 2 (PR #60), SHADOW ONLY: the quoting loop on paper orders (paper-oms.js has no network and no
    // keys). It is never given a Paradex client, so it cannot place, change or cancel a real order.
    const qc = quoteConfig(env);
    if (qc.mode === 'shadow') {
      this._maker = new Maker(qc, { market: marketFromFeed(this._h1), oms: new PaperOms({ makerFeeBps: qc.makerFeeBps }),
        log: (e) => console.log(JSON.stringify(e)) });
      attachMaker(this._h1, this._maker);
      // PR #94 (Thierry): a second paper book side by side, "Pro + RPI" (the same quoting plus RPI orders in the
      // Retail book, filled only by RPI trades through their price). Its own position and PnL; paper only, like the
      // first. QUOTE_RPI_BOOK = "off" drops it.
      if (env.QUOTE_RPI_BOOK !== 'off') {
        const rc = quoteConfig({ ...env, QUOTE_RPI: 'on' });
        this._makerRpi = new Maker(rc, { market: marketFromFeed(this._h1), oms: new PaperOms({ makerFeeBps: rc.makerFeeBps, rpiFeeBps: rc.rpiFeeBps }),
          log: (e) => console.log(JSON.stringify({ ...e, book: 'rpi' })) });
        attachMaker(this._h1, this._makerRpi, this._h1.addBook('rpi'));
      } else this._makerRpi = null;
      // PR #100 (Thierry): a third paper book, "No hanging exit": Pro only quoting, but no exit order; positions
      // close only through the skewed ladder (QUOTE_EXIT_MODE none, the /replay row of PR #95). Martingale and the
      // last resort as in the other books. Paper only. QUOTE_NOHANG_BOOK = "off" drops it.
      if (env.QUOTE_NOHANG_BOOK !== 'off') {
        const nc = quoteConfig({ ...env, QUOTE_RPI: 'off', QUOTE_EXIT_MODE: 'none' });
        this._makerNohang = new Maker(nc, { market: marketFromFeed(this._h1), oms: new PaperOms({ makerFeeBps: nc.makerFeeBps }),
          log: (e) => console.log(JSON.stringify({ ...e, book: 'nohang' })) });
        attachMaker(this._h1, this._makerNohang, this._h1.addBook('nohang'));
      } else this._makerNohang = null;
      // PR #107 (Thierry): a fourth paper book, "Pro + RPI, no hanging exit": the Pro + RPI book (RPI ladder in the
      // Retail book, filled only by RPI trades through its price) with no exit order, as the No hanging exit book.
      // Paper only. QUOTE_RPI_NOHANG_BOOK = "off" drops it.
      if (env.QUOTE_RPI_NOHANG_BOOK !== 'off') {
        const rn = quoteConfig({ ...env, QUOTE_RPI: 'on', QUOTE_EXIT_MODE: 'none' });
        this._makerRpiNohang = new Maker(rn, { market: marketFromFeed(this._h1), oms: new PaperOms({ makerFeeBps: rn.makerFeeBps, rpiFeeBps: rn.rpiFeeBps }),
          log: (e) => console.log(JSON.stringify({ ...e, book: 'rpinohang' })) });
        attachMaker(this._h1, this._makerRpiNohang, this._h1.addBook('rpinohang'));
      } else this._makerRpiNohang = null;
    } else { this._maker = null; this._makerRpi = null; this._makerNohang = null; this._makerRpiNohang = null; }
    return this._h1;
  }

  // PR #103: when each running paper book started (its first saved row) and the youngest of them ("same start").
  // Read at most once a minute (3 one-key reads); the start moves only with the 7-day clean-up or a new book.
  async sameStart(now = Date.now()) {
    if (this._same && now - this._sameAt < 60_000) return this._same;
    const books = BOOKS.filter((b) => this.makerFor(b));
    const starts = await bookStarts({ list: (o) => this.ctx.storage.list(o), books });
    this._same = { since: sameStart(starts), starts };
    this._sameAt = now;
    return this._same;
  }
  // PR #100: the paper book's quoting loop by name (pro, rpi, nohang); null when it does not run.
  makerFor(book) { return (book === 'rpi' ? this._makerRpi : book === 'nohang' ? this._makerNohang : book === 'rpinohang' ? this._makerRpiNohang : this._maker) ?? null; }

  async fetch(request) {
    const url = new URL(request.url);
    const st = this.ctx.storage;
    // /placeprobe (read-only): where this object was placed and its round trip to Paradex. It writes one
    // marker so the placement sticks if this name is adopted later; no alarm, no flag, no order.
    if (url.pathname === '/placeprobe') return Response.json(await placeProbe(this.ctx.storage, this.env));
    // /egress (read-only): which country we are seen from, by the normal path and the Gateway path
    // (EGRESS binding), and which perp prices answer. Public data only; it does not start the minute loop.
    if (url.pathname === '/egress') return Response.json(await egressProbe(this.env));
    // Any contact starts the minute loop (reconcile, disaster stop, samples) if it is not running:
    // a new engine starts it at its first /status or /spread, not only at its first signal.
    if (!(await st.getAlarm())) await st.setAlarm(Date.now() + 1000);
    if (url.pathname === '/signal') {
      const sig = await request.json();
      if (await st.get(`seen:${sig.id}`)) return Response.json({ duplicate: true, id: sig.id });
      const queue = (await st.get('queue')) || [];
      queue.push({ ...sig, receivedAt: Date.now() });
      await st.put({ [`seen:${sig.id}`]: Date.now(), queue });   // one atomic write
      await st.setAlarm(Date.now());
      return Response.json({ queued: true, id: sig.id }, { status: 202 });
    }
    if (url.pathname === '/tick') {
      const k = await request.json();
      const engineAt = Date.now();
      const dry = await this.dryRun().catch((e) => ({ stopped: String(e.message || e).slice(0, 120) }));   // the order path, timed
      const pd = await takeSample(this.px(), this.env.MARKET, { binance: false }).then((x) => x.pd).catch(() => null);
      // H1: the live fair price (VAMP) and Binance spot at the same moment, next to the tool's Binance close.
      const h1 = this._h1 ? { fair: this._h1.feed.fair()?.fair ?? null, spot: this._h1.feed.binanceUsd() } : undefined;
      const rec = { t: k.edgeAt, src: k.src, price: k.price, pd, dry, from: k.from, delays: tickDelays({ ...k, engineAt }), h1 };
      await st.put(`${TICK_PREFIX}${String(k.edgeAt).padStart(15, '0')}`, rec);
      const stale = [...(await st.list({ prefix: TICK_PREFIX, end: `${TICK_PREFIX}${String(Date.now() - KEEP_MS).padStart(15, '0')}` })).keys()];
      for (let i = 0; i < stale.length; i += 128) await st.delete(stale.slice(i, i + 128));
      return Response.json({ recorded: true });
    }
    // Saved H1 rows as CSV, for offline analysis: ?hours=1 (at most 2 per call), ?to=<ms> to page back,
    // ?trades=1 for the trades instead of the 100 ms rows. Read-only.
    if (url.pathname === '/h1/export') {
      const hours = Math.min(2, Math.max(0.01, Number(url.searchParams.get('hours') || 1)));
      const to = Number(url.searchParams.get('to')) || Date.now();
      const prefix = url.searchParams.get('trades') ? H1_TRADE_PREFIX : H1_SNAP_PREFIX;
      const got = await st.list({ prefix, start: h1Key(prefix, to - hours * 3_600_000), end: h1Key(prefix, to + 1) });
      const minutes = [...got.values()];
      const csv = prefix === H1_TRADE_PREFIX ? tradesCsv(minutes) : snapshotsCsv(minutes);
      return new Response(csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'x-minutes': String(minutes.length) } });
    }
    // PR #114: the long-term archive's read call (archive/archive.js, run by the Worker's cron). Read-only: the saved
    // minutes of one prefix in [from, to), at most one hour per call. No compressing or uploading happens here.
    if (url.pathname === '/archive/read') {
      const prefix = url.searchParams.get('prefix');
      const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
      if (!DTS_PREFIXES.includes(prefix) && !BINANCE_LIVE_PREFIXES.includes(prefix)) return Response.json({ error: 'prefix not archived' }, { status: 400 });
      if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || to - from > 3_600_000) return Response.json({ error: 'bad window' }, { status: 400 });
      const got = await st.list({ prefix, start: h1Key(prefix, from), end: h1Key(prefix, to) });
      return Response.json([...got.entries()]);
    }
    // The latency test with real orders (latency-test.js). Started ONLY by Thierry's Telegram command
    // "/latencytest go"; never by Claude. It runs in the background and posts its result to Telegram.
    if (url.pathname === '/latencytest' && request.method === 'POST') {
      const env = this.env;
      if (env.LATENCY_TEST !== 'on') return Response.json({ refused: 'LATENCY_TEST is not "on" in wrangler.toml' });
      if (!looksSet(env.PARADEX_ACCOUNT) || !looksSet(env.PARADEX_PRIVATE_KEY)) return Response.json({ refused: 'no Paradex keys' });
      if (this._latencyTest) return Response.json({ refused: 'a latency test is already running' });
      const down = this.paradexBlocking();
      if (down) return Response.json({ refused: `${down} (Paradex release): try again once it is ok` });
      // The test runs whether or not the bot is paused: the pause keeps blocking signals and every other
      // order; only these minimum-size, post-only, far-from-market test orders go through. Any halt request
      // (/killall, the daily-loss stop) sent after it starts stops it before its next order.
      const ctl = await controlCall(env, '');
      const haltSeenAt = ctl.lastHaltAt || 0, paused = Boolean(ctl.halted);
      if ((await st.get('inflight')) || ((await st.get('queue')) || []).length) return Response.json({ refused: 'a signal is being executed' });
      const { cycles, retail } = await request.json().catch(() => ({}));
      const h = this.ensureFeed();
      // PR #68, Retail mode: a separate client logged in with an interactive (Retail) token, on the Retail
      // subaccount when its keys are set (PARADEX_RETAIL_ACCOUNT, PARADEX_RETAIL_PRIVATE_KEY), else on the
      // main account. Our orders feed follows the main account only: on a subaccount, orders are read back.
      const sub = Boolean(retail) && looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY);
      const feedSees = !sub && h?.status().sockets?.[0]?.private;
      const listen = feedSees ? (fn) => h.feed.listenOrders(fn) : null;
      const px = retail ? this.pxRetail(sub) : this.px();
      const retailOpts = retail ? { retail: true, ioc: true, spacingMs: 500, gapMs: 3000, pollMs: 20, account: sub ? 'Retail subaccount' : 'main account' } : {};
      this._latencyTest = runLatencyTest({ px, market: env.MARKET, cycles, listen, maxSize: env.MAX_POSITION, ...retailOpts,
        stop: async () => {
          const c = await controlCall(env, '');
          if ((c.lastHaltAt || 0) > haltSeenAt) return 'a halt (/killall) was sent';
          if (!paused && c.halted) return 'the bot was halted';
          return null;
        } })
        .then((r) => { st.put('latencytest:last', { at: Date.now(), ...r }); return telegram(env, `<pre>${esc(describeLatencyTest(r))}</pre>`, env.TELEGRAM_CHAT_ID, 'HTML'); })
        .catch((e) => alert(env, 'warning', `Latency test FAILED: ${String(e.message || e).slice(0, 200)}. Check open orders (/killall if any).`))
        .finally(() => { this._latencyTest = null; });
      this.ctx.waitUntil(this._latencyTest);
      return Response.json({ started: true, paused, retail: Boolean(retail), sub, cycles: Math.min(retail ? RETAIL_TEST_MAX_CYCLES : LATENCY_TEST_MAX_CYCLES, Math.max(1, Math.floor(Number(cycles) || 5))), feed: Boolean(listen) });
    }
    if (url.pathname === '/feed') {
      const h = this.ensureFeed();
      if (!h) return new Response(describeFeed(null), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const lags = h.leadLag();
      if (url.searchParams.get('json')) {
        const drop = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'curve').map(([k, x]) => [k, drop(x)])) : v);
        const slim = drop(lags);
        return Response.json({ ...h.status(), leadLag: slim, busy: this._busy?.status() ?? null });
      }
      // Both books over REST at the same moment, to check the live binary feed against.
      const cfg = h1Config(this.env);
      const base = BASES[cfg.env] || BASES.prod;
      // The REST check, 5 round trips to Paradex with its clock vs ours, and 5 reads of the pause flag
      // (the Control object, read before every new order), for the latency budget.
      let ctrl = null;
      const [rest] = await Promise.all([
        restBooks({ base, market: cfg.market, depthUsd: cfg.depthUsd }).catch(() => null),
        this.controlPing().then((c) => { ctrl = c; }).catch(() => null),
      ]);
      // The Paradex pings run alone, after the rest: nothing else in flight, so each timing is cleaner
      // (a Worker's clock only moves when a request finishes).
      const ping = await pingParadex(base, { n: 7, fetchFn: (u, i) => fetch(u, i) }).catch(() => null);
      return new Response(`${describeFeed(h.status(), lags, rest, ping, ctrl)}\n\n${describeBusy(this._busy?.status())}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    // PR #62, read-only: the recorded data from Telegram, no Terminal. Both run in the background and answer
    // in the owner's chat; one at a time.
    // PR #67: /flow, the Binance order-flow study (flow.js), the same way: replayed over the saved hours.
    if ((url.pathname === '/replay' || url.pathname === '/export' || url.pathname === '/flow') && request.method === 'POST') {
      const env = this.env, isFlow = url.pathname === '/flow', isReplay = url.pathname === '/replay' || isFlow;
      if (this._dataJob) return Response.json({ refused: 'a /replay, /flow or /export is already running' });
      const { hours: raw, to: dest, id } = await request.json().catch(() => ({}));
      // PR #113: asked from the DTS app: the tables go to the app's results list (AppDesk), not to Telegram.
      const toApp = dest === 'app' && typeof id === 'string' && Boolean(appStore(env));
      if (toApp && !isReplay) return Response.json({ refused: 'in the app, /export is the Download buttons' });
      const hours = parseHours(raw, isReplay ? REPLAY_MAX_HOURS : 2, isReplay ? REPLAY_MAX_HOURS : EXPORT_MAX_HOURS);
      const sendPre = toApp ? (text) => appStore(env).cmdDone(id, text, true) : (text) => telegramPre(env, text);
      if (isReplay) {
        // The replay is heavy (seconds of computing): only while the bot is paused, so it can never slow real quoting.
        const ctl = await controlCall(env, '').catch(() => ({}));
        if (!ctl.halted) return Response.json({ refused: `the bot is not paused: ${url.pathname} runs only while paused` });
      }
      const { from, to } = window(hours);
      const readMinutes = async (kind, a, b) => {
        const prefix = kind === 'trades' ? H1_TRADE_PREFIX : H1_SNAP_PREFIX;
        return [...(await st.list({ prefix, start: h1Key(prefix, a), end: h1Key(prefix, b) })).values()];
      };
      const pause = () => new Promise((r) => setTimeout(r, 0));   // lets the live feed run between slices
      const started = Date.now();
      const job = isFlow
        ? flowStored({ readMinutes, from, to, env, makerVariants: makerFlowVariants(env), QuoteReplay, rowsToEvents, tradesToEvents, pause })
          .then((out) => sendPre(`${describeFlow(out)}\nComputed in ${Math.round((Date.now() - started) / 1000)} s.`))
        : isReplay
        ? replayStored({ readMinutes, from, to, variants: replayVariants(env), pause })
          .then((out) => sendPre(`${describeReplay(out)}\nComputed in ${Math.round((Date.now() - started) / 1000)} s.`))
        : (async () => {
          const sent = [];
          for (const kind of ['rows', 'trades']) {
            const f = await gzipCsv({ kind, readMinutes, from, to, pause });
            if (!f.lines) { sent.push(`${kind}: none saved in that window`); continue; }
            if (f.bytes.length > TELEGRAM_FILE_MAX) { sent.push(`${kind}: ${mb(f.bytes.length)}, too big for Telegram: ask for fewer hours`); continue; }
            const ok = await telegramFile(env, fileName(kind, from, to), f.bytes,
              `${kind === 'rows' ? '100 ms rows' : 'Paradex trades'}: ${f.lines.toLocaleString('en-US')} lines, ${f.minutes} min, ${mb(f.bytes.length)} (gzip CSV)`);
            sent.push(`${kind}: ${ok ? 'sent' : 'Telegram refused the file'}`);
          }
          if (sent.some((x) => !x.endsWith('sent'))) await telegram(env, `Export: ${sent.join('; ')}.`);
        })();
      this._dataJob = job
        .catch((e) => {
          const what = `${isFlow ? 'Flow study' : isReplay ? 'Replay' : 'Export'} FAILED: ${String(e.message || e).slice(0, 200)}`;
          if (toApp) appStore(env).cmdDone(id, what, false).catch(() => {});
          return alert(env, 'warning', what);
        })
        .finally(() => { this._dataJob = null; });
      return Response.json({ started: true, hours });
    }
    // PR #113: the DTS app's Download buttons: one gzip CSV (rows or trades) straight back, no Telegram.
    // One data job at a time, like /export.
    if (url.pathname === '/exportfile') {
      if (this._dataJob) return Response.json({ refused: 'a /replay, /flow or /export is already running' }, { status: 409 });
      const kind = url.searchParams.get('kind') === 'trades' ? 'trades' : 'rows';
      const hours = parseHours(url.searchParams.get('hours'), 2, EXPORT_MAX_HOURS);
      const { from, to } = window(hours);
      const readMinutes = async (k, a, b) => {
        const prefix = k === 'trades' ? H1_TRADE_PREFIX : H1_SNAP_PREFIX;
        return [...(await st.list({ prefix, start: h1Key(prefix, a), end: h1Key(prefix, b) })).values()];
      };
      const job = gzipCsv({ kind, readMinutes, from, to, pause: () => new Promise((r) => setTimeout(r, 0)) });
      this._dataJob = job.catch(() => null).finally(() => { this._dataJob = null; });
      const f = await job;
      if (!f.lines) return Response.json({ refused: `no ${kind} saved in the last ${hours} h` }, { status: 404 });
      return new Response(f.bytes, { headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${fileName(kind, from, to)}"`, 'x-lines': String(f.lines) } });
    }
    if (url.pathname === '/quotes') {
      // Step 2 in shadow (paper orders only): what the bot would quote now. ?json=1 for the raw numbers.
      this.ensureFeed();
      // PR #94: ?book=rpi = the "Pro + RPI" paper book; PR #100: ?book=nohang = "No hanging exit". The text starts
      // with the books side by side.
      const book = parseBook(url.searchParams.get('book'));
      const st = this.makerFor(book)?.status() ?? null;
      if (url.searchParams.get('json')) return Response.json(st);
      const head = describeBooks(BOOKS.map((b) => [BOOK_LABEL[b], this.makerFor(b)?.status() ?? null]));
      return new Response(`${head ? `${head}\n\nDetail: ${BOOK_LABEL[book]} (/quotes, /quotes rpi, /quotes nohang, /quotes rpi nohang for the others)\n` : ''}${describeMaker(st)}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    // Dashboard live push (PR #66), read-only: 4 frames a second to the chart page (live-push.js). Reached only
    // through the Worker's /app/ws, which checks the sign-in ticket first.
    if (url.pathname === '/live') {
      if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
      this.ensureFeed();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.addEventListener('message', () => {});   // the page sends nothing that matters
      // PR #94: one push per paper book (?book=rpi = Pro + RPI, PR #100: ?book=nohang = No hanging exit)
      const book = parseBook(url.searchParams.get('book'));
      this._pushes ||= {};
      this._pushes[book] ||= new LivePush(() => ({ obs: this._h1, maker: this.makerFor(book), rec: this._h1?.book(book) ?? null }));
      this._pushes[book].add(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    // Dashboard (PR #63), read-only: prices, paper quotes and fills between two times, and the side panel.
    if (url.pathname === '/chart') {
      const h = this.ensureFeed();
      const now = Date.now();
      const to = Math.min(now, Number(url.searchParams.get('to')) || now);
      const from = Number(url.searchParams.get('from')) || to - 3_600_000;
      try {
        // PR #66: ?view=orders = every paper order between from and to (at most 2 h); ?view=perf = the tuning screen.
        const view = url.searchParams.get('view');
        // PR #94: ?book=rpi = the "Pro + RPI" paper book, PR #100: ?book=nohang = "No hanging exit"; otherwise
        // "Pro only" (the main one)
        const book = parseBook(url.searchParams.get('book'));
        const mk = this.makerFor(book);
        const rec = h ? h.book(book) : null;
        const live = rec ? rec.unsaved() : null;
        const cfg = mk ? { maxPosition: mk.cfg.maxPosition, lot: mk.cfg.lot } : null;
        // PR #103 (Thierry): ?same=1 = "same start": every view cut to start when the youngest running book started.
        const same = url.searchParams.get('same') === '1' ? await this.sameStart(now) : null;
        const since = same?.since ?? null;
        const panel = async () => ({ ...livePanel(h, mk, now, await this.riskPanel()), book, books: { rpi: Boolean(this._makerRpi), nohang: Boolean(this._makerNohang), rpinohang: Boolean(this._makerRpiNohang) }, same });
        if (view === 'orders') {
          const o = await readOrders({ list: (x) => st.list(x), from, to, live, resting: mk ? mk.oms.resting() : [], now, book, since });
          return Response.json({ ...o, lot: cfg?.lot ?? null });
        }
        if (view === 'perf') {
          const p = await readPerf({ list: (x) => st.list(x), from, to, live, cfg, book, since });
          return Response.json({ ...p, live: await panel() });
        }
        // PR #65: ?tf=1m|15m|1h|4h|1D = candles per timeframe (UTC+1); otherwise the point series.
        if (url.searchParams.get('tf')) {
          const bars = await readBars({ list: (o) => st.list(o), tf: url.searchParams.get('tf'), to, from: url.searchParams.get('from'), live, book, since });
          return Response.json({ ...bars, live: await panel() });
        }
        const chart = await readChart({ list: (o) => st.list(o), snapPrefix: H1_SNAP_PREFIX, from, to, stepMs: url.searchParams.get('step'), live, book, since });
        return Response.json({ ...chart, live: await panel() });
      } catch (e) { return Response.json({ error: String(e.message || e) }, { status: 400 }); }
    }
    if (url.pathname === '/probe') return Response.json(await probeFromHere());
    if (url.pathname === '/binance') return Response.json(await binanceFromHere());
    if (url.pathname === '/latency') {
      const days = url.searchParams.get('range') === '7d' ? 7 : 1;
      const since = `${String(Date.now() - days * 86_400_000).padStart(15, '0')}`;
      const label = days === 7 ? '7d' : '24h';
      const ticks = [...(await st.list({ prefix: TICK_PREFIX, start: `${TICK_PREFIX}${since}` })).values()];
      if (!url.searchParams.get('full')) {
        const tg = [...(await st.list({ prefix: TG_PREFIX, start: `${TG_PREFIX}${since}` })).values()];
        return new Response(moduleReport({ ticks, tg, label }), { headers: { 'content-type': 'text/plain' } });
      }
      const samples = [...(await st.list({ prefix: SAMPLE_PREFIX, start: `${SAMPLE_PREFIX}${since}` })).values()];
      const orders = [...(await st.list({ prefix: ORDER_PREFIX, start: `${ORDER_PREFIX}${since}` })).values()];
      return new Response(latencyReport({ ticks, samples, orders, label }), { headers: { 'content-type': 'text/plain' } });
    }
    if (url.pathname === '/tg') {
      // One Telegram command's timings (side path, not the order path). Kept as long as the ticks.
      const r = await request.json();
      await st.put(`${TG_PREFIX}${String(Date.now()).padStart(15, '0')}`, { inMs: r.inMs, sendMs: r.sendMs });
      const stale = [...(await st.list({ prefix: TG_PREFIX, end: `${TG_PREFIX}${String(Date.now() - KEEP_MS).padStart(15, '0')}` })).keys()];
      for (let i = 0; i < stale.length; i += 128) await st.delete(stale.slice(i, i + 128));
      return Response.json({ recorded: true });
    }
    if (url.pathname === '/market') {
      const days = url.searchParams.get('range') === '7d' ? 7 : 1;
      const text = url.searchParams.get('full') ? await this.marketReport() : await this.shortMarket(days);
      return new Response(text, { headers: { 'content-type': 'text/plain' } });
    }
    if (url.pathname === '/version') return Response.json(versionInfo(this.env, { bornAt: this.bornAt, feedUpMs: this._h1 ? Date.now() - this._h1.startedAt : null }));
    if (url.pathname === '/state') {
      return Response.json({
        target: await st.get('target'), last: await st.get('last'), queue: (await st.get('queue')) || [],
        inflight: (await st.get('inflight')) || null, day: (await st.get('day')) || null,
      });
    }
    return new Response('not found', { status: 404 });
  }

  async alarm() {
    // A retired engine (ENGINE_REGION changed) stops its minute loop and forgets its state, so two
    // engines never manage the same account. Its disaster stops are left to the new engine.
    // Its saved H1 rows stay readable (/h1/export?region=<old>) for H1_KEEP_DAYS, then everything goes.
    if (this.ctx.id.toString() !== engineId(this.env).toString()) {
      const st = this.ctx.storage, keepMs = h1Config(this.env).keepMs;
      this._h1?.stop(); this._h1 = null;
      const retiredAt = await st.get('retiredAt');
      if (retiredAt && Date.now() >= retiredAt + keepMs) {
        console.log(JSON.stringify({ event: 'engine.retired.cleared', id: this.ctx.id.toString() }));
        await st.deleteAlarm();
        await st.deleteAll();
        return;
      }
      if (!retiredAt) {
        console.log(JSON.stringify({ event: 'engine.retired', id: this.ctx.id.toString() }));
        const keep = (k) => [H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX].some((p) => k.startsWith(p));
        const drop = [...(await st.list()).keys()].filter((k) => !keep(k));
        for (let i = 0; i < drop.length; i += 128) await st.delete(drop.slice(i, i + 128));
        await st.put('retiredAt', Date.now());
      }
      await st.setAlarm((retiredAt || Date.now()) + keepMs + 60_000);
      return;
    }
    try { this.ensureFeed(); } catch (e) { console.log(JSON.stringify({ event: 'h1.start_failed', error: String(e.message || e) })); }
    // Dashboard (PR #63): minutes saved before it get their one-row summary, 20 minutes of history per call.
    if (this._h1) {
      try { await backfillSummaries(this.ctx.storage, { snapPrefix: H1_SNAP_PREFIX, keepMs: h1Config(this.env).keepMs }); }
      catch (e) { console.log(JSON.stringify({ event: 'dashboard.backfill_failed', error: String(e.message || e) })); }
    }
    try {
      await this.step();
    } catch (e) {
      console.log(JSON.stringify({ event: 'engine.alarm_failed', error: String(e.message || e) }));
      await telegram(this.env, `ENGINE ERROR: ${String(e.message || e).slice(0, 300)}`).catch(() => {});
    } finally {
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + RECONCILE_MS);
    }
  }

  async step() {
    const st = this.ctx.storage, env = this.env;

    // A signal still marked in flight means the last execution was cut off (deploy, eviction).
    // Execution is target-based (it starts from the position at Paradex), so it is resumed once,
    // under new client ids, unless a newer signal is waiting.
    const inflight = await st.get('inflight');
    if (inflight) {
      await st.delete('inflight');
      const waiting = (await st.get('queue')) || [];
      if (!waiting.length && (inflight.resumes || 0) < 1) {
        await st.put('queue', [{ ...inflight, resumes: (inflight.resumes || 0) + 1 }]);
        await alert(env, 'warning', `Signal ${inflight.id} was interrupted mid-execution: resuming it once from the current position.`);
      } else {
        await alert(env, 'critical', `Signal ${inflight.id} was interrupted mid-execution and is NOT resumed (${waiting.length ? 'a newer signal is waiting' : 'already resumed once'}). Check the position.`);
      }
    }

    const queue = (await st.get('queue')) || [];
    if (!queue.length) return this.reconcile();

    // PR #61: Paradex in a release (cancel_only, post_only, maintenance, or settling after): the signal
    // waits in the queue (re-checked every 15 s), with one Telegram note. After SIGNAL_HOLD_MAX_MS it is dropped.
    const down = this.paradexBlocking();
    if (down) {
      const q = queue.at(-1), heldAt = q.heldAt || Date.now();
      if (Date.now() - heldAt > SIGNAL_HOLD_MAX_MS) {
        await st.put({ queue: [], last: { signalId: q.id, refused: `${down} for over ${SIGNAL_HOLD_MAX_MS / 60_000} min` } });
        await alert(env, 'warning', `Signal ${q.id} (${q.side}) dropped: Paradex has not been ok for ${SIGNAL_HOLD_MAX_MS / 60_000} min (${down}).`);
        return this.reconcile();
      }
      if (!q.heldAt) {
        await st.put('queue', [...queue.slice(0, -1), { ...q, heldAt }]);
        await alert(env, 'warning', `Signal ${q.id} (${q.side}) waits: ${down}. It runs when Paradex is ok again (dropped after ${SIGNAL_HOLD_MAX_MS / 60_000} min).`);
      }
      await st.setAlarm(Date.now() + 15_000);
      return this.reconcile();
    }

    const sig = queue.at(-1);                                    // latest wins
    const skipped = queue.slice(0, -1).map((q) => q.id);
    // The signal moves from the queue to the in-flight marker in ONE write: it is never lost (D4).
    await st.put({ inflight: sig, queue: [] });

    // Anything that fails before execution starts puts the signal back and retries soon.
    let halted;
    try {
      const miss = missingSettings(env);
      if (miss.length) {
        await st.delete('inflight');
        await st.put('last', { signalId: sig.id, refused: `missing settings: ${miss.join(', ')}` });
        await alert(env, 'warning', `Signal ${sig.id} refused: missing settings ${miss.join(', ')}.`);
        return;
      }
      halted = (await controlCall(env, '')).halted;
    } catch (e) {
      const tries = (sig.startTries || 0) + 1;
      await st.delete('inflight');
      const now = (await st.get('queue')) || [];
      if (!now.length && tries < MAX_START_TRIES) {
        await st.put('queue', [{ ...sig, startTries: tries }]);
        await st.setAlarm(Date.now() + RETRY_MS);
      }
      await alert(env, 'warning', `Signal ${sig.id} could not start (try ${tries}/${MAX_START_TRIES}): ${String(e.message || e).slice(0, 200)}.`
        + (tries < MAX_START_TRIES && !now.length ? ` Retrying in ${RETRY_MS / 1000} s.` : ' Dropped.'));
      return;
    }

    try {
      if (halted) {
        await st.put('last', { signalId: sig.id, refused: 'HALTED' });
        await alert(env, 'warning', `Signal ${sig.id} (${sig.side}) refused: engine HALTED. /resume to re-enable.`);
        return;
      }
      // A resumed signal uses new client ids, so Paradex never sees the same client id twice.
      const run = sig.resumes ? { ...sig, id: `${sig.id}-r${sig.resumes}` } : sig;
      const marks = { start: Date.now() };                     // timing of this signal (read-only)
      const report = await executeSignal(timedClient(this.px(), marks), run, execConfig(env), {
        log: (m) => console.log(m),
        guard: () => this.guard(),                               // before EVERY order (D2, D3)
      });
      report.skipped = skipped;
      await st.put({ last: report, target: report.target, [`report:${Date.now()}`]: report,
        // timings of this real order, for /latency next to the dry runs
        [`${ORDER_PREFIX}${String(Date.now()).padStart(15, '0')}`]: { src: sig.source, edgeAt: sig.edgeAt, receivedAt: sig.receivedAt, ...marks, book: undefined } });
      console.log(JSON.stringify({ event: 'engine.executed', report }));
      const fills = report.legs.flatMap((l) => l.fills.map((f) => `${l.side} ${f.size} @ ${f.price} (${f.method}, ${f.slippageBps} bp)`));
      const prices = priceLine(sig, marks, report.legs.flatMap((l) => l.fills), report);
      const why = report.refused || report.stopped || report.legs.map((l) => l.stopped).filter(Boolean).join('; ');
      // Every position gets its disaster stop at Paradex right after execution.
      let stopLine;
      try { stopLine = describeStop(await syncDisasterStop(this.px(), env.MARKET, { bps: stopBps(env) })); }
      catch (e) { stopLine = `DISASTER STOP FAILED: ${String(e.message || e).slice(0, 200)}. Check the position now.`; }
      await alert(env, report.ok ? 'info' : 'critical', `${report.ok ? 'Done' : 'INCOMPLETE'}: ${sig.id} ${sig.side}. Position ${report.before} -> ${report.after} (target ${report.target}).`
        + (fills.length ? `\n${fills.join('\n')}` : '') + (report.ok ? '' : `\nGap ${report.gap ?? report.target}. ${why}`) + `\n${stopLine}`
        + `\n${timingLine(sig, marks)}` + (prices ? `\n${prices}` : ''));
      console.log(JSON.stringify({ event: 'engine.timing', id: sig.id, tvAt: sig.tvAt, edgeAt: sig.edgeAt, edgeColo: sig.edgeColo, receivedAt: sig.receivedAt, ...marks, tvPrice: sig.price }));
    } catch (e) {
      await st.put('last', { signalId: sig.id, error: String(e.message || e) });
      await alert(env, 'critical', `Signal ${sig.id} FAILED: ${String(e.message || e).slice(0, 300)}`);
    } finally {
      await st.delete('inflight');
    }
  }

  // Latency of the order path, without trading: the exact code a real signal runs (same Paradex reads,
  // same guard), stopped where the order would leave. Then one signed Paradex request, the closest
  // stand-in for an order's acknowledgement. Two locks keep it read-only: the executor stops before
  // placeOrder in dry-run mode, and the client it is given refuses any order or cancel.
  // Each step is timed on its own (steps, in order), so /latency shows where the checks' time goes.
  async dryRun() {
    const real = this.px();
    const steps = [];
    const timed = async (label, fn) => { const a = Date.now(); try { return await fn(); } finally { steps.push([label, Date.now() - a]); } };
    const LABEL = { market: 'market', positions: 'position', bestPrices: 'book', marketSummary: 'mark' };
    const readOnly = new Proxy(real, {
      get(t, k) {
        const v = t[k];
        if (['placeOrder', 'cancelOrder', 'cancelAll'].includes(k)) return async () => { throw new Error('dry run: orders are blocked'); };
        if (typeof v !== 'function') return v;
        return (...a) => timed(LABEL[k] || String(k).slice(0, 9), () => v.apply(t, a));
      },
    });
    // The guard's two parts, each timed: the pause flag (Control object) and the account value (daily
    // loss), read at the same time as the real guard does (PR #57).
    const guard = async () => {
      await Promise.all([
        timed('pause', () => controlCall(this.env, '')),
        Number(this.env.MAX_DAILY_LOSS) > 0 ? timed('account', () => this.dailyLoss()) : null,
      ]);
      return null;
    };
    const t0 = Date.now();
    let ready = null, ack = null, before = [];
    const report = await executeSignal(readOnly, { id: `dry-${t0}`, side: 'flat' }, { ...execConfig(this.env), dryRun: true }, {
      guard,
      onReady: async () => { ready = Date.now(); before = steps.slice(); await real.openOrders(this.env.MARKET); ack = Date.now() - ready; },
    });
    if (!ready) return { stopped: String(report.refused || report.stopped || 'no order path').slice(0, 120) };
    return { checks: ready - t0, ack, via: 'rest', steps: before };   // steps up to the moment the order would leave
  }

  // /spread (and /spread 7d): the short report. Verdict, now, then p50 / p99 / max over the range.
  async shortMarket(days = 1) {
    const env = this.env, st = this.ctx.storage;
    const now = await takeSample(this.px(), env.MARKET, { binance: false });
    try { const m = await this.px().marketSummary(env.MARKET); now.mark = Number(m.mark_price); } catch { /* verdict says unavailable */ }
    const since = Date.now() - days * 86_400_000;
    const samples = [...(await st.list({ prefix: SAMPLE_PREFIX, start: `${SAMPLE_PREFIX}${String(since).padStart(15, '0')}` })).values()];
    let status = '';
    try {
      const pos = signedPosition(await this.px().positions(), env.MARKET);
      const halted = (await controlCall(env, '')).halted;
      status = `${pos === 0n ? 'Flat' : `${pos > 0n ? 'Long' : 'Short'} ${fromInt8(pos < 0n ? -pos : pos)}`} · bot ${halted ? 'paused' : 'running'}`;
    } catch (e) { status = `Position unknown (${String(e.message || e).slice(0, 80)})`; }
    return shortReport({ now, samples, guard: Number(env.MAX_MARK_GAP_BPS || 50), label: days === 7 ? '7d' : '24h', status });
  }

  // /spread full: where the engine runs, how fast Paradex answers from there, and Binance vs Paradex.
  async marketReport() {
    const env = this.env, st = this.ctx.storage, lines = [];
    try {
      const tr = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text();
      const g = (k) => (tr.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1];
      lines.push(`Engine runs in Cloudflare ${g('colo') || '?'} (${g('loc') || '?'}).`);
    } catch { lines.push('Engine location unknown.'); }
    const p = await pingParadex(BASES[env.PARADEX_ENV] || BASES.prod);
    lines.push(p.n ? `Paradex round trip from there: ${Math.round(p.rttMedian)} ms typical, ${p.rttMin} ms best (${p.n} tries). Paradex clock ${p.clockOffset >= 0 ? '+' : ''}${Math.round(p.clockOffset)} ms vs ours.` : 'Paradex did not answer.');
    const now = await takeSample(this.px(), env.MARKET, { binance: env.BINANCE_DIRECT === 'true', symbol: binanceSymbol(env.MARKET, env.BINANCE_SYMBOL) });
    if (now.pd) lines.push(`Paradex now: ${now.pd.bid}/${now.pd.ask} (spread ${(now.pd.ask - now.pd.bid).toFixed(1)} USD).`);
    try {
      const m = await this.px().marketSummary(env.MARKET);
      const g = markGaps({ ...now, mark: m.mark_price, last: m.last_traded_price, index: m.underlying_price });
      lines.push(`Mark ${Number(m.mark_price).toFixed(1)}, last trade ${m.last_traded_price}, index (oracle) ${Number(m.underlying_price).toFixed(1)}.`
        + (g.mid != null ? ` Mid ${g.mid >= 0 ? '+' : ''}${g.mid.toFixed(1)} bp vs mark (guard ${Number(env.MAX_MARK_GAP_BPS || 50)} bp).` : ''));
    } catch { lines.push('Mark price unavailable: signals would be refused.'); }
    const ownAll = [...(await st.list({ prefix: SAMPLE_PREFIX })).values()].filter((x) => x.t > Date.now() - 86_400_000);
    const limitBps = Number(env.MAX_MARK_GAP_BPS || 50);
    lines.push(describeMark('Liquidity, last hour', ownAll.filter((x) => x.t > Date.now() - 3_600_000), limitBps));
    lines.push(describeMark('Liquidity, last 24 h', ownAll, limitBps));
    if (now.bn) lines.push(describeNow(now));
    const ticks = [...(await st.list({ prefix: TICK_PREFIX })).values()].filter((k) => k.t > Date.now() - 86_400_000);
    const last = ticks.findLast((k) => k.price > 0 && (k.src || 'tradingview') === 'tradingview') || ticks.findLast((k) => k.price > 0);
    if (last) lines.push(`Last ${last.src || 'tradingview'} tick ${Math.round((Date.now() - last.t) / 1000)} s ago: Binance close ${last.price}.`);
    lines.push(describeTicks('Last hour', summariseTicks(ticks.filter((k) => k.t > Date.now() - 3_600_000))));
    lines.push(describeTicks('Last 24 h', summariseTicks(ticks)));
    const own = ownAll.filter((x) => x.pd);
    if (own.length) lines.push(`Engine's own minute checks (${own.length}): Paradex answers in ${Math.round(summarise(own).pdMs)} ms typical.`);
    try {
      const m = await this.px().market(env.MARKET);
      lines.push(`Paradex ${env.MARKET}: tick ${m.price_tick_size} USD, size step ${m.order_size_increment}, minimum order ${m.min_notional} USD.`);
    } catch { /* optional */ }
    lines.push('1 bp = 0.01%. A negative gap means Paradex is cheaper than Binance. Binance quotes in USDT, Paradex in USD.');
    return lines.join('\n');
  }

  // Liquidity watch, every minute: Paradex mid vs mark. One Telegram alert when the gap passes
  // MAX_MARK_GAP_BPS (signals would be refused), one when it is back.
  async markWatch(s) {
    const st = this.ctx.storage, env = this.env;
    const g = markGaps(s);
    if (g.mid == null) return;
    const limit = Number(env.MAX_MARK_GAP_BPS || 50);
    const wide = Math.abs(g.mid) > limit;
    const was = await st.get('markAlerted');
    if (wide && !was) {
      await st.put('markAlerted', Date.now());
      await alert(env, 'warning', `LIQUIDITY: Paradex mid is ${g.mid.toFixed(1)} bp from the mark price (limit ${limit}). Signals are refused until it narrows. Spread ${g.spread.toFixed(1)} bp, last trade ${g.last == null ? '?' : g.last.toFixed(1)} bp from mark.`);
    } else if (!wide && was) {
      await st.delete('markAlerted');
      await alert(env, 'info', `LIQUIDITY: back to normal, Paradex mid ${g.mid.toFixed(1)} bp from the mark price.`);
    }
  }

  // Checked before every order. Returns null to allow it, or the reason to stop.
  // The pause flag and the account value (daily loss) are read at the same time (PR #57): the check
  // takes the slower of the two (~11 ms) instead of both added up. Same answers as before: a pause
  // wins over everything, and any failed read stops the order.
  // PR #61: why Paradex's own state forbids new orders now (a release, or settling after one), or null.
  // Known only while the live feed runs (it reads the state every 5 s); without it, no opinion.
  paradexBlocking() { return this._h1?.paradexState?.blocking() || null; }

  async guard() {
    const down = this.paradexBlocking();                       // PR #61: no new order during a Paradex release
    if (down) return `${down}: no new orders`;
    const [ctl, loss] = await Promise.allSettled([controlCall(this.env, ''), this.dailyLoss()]);
    if (ctl.status === 'rejected') throw ctl.reason;
    if (ctl.value.halted) return 'HALTED';
    if (loss.status === 'rejected') throw loss.reason;
    const d = loss.value;
    if (d.breached) return `MAX_DAILY_LOSS reached (lost ${d.loss.toFixed(2)} since ${d.date} 00:00 UTC): engine HALTED`;
    return null;
  }

  // Daily loss = account value at the day's first reading - account value now (UTC days).
  // A deposit or withdrawal moves this number too: halt before moving funds.
  // On a breach: persistent HALT and one Telegram alert.
  async dailyLoss() {
    const st = this.ctx.storage, env = this.env;
    const info = await this.px().accountInfo();
    const value = Number(info.account_value);
    if (!Number.isFinite(value)) throw new Error('no account_value in /account');
    // PR #81 (dashboard risk block): one account row per minute, kept as long as the other dashboard rows.
    const now = Date.now(), m = now - (now % 60_000), row = acctRow(info, now);
    this._acct = row;
    if (this._acctMin !== m) { this._acctMin = m; await st.put(`${H1_ACCT_PREFIX}${String(m).padStart(15, '0')}`, row); }
    const date = new Date().toISOString().slice(0, 10);
    let day = await st.get('day');
    if (!day || day.date !== date) { day = { date, start: value }; await st.put('day', day); }
    const loss = day.start - value;
    const breached = loss >= Number(env.MAX_DAILY_LOSS);
    if (breached && !day.breached) {
      await controlCall(env, '/halt?by=max_daily_loss');
      await st.put('day', { ...day, breached: true });
      await alert(env, 'critical', `MAX_DAILY_LOSS: account value ${day.start.toFixed(2)} -> ${value.toFixed(2)} today. Engine HALTED. Positions untouched; /flatten to close.`);
    }
    return { date, start: day.start, value, loss, breached };
  }

  // PR #81: the dashboard's account and limits (read-only; the account row is the last minute's reading).
  async riskPanel() {
    const st = this.ctx.storage;
    const day = await st.get('day').catch(() => null);
    if (!this._acct) this._acct = [...(await st.list({ prefix: H1_ACCT_PREFIX, reverse: true, limit: 1 }).catch(() => new Map())).values()][0] || null;
    // No drawdown limit (from the start) exists in the engine yet: sent as null, shown as "not set".
    return { acct: this._acct, day: day || null, maxDailyLoss: this.env.MAX_DAILY_LOSS, maxDrawdown: null };
  }

  // Every minute: position vs target, daily loss (even with no signal), and old idempotency keys.
  async reconcile() {
    const st = this.ctx.storage, env = this.env;
    try {
      const target = await st.get('target');
      if (target !== undefined) {
        const px = this.px();
        const spec = await px.market(env.MARKET);
        const pos = signedPosition(await px.positions(), env.MARKET);
        const gap = toInt8(target) - pos;
        const gapAbs = gap < 0n ? -gap : gap;
        const alerted = await st.get('gapAlerted');
        if (gapAbs >= toInt8(spec.order_size_increment)) {
          if (alerted !== fromInt8(gap)) {
            await alert(env, 'critical', `RECONCILE: position ${fromInt8(pos)} but target ${target} (gap ${fromInt8(gap)}). Check before the next signal.`);
            await st.put('gapAlerted', fromInt8(gap));
          }
        } else if (alerted) {
          await st.delete('gapAlerted');
          await alert(env, 'info', 'RECONCILE: position back on target.');
        }
      }
      if (Number(env.MAX_DAILY_LOSS) > 0) await this.dailyLoss();
    } catch (e) {
      console.log(JSON.stringify({ event: 'engine.reconcile_failed', error: String(e.message || e) }));
    }
    // Every minute: a position without its disaster stop gets one; a stop without a position goes.
    // PR #61: not while Paradex is not ok (it would refuse, and may itself cancel orders far from its price);
    // the first check after "ok" puts back any stop Paradex removed, and says so.
    const ps = this._h1?.paradexState?.status;
    if (!ps || ps === 'ok') {
      try {
        const s = await syncDisasterStop(this.px(), env.MARKET, { bps: stopBps(env) });
        if (s.action === 'placed' || s.action === 'cancelled') await alert(env, 'info', `RECONCILE: ${describeStop(s)}`);
      } catch (e) {
        const msg = String(e.message || e).slice(0, 200);
        if ((await st.get('stopAlerted')) !== msg) { await st.put('stopAlerted', msg); await alert(env, 'critical', `RECONCILE: DISASTER STOP FAILED: ${msg}`); }
      }
    }
    // Every minute: one Paradex sample for /spread (book, response time), kept 24 hours. Never blocks the rest.
    try {
      const s = await takeSample(this.px(), env.MARKET, { binance: env.BINANCE_DIRECT === 'true', symbol: binanceSymbol(env.MARKET, env.BINANCE_SYMBOL) });
      try {
        const m = await this.px().marketSummary(env.MARKET);
        s.mark = Number(m.mark_price); s.last = Number(m.last_traded_price); s.index = Number(m.underlying_price);
      } catch { /* the sample is kept without them */ }
      await this.markWatch(s);
      await st.put(`${SAMPLE_PREFIX}${String(s.t).padStart(15, '0')}`, s);
      const stale = [...(await st.list({ prefix: SAMPLE_PREFIX, end: `${SAMPLE_PREFIX}${String(Date.now() - KEEP_MS).padStart(15, '0')}` })).keys()];
      for (let i = 0; i < stale.length; i += 128) await st.delete(stale.slice(i, i + 128));
    } catch (e) {
      console.log(JSON.stringify({ event: 'engine.sample_failed', error: String(e.message || e) }));
    }
    const old = [...(await st.list({ prefix: 'seen:' })).entries()].filter(([, at]) => Date.now() - at > SEEN_TTL_MS).map(([k]) => k);
    for (let i = 0; i < old.length; i += 128) await st.delete(old.slice(i, i + 128));
  }
}
// The engine lives where ENGINE_REGION says (a Cloudflare location hint, e.g. "apac" for Asia,
// close to Paradex). A Durable Object never moves: a new region means a new engine, created empty,
// and the old one retires itself at its next alarm (see Engine.alarm). Change it only when flat.
// ENGINE_SLOT / CONTROL_SLOT (optional) pick one of several objects with the same hint: a location hint
// lands each new object in one of a few data centres, so /placeprobe tries slots and we adopt the best.
const slot = (v) => (v && /^[0-9]{1,2}$/.test(String(v)) ? `~${v}` : '');
const engineName = (env) => `${env.MARKET || 'BTC-USD-PERP'}${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.ENGINE_SLOT)}`;
const engineId = (env) => env.ENGINE.idFromName(engineName(env));
const engine = (env) => env.ENGINE.get(engineId(env), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);

// The pause flag sits in the engine's region: one per account and region, created there by the hint.
// The first one (before PR #40) was named "account", with no hint, and sat in London.
const controlName = (env) => `account${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.CONTROL_SLOT)}`;

// One probe answer, from inside a Durable Object.
async function placeProbe(storage, env) {
  if (!(await storage.get('probedAt'))) await storage.put('probedAt', Date.now());
  const where = placeLabel(await whereAmI());
  const p = await pingParadex(BASES[env.PARADEX_ENV] || BASES.prod, { n: 5, fetchFn: (u, i) => fetch(u, i) }).catch(() => null);
  return { where, rttMin: p?.rttMin ?? null, rttMedian: p?.rttMedian ?? null };
}
export const PROBE_HINTS = ['apac-ne', 'apac'];
export const PROBE_SLOTS = [1, 2, 3, 4];
// Asks probe objects of both kinds (engine, pause flag), for each hint and slot, where they landed.
// The names are the ones the bot would use with ENGINE_REGION = hint and ENGINE_SLOT / CONTROL_SLOT = slot.
async function placeProbeAll(env) {
  const jobs = [];
  for (const hint of PROBE_HINTS) {
    for (const k of PROBE_SLOTS) {
      const e = { ...env, ENGINE_REGION: hint, ENGINE_SLOT: String(k), CONTROL_SLOT: String(k) };
      jobs.push(env.ENGINE.get(env.ENGINE.idFromName(engineName(e)), { locationHint: hint }).fetch('https://engine/placeprobe')
        .then((r) => r.json()).then((j) => ({ kind: 'engine', hint, slot: k, ...j })).catch((x) => ({ kind: 'engine', hint, slot: k, error: String(x.message || x) })));
      jobs.push(env.CONTROL.get(env.CONTROL.idFromName(controlName(e)), { locationHint: hint }).fetch('https://control/placeprobe')
        .then((r) => r.json()).then((j) => ({ kind: 'pause flag', hint, slot: k, ...j })).catch((x) => ({ kind: 'pause flag', hint, slot: k, error: String(x.message || x) })));
    }
  }
  return Promise.all(jobs);
}
const control = (env) => env.CONTROL.get(env.CONTROL.idFromName(controlName(env)), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
const controlCall = async (env, path) => (await control(env).fetch(`https://control${path}`)).json();

// ---------- versions ----------
// Which code is running here. CF_VERSION_METADATA (a wrangler binding) is Cloudflare's own version id
// and upload time for the code this copy runs; it is missing in tests and older deploys.
const versionInfo = (env, extra = {}) => ({
  version: VERSION, cfId: env.CF_VERSION_METADATA?.id || null, cfAt: env.CF_VERSION_METADATA?.timestamp || null, ...extra,
});

// The /version answer. The Worker (routes, Telegram) takes new code at once; the engine, always busy,
// can keep its old code for up to 5 minutes after a deploy (Cloudflare's deferred code updates).
export function describeVersions(worker, eng, now = Date.now()) {
  const id = (v) => (v?.cfId ? ` · Cloudflare ${String(v.cfId).slice(0, 8)}` : '');
  const at = (v) => (v?.cfAt ? `, uploaded ${String(v.cfAt).slice(11, 16)} UTC` : '');
  const mins = (ms) => (ms == null ? '?' : ms < 60_000 ? 'under 1 min' : `${Math.floor(ms / 60_000)} min`);
  const lines = ['Live versions', `Front end (Telegram, routes): ${worker.version}${id(worker)}${at(worker)}`];
  if (!eng || eng.error) {
    lines.push(`Engine: no answer (${eng?.error || 'unknown'})`);
    return lines.join('\n');
  }
  lines.push(`Engine (orders, /feed): ${eng.version}${id(eng)}, running ${mins(now - eng.bornAt)}`
    + (eng.feedUpMs != null ? `, live feed up ${mins(eng.feedUpMs)}` : ''));
  const same = worker.cfId && eng.cfId ? worker.cfId === eng.cfId : worker.version === eng.version;
  lines.push(same ? 'Both run the same code.' : 'The engine still runs the older code: it switches by itself within 5 minutes of a deploy.');
  return lines.join('\n');
}
const versionsNow = async (env) => describeVersions(versionInfo(env),
  await engine(env).fetch('https://engine/version').then((r) => r.json()).catch((e) => ({ error: String(e.message || e).slice(0, 100) })));

// ---------- Paradex and Telegram ----------
// The kill switch uses its own subkey, so it still works if the engine's key is revoked.
// On prod the Engine refuses to trade without it (missingSettings); here it falls back to the
// engine key rather than refuse to act in an emergency.
const paradex = (env, { kill = false } = {}) => new Paradex({
  env: env.PARADEX_ENV,
  account: env.PARADEX_ACCOUNT,
  privateKey: (kill && env.PARADEX_KILL_PRIVATE_KEY) || env.PARADEX_PRIVATE_KEY,
  interactive: env.PARADEX_INTERACTIVE === 'true',
});

// PR #68: a Retail (interactive-token) client for "/latencytest retail go". sub: the Retail subaccount's own
// keys (secrets PARADEX_RETAIL_ACCOUNT, PARADEX_RETAIL_PRIVATE_KEY, a trade-only subkey); else the main ones.
// Paradex classes each order by its login token, so the same account can send Retail and Pro orders.
const retailParadex = (env, sub) => new Paradex({
  env: env.PARADEX_ENV,
  account: sub ? env.PARADEX_RETAIL_ACCOUNT : env.PARADEX_ACCOUNT,
  privateKey: sub ? env.PARADEX_RETAIL_PRIVATE_KEY : env.PARADEX_PRIVATE_KEY,
  interactive: true,
});

// Every message ends with the bot's version (the pull request it runs), so it is clear which code sent it.
// A file in the owner's chat (PR #62, /export). bytes: Uint8Array.
async function telegramFile(env, name, bytes, caption, chatId = env.TELEGRAM_CHAT_ID) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', `${caption}\nbot ${VERSION}`);
  fd.append('document', new Blob([bytes], { type: 'application/gzip' }), name);
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
  return r.ok;
}

// PR #99: a long fixed-width text (/replay, /flow) as one or more <pre> messages, each under Telegram's 4,096 limit.
async function telegramPre(env, text, chatId = env.TELEGRAM_CHAT_ID) {
  const parts = chunkText(text, 3800, (x) => esc(x).length);
  let ok = true;
  for (let i = 0; i < parts.length; i++) ok = (await telegram(env, `<pre>${esc(parts[i])}</pre>${parts.length > 1 ? `\n(${i + 1}/${parts.length})` : ''}`, chatId, 'HTML')) && ok;
  return ok;
}

// PR #108: every alert the bot raises on its own goes through here (notify.js adds the level: ● CRITICAL,
// ▲ WARNING, ■ INFO). Telegram is the only way out today; the home-screen app's Web Push comes later.
// Answers to commands keep using telegram() directly.
// PR #111: and to the DTS app (inbox + Web Push to the phone). AppDesk stores and pushes on its own, so this
// waits only for the hand-over, never for Apple. Telegram is unchanged.
function alert(env, level, text) {
  const app = appStore(env);
  const toApp = app ? app.appAlert(level, text).catch((e) => console.log(JSON.stringify({ event: 'app.alert_handover_failed', error: String(e?.message || e) }))) : null;
  return Promise.all([notify((t) => telegram(env, t), level, text), toApp]).then(([sent]) => sent);
}

async function telegram(env, text, chatId = env.TELEGRAM_CHAT_ID, parseMode) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `${text}\nbot ${VERSION}`, ...(parseMode ? { parse_mode: parseMode } : {}) }),
  });
  return r.ok;
}

// PR #63: a message with one Mini App button (web_app buttons work in a private chat with the bot only).
async function telegramButton(env, text, button, chatId = env.TELEGRAM_CHAT_ID) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `${text}\nbot ${VERSION}`, reply_markup: { inline_keyboard: [[button]] } }),
  }).catch(() => null);
  return Boolean(r?.ok);
}
// PR #63: the "Dashboard" button next to the message box in the owner's chat opens the Mini App.
async function dashboardButton(env, origin, chatId = env.TELEGRAM_CHAT_ID) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setChatMenuButton`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, menu_button: { type: 'web_app', text: 'Dashboard', web_app: { url: `${origin}/app` } } }),
  }).catch(() => null);
  return Boolean(r?.ok);
}

// The Telegram webhook secret is derived from ADMIN_TOKEN, so the user never has to create
// one more password. TELEGRAM_WEBHOOK_SECRET, if set, still takes precedence.
async function webhookSecret(env) {
  if (env.TELEGRAM_WEBHOOK_SECRET) return env.TELEGRAM_WEBHOOK_SECRET;
  if (!env.ADMIN_TOKEN) return '';
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`dts-telegram-webhook:${env.ADMIN_TOKEN}`));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// PR #113: one place for the bot's commands, shared by Telegram and the DTS app. line: the command
// ("/replay 12h"); out: where answers go: out.text(t) plain, out.pre(t) fixed-width; out.to/out.id: where a
// background job (/replay, /flow) answers ('app' = the app's results list, else the Telegram chat).
async function runCommand(env, line, out) {
  const cmd = line.trim().split(/\s+/)[0].replace(/@\w+$/, '');
  if (cmd === '/check') {
    // A post-only bid 10% below the market cannot fill; it is cancelled at once.
    const lines = [];
    try { await runCheck(paradex(env), env.MARKET, (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))); } catch { /* failing step already logged */ }
    await out.text(`Check on Paradex ${env.PARADEX_ENV}:\n${lines.join('\n').slice(0, 3500)}`);
  }
  if (cmd === '/spread') {
    // /spread: last 24 h, short. /spread 7d: last 7 days. /spread full: every detail.
    const arg = (line.trim().split(/\s+/)[1] || '').toLowerCase();
    const q = arg === 'full' ? '?full=1' : arg === '7d' ? '?range=7d' : '';
    const text = (await (await engine(env).fetch(`https://engine/market${q}`)).text()).slice(0, 3500);
    if (arg === 'full') await out.text(text);
    else await out.pre(text);   // fixed-width, so the table lines up
  }
  if (cmd === '/latency') {
    // /latency: the chain by module, last 24 h. Add 7d for 7 days, full for every detail (both work together).
    const args = line.trim().toLowerCase().split(/\s+/).slice(1);
    const q = new URLSearchParams();
    if (args.includes('7d')) q.set('range', '7d');
    if (args.includes('full')) q.set('full', '1');
    const text = (await (await engine(env).fetch(`https://engine/latency${q.toString() ? `?${q}` : ''}`)).text()).slice(0, 3500);
    await out.pre(text);
  }
  if (cmd === '/binance') {
    // Read-only: listens to Binance's public streams for 8 s from the engine and from here.
    await out.pre(describeBinance(await binanceBoth(env)));
  }
  if (cmd === '/oi') {
    // PR #70, read-only: Binance perp open interest by REST, through the dts-probe container.
    if (!env.PERP_RELAY) await out.text('/oi needs the PERP_RELAY link to dts-probe (wrangler.toml).');
    else await out.pre(describeOi(await openInterest((u, i) => env.PERP_RELAY.fetch(u, i), binanceSymbol(env.MARKET, env.BINANCE_SYMBOL))));
  }
  if (cmd === '/egress') {
    // Read-only: which country the engine is seen from (normal and Gateway paths), Binance perp, other perps.
    await out.pre(describeEgress(await egressFromEngine(env)).slice(0, 3800));
  }
  if (cmd === '/version') await out.text(await versionsNow(env));
  if (cmd === '/archive') {
    // PR #114, read-only: what the long-term archive (R2) holds, what is still to save.
    await out.pre(await archiveStatus({ sources: SOURCES, env }).catch((e) => `Archive: could not read it (${String(e?.message || e).slice(0, 150)}).`));
  }
  if (cmd === '/feed') {
    // H1, read-only: what the live feed sees now, and who leads.
    const text = (await (await engine(env).fetch('https://engine/feed')).text()).slice(0, 3500);
    await out.pre(text);
  }
  if (cmd === '/replay' || cmd === '/export' || cmd === '/flow') {
    // PR #62: the recorded data from Telegram (read-only). The engine answers in this chat when done.
    const arg = line.trim().split(/\s+/)[1] || '';
    const r = await (await engine(env).fetch(`https://engine${cmd}`, { method: 'POST', body: JSON.stringify({ hours: arg, to: out.to, id: out.id }) })).json();
    await out.text(r.refused ? `${cmd} refused: ${r.refused}.`
      : cmd === '/flow' ? `Running the order-flow study over the last ${r.hours} h (paper only). The tables come in about a minute.`
      : cmd === '/replay' ? `Replaying the last ${r.hours} h through step 2 (paper orders only). The table comes in about a minute.`
        : `Preparing the last ${r.hours} h as two files (rows and trades). They come in a moment.`);
  }
  if (cmd === '/quotes') {
    // Step 2 in shadow: what the bot would quote now (paper orders only, never sent).
    // PR #94: /quotes rpi = the Pro + RPI book; PR #100: /quotes nohang (or "no hang", "exit") = No hanging exit
    const t = line;
    // PR #107: both ("/quotes rpi nohang") = Pro + RPI, no hanging exit
    const rpi = /\brpi\b/i.test(t), nh = /no\s*-?\s*hang|\bexit\b/i.test(t);
    const book = rpi && nh ? 'rpinohang' : rpi ? 'rpi' : nh ? 'nohang' : 'pro';
    const text = (await (await engine(env).fetch(`https://engine/quotes?book=${book}`)).text()).slice(0, 3500);
    await out.pre(text);
  }
  if (cmd === '/status') {
    const s = await controlCall(env, '');
    const e = await (await engine(env).fetch('https://engine/state')).json();
    const last = e.last ? `${e.last.signalId} ${e.last.ok === false ? 'INCOMPLETE' : e.last.error ? 'FAILED' : e.last.refused || 'ok'}` : 'none';
    await out.text(`Alive. Paradex ${env.PARADEX_ENV}, ${env.MARKET}, mode ${env.EXEC_MODE || 'taker'}. Halted: ${s.halted ? 'YES' : 'no'}. Target ${e.target ?? 'none'}. Last signal: ${last}.`);
  }
  if (cmd === '/killall') {
    const r = await killAll(env);
    await out.text((r.openOrdersLeft === 0
      ? 'Kill switch: HALTED, all orders cancelled and verified. Positions untouched; /flatten to close them.'
      : `Kill switch: HALTED, but ${r.openOrdersLeft} order(s) still open after 3 checks. Act manually now.`) + `\n${r.protection}`);
  }
  if (cmd === '/flatten') {
    const r = await flatten(env);
    await out.text(r.refused ? `Flatten refused: ${r.refused}`
      : `Flatten: ${r.orders.length} order(s) sent. Positions left: ${r.positionsLeft.length ? r.positionsLeft.join('; ') + ' -> /flatten again or act manually' : 'none'}.`
        + (r.orders.some((o) => o.skipped) ? `\n${r.orders.filter((o) => o.skipped).map((o) => `${o.market}: ${o.skipped}`).join('\n')}` : ''));
  }
  if (cmd === '/resume') { await controlCall(env, '/resume'); await out.text('Resumed: halt flag cleared.'); }
  if (cmd === '/placeprobe') {
    const rows = await placeProbeAll(env);
    await out.pre(describePlaceProbe(rows, { region: env.ENGINE_REGION, engineSlot: env.ENGINE_SLOT, controlSlot: env.CONTROL_SLOT }));
  }
  if (cmd === '/latencytest') {
    // Real orders, so two steps: "/latencytest" explains, "/latencytest go [cycles]" runs.
    let args = line.trim().toLowerCase().split(/\s+/).slice(1);
    // PR #68: "/latencytest retail" explains, "/latencytest retail go [cycles]" runs the Retail version.
    const retail = args[0] === 'retail';
    if (retail) args = args.slice(1);
    if (retail && args[0] !== 'go') {
      await out.text(`RETAIL latency test with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}, sent with a Retail (interactive) login token: Paradex adds a 300 ms speed bump to each order and cancel, charges 0 fees, and allows 3 orders a second, 30 a minute, 300 an hour, 1,000 a day (more switches the account to Pro behaviour). `
        + `Account: ${looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY) ? 'the Retail subaccount (PARADEX_RETAIL_ACCOUNT)' : 'the main account (no Retail subaccount keys set)'}.\n`
        + `Each cycle: one post-only BUY at the minimum size (~$10), 10% below the best bid so it cannot fill, timed until it rests, then cancelled; then one IOC BUY at the same price, which cannot fill and expires. 3 orders a cycle, 3 s apart, at most ${RETAIL_TEST_MAX_CYCLES} cycles. It runs even while the bot is paused; /killall stops it.\n`
        + 'Send "/latencytest retail go" for 3 cycles, or "/latencytest retail go 5".');
    } else if (args[0] !== 'go') {
      await out.text(`Latency test with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}. Each cycle: one post-only BUY at the minimum size (~$10), 10% below the best bid so it cannot fill; timed from sending to Paradex's answer, to our feed seeing it rest, then cancelled and timed until our feed sees it gone. One order at a time; anything left open is cancelled at the end. It runs even while the bot is paused (the pause still blocks everything else); /killall stops it.\n`
        + `Send "/latencytest go" for 5 cycles, or "/latencytest go 10" (at most ${LATENCY_TEST_MAX_CYCLES}). Results in about 3 s per cycle.`);
    } else {
      const r = await (await engine(env).fetch('https://engine/latencytest', { method: 'POST', body: JSON.stringify({ cycles: Number(args[1]) || (retail ? 3 : 5), retail }) })).json();
      await out.text(r.refused ? `Latency test refused: ${r.refused}`
        : `${r.retail ? 'RETAIL latency test' : 'Latency test'} started: ${r.cycles} cycles${r.retail ? ` on the ${r.sub ? 'Retail subaccount' : 'main account'}` : ''}${r.paused ? ' (bot paused: only these test orders go out)' : ''}${r.feed || r.retail ? '' : ' (our orders feed is off: REST legs only)'}. Results in about ${r.cycles * (r.retail ? 6 : 3)} s.`);
    }
  }
}

// PR #113: the commands the DTS app offers. face: needs Face ID in the last 5 minutes ('go' = only with "go":
// /latencytest explains first, like in Telegram). job: runs in the background, its table lands in the app.
export const APP_COMMANDS = {
  status: {}, feed: {}, quotes: {}, spread: {}, latency: {}, version: {}, binance: {}, egress: {}, oi: {}, placeprobe: {}, archive: {},
  replay: { face: true, job: true }, flow: { face: true, job: true },
  check: { face: true }, latencytest: { face: 'go' }, killall: { face: true }, flatten: { face: true }, resume: { face: true },
};
const appJson = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

async function appCommand(request, env, store, url) {
  const u = await appUser(request, env, store);
  if (!u.ok) return appJson({ error: 'Not signed in.', signin: true }, 401);
  const p = url.pathname;
  if (request.method === 'GET') {
    if (p === '/m/api/cmd/results') return appJson({ items: await store.cmdResults(10) });
    if (p === '/m/api/cmd/result') {
      const id = url.searchParams.get('id') || '';
      const r = /^[A-Za-z0-9_-]{8,40}$/.test(id) ? await store.cmdResult(id) : null;
      return r ? appJson(r) : appJson({ error: 'No such result (kept 7 days).' }, 404);
    }
    if (p === '/m/api/export') {
      // A gzip CSV straight to the phone (rows = 100 ms rows, trades = Paradex trades).
      const q = new URLSearchParams({ kind: url.searchParams.get('kind') === 'trades' ? 'trades' : 'rows', hours: String(url.searchParams.get('hours') || '2').slice(0, 6) });
      const r = await engine(env).fetch(`https://engine/exportfile?${q}`);
      if (!r.ok) return appJson({ error: (await r.json().catch(() => ({}))).refused || `HTTP ${r.status}` }, r.status);
      return new Response(r.body, { headers: { 'content-type': 'application/gzip', 'content-disposition': r.headers.get('content-disposition') || 'attachment', 'cache-control': 'no-store' } });
    }
    return appJson({ error: 'not found' }, 404);
  }
  if (request.method !== 'POST' || p !== '/m/api/cmd') return appJson({ error: 'not found' }, 404);
  if (request.headers.get('origin') !== url.origin) return appJson({ error: 'wrong origin' }, 403);
  const body = await request.json().catch(() => null);
  const name = typeof body?.cmd === 'string' ? body.cmd.replace(/^\//, '') : '';
  const spec = Object.hasOwn(APP_COMMANDS, name) ? APP_COMMANDS[name] : null;
  if (!spec) return appJson({ error: 'Unknown command.' }, 400);
  const args = String(body.args ?? '').toLowerCase().trim();
  if (!/^[a-z0-9 .-]{0,40}$/.test(args)) return appJson({ error: 'Those options are not allowed.' }, 400);
  const line = `/${name}${args ? ` ${args}` : ''}`;
  const face = spec.face === true || (spec.face === 'go' && /(^|\s)go(\s|$)/.test(args));
  if (face && Date.now() - u.authAt >= FRESH_MS) return appJson({ error: 'Confirm with Face ID first.', fresh: false }, 403);
  const id = spec.job ? randomId(12) : null;
  if (id) await store.cmdStart(id, line);
  const outs = [];
  const out = { text: async (t) => { outs.push({ kind: 'text', text: String(t) }); return true; }, pre: async (t) => { outs.push({ kind: 'pre', text: String(t) }); return true; }, to: 'app', id };
  // A risk command run from the app is also said in Telegram, so nothing happens unseen.
  if (face) await telegram(env, `From the DTS app (${u.passkey.name}, Face ID): ${line}`).catch(() => {});
  try { await runCommand(env, line, out); } catch (e) { outs.push({ kind: 'text', text: `${line} FAILED: ${String(e.message || e).slice(0, 300)}` }); }
  if (id && !outs.some((o) => /^Replaying|^Running/.test(o.text))) await store.cmdDone(id, outs.map((o) => o.text).join('\n'), false);
  return appJson({ line, out: outs, job: id && outs.some((o) => /^Replaying|^Running/.test(o.text)) ? id : null });
}

const COMMANDS = [
  { command: 'status', description: 'Position, limits, last signal' },
  { command: 'check', description: 'Check: tiny order far from the price, cancelled' },
  { command: 'spread', description: 'Paradex health: price vs mark, spread, speed (7d, full)' },
  { command: 'latency', description: 'Bar close to order, by module (7d, full)' },
  { command: 'binance', description: 'Can Cloudflare receive Binance live? (read-only, ~10 s)' },
  { command: 'feed', description: 'Live prices: Paradex fair price, Binance spot, who leads' },
  { command: 'version', description: 'Which code is live (front end and engine)' },
  { command: 'killall', description: 'Halt and cancel every order' },
  { command: 'flatten', description: 'While halted: close positions' },
  { command: 'resume', description: 'Lift the halt' },
  { command: 'placeprobe', description: 'Where would a new engine land? Read-only' },
  { command: 'egress', description: 'Seen from which country? Binance perp, other perps (read-only, ~6 s)' },
  { command: 'latencytest', description: 'Real-order latency: place, rest, cancel (asks to confirm); "retail" for Retail mode' },
  { command: 'quotes', description: 'Step 2 shadow: what the bot would quote now (paper only)' },
  { command: 'replay', description: 'Replay recorded hours through step 2, e.g. /replay 12h' },
  { command: 'export', description: 'Recorded rows and trades as files, e.g. /export 2h' },
  { command: 'flow', description: 'Binance order-flow study: Retail trend follower + maker alarm (paper), e.g. /flow 12h' },
  { command: 'dashboard', description: 'Trade dashboard: chart of prices, paper quotes and fills' },
  { command: 'app', description: 'Set up the DTS app on your iPhone: one-time link (10 min)' },
  { command: 'oi', description: 'Binance perp open interest now, change over 1 h (read-only, via relay)' },
  { command: 'archive', description: 'Long-term archive (R2): hours saved, still to save, gaps' },
];
const setCommands = (env) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commands: COMMANDS }),
}).catch(() => {});
const allowedUsers = (env) => String(env.TELEGRAM_USER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
// PR #109: the DTS app's store (AppDesk). One object, named 'app'.
const appStore = (env) => (env.APP ? env.APP.get(env.APP.idFromName('app')) : null);
const APP_TICKET_KEY = (env) => `app:${env.ADMIN_TOKEN}`;   // live-push tickets for app sign-ins (not Telegram's)
const telegramLinked = (env) => Boolean(env.TELEGRAM_CHAT_ID) && allowedUsers(env).length > 0;

// Secrets the bot needs, by name. /health reports which are set, never their values.
export const SECRET_NAMES = ['PARADEX_ACCOUNT', 'PARADEX_PRIVATE_KEY', 'TELEGRAM_BOT_TOKEN', 'SIGNAL_SECRET', 'ADMIN_TOKEN'];
const OPTIONAL_SECRETS = ['PARADEX_KILL_PRIVATE_KEY', 'ALERT_SECRET', 'TICK_SECRET'];
const looksSet = (v) => typeof v === 'string' && v.trim().length > 0 && !/^(later|todo|x|-)$/i.test(v.trim());

const page = (title, body) => new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#222}input,button{font:inherit;padding:10px;width:100%;box-sizing:border-box;margin:8px 0}button{background:#222;color:#fff;border:0;border-radius:6px}.ok{color:#176b2c}.bad{color:#a61b1b}</style>
</head><body><h1>${title}</h1>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const list = (r) => (Array.isArray(r) ? r : r?.results || []);

async function killAll(env) {
  const halt = await controlCall(env, '/halt');                 // 1. persistent halt first
  const px = paradex(env, { kill: true });
  await px.cancelAll();                                           // 2. cancel everything
  let open = [];
  for (let i = 0; i < 3; i++) {                                   // 3. verify, up to 3 reads
    await new Promise((r) => setTimeout(r, 1000));
    open = list(await px.openOrders());
    if (open.length === 0) break;
  }
  // Cancelling everything also removed the disaster stops: put them back on any open position.
  let protection;
  try { protection = open.length === 0 ? describeStop(await syncDisasterStop(px, env.MARKET, { bps: stopBps(env) })) : 'not re-placed: orders still open'; }
  catch (e) { protection = `DISASTER STOP FAILED: ${String(e.message || e).slice(0, 200)}`; }
  return { halted: Boolean(halt.halted), openOrdersLeft: open.length, protection };
}

// Closes each open position with a reduce-only IOC LIMIT order capped FLATTEN_CAP_BPS (default
// 100 = 1%) beyond the touch, never a market order (review D6). Then re-reads the positions.
async function flatten(env) {
  const state = await controlCall(env, '');
  if (!state.halted) return { refused: 'send /killall first: flatten only runs while halted' };
  const px = paradex(env, { kill: true });
  const capBps = Number(env.FLATTEN_CAP_BPS || 100);
  const sent = [];
  for (const p of list(await px.positions())) {
    const raw = String(p.size ?? '0');
    if (Number(raw) === 0 || (p.status && p.status !== 'OPEN')) continue;
    const isLong = p.side ? p.side === 'LONG' : !raw.startsWith('-');
    const side = isLong ? 'SELL' : 'BUY';
    const spec = await px.market(p.market);
    const size = floorToStep(raw.replace('-', ''), spec.order_size_increment);
    const top = await px.bestPrices(p.market);
    const touch = side === 'SELL' ? top.bid : top.ask;
    if (!touch) { sent.push({ market: p.market, side, size, skipped: `no ${side === 'SELL' ? 'buyers' : 'sellers'} in the book` }); continue; }
    const price = side === 'SELL'
      ? ceilToTick(Number(touch) * (1 - capBps / 10_000), spec.price_tick_size)
      : floorToTick(Number(touch) * (1 + capBps / 10_000), spec.price_tick_size);
    const r = await px.placeOrder({
      market: p.market, side, type: 'LIMIT', size, price,
      instruction: 'IOC', flags: ['REDUCE_ONLY'], clientId: `dts-flatten-${p.market}-${Date.now()}`,
    });
    sent.push({ market: p.market, side, size, price, id: r.id });
  }
  await new Promise((r) => setTimeout(r, 1500));                  // Retail processing delay, with margin
  try { await syncDisasterStop(px, env.MARKET, { bps: stopBps(env) }); } catch { /* the minute check retries */ }
  const left = list(await px.positions())
    .filter((p) => Number(p.size ?? 0) !== 0 && (!p.status || p.status === 'OPEN'))
    .map((p) => `${p.market} ${p.side || ''} ${p.size}`);
  return { orders: sent, positionsLeft: left };
}

// Public, read-only reachability test: where this code runs, and whether Paradex and Binance answer
// from there (status and time only; no key is used). /probe runs it near the caller and in the engine.
const PROBE_URLS = {
  'Paradex /system/time': `${BASES.prod}/system/time`,
  'Binance perp': 'https://fapi.binance.com/fapi/v1/ticker/bookTicker?symbol=BTCUSDT',
  'Binance spot (data-api)': 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=BTCUSDT',
  'Binance spot (api)': 'https://api.binance.com/api/v3/ticker/bookTicker?symbol=BTCUSDT',
};
// Which Cloudflare data centre this code runs in, e.g. "colo=ICN loc=KR".
async function whereAmI() {
  try {
    const tr = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace')).text();
    return tr.split('\n').filter((l) => /^(colo|loc)=/.test(l)).join(' ');
  } catch (e) { return String(e.message || e); }
}
// Binance's live streams, listened to from here (read-only).
async function binanceFromHere() {
  const [location, streams] = await Promise.all([whereAmI(), listenAll()]);
  return { location, streams };
}
// Both places at once: the engine (Seoul, where it would matter) and the Worker near the caller.
async function binanceBoth(env) {
  const [here, eng] = await Promise.all([
    binanceFromHere().catch((e) => ({ error: String(e.message || e) })),
    engine(env).fetch('https://engine/binance').then((r) => r.json()).catch((e) => ({ error: String(e.message || e) })),
  ]);
  return { engine: eng, here };
}
// /egress, run in the engine (Tokyo), where a perp feed would be used.
async function egressFromEngine(env) {
  try { return { engine: await (await engine(env).fetch('https://engine/egress')).json() }; }
  catch (e) { return { engineError: String(e.message || e).slice(0, 200) }; }
}
async function probeFromHere() {
  const out = {};
  out.location = await whereAmI();
  for (const [name, u] of Object.entries(PROBE_URLS)) {
    const t0 = Date.now();
    try { const r = await fetch(u); await r.arrayBuffer(); out[name] = { status: r.status, ms: Date.now() - t0 }; }
    catch (e) { out[name] = { error: String(e.message || e).slice(0, 120) }; }
  }
  return out;
}

// ---------- routes ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      const secrets = Object.fromEntries([...SECRET_NAMES, ...OPTIONAL_SECRETS].map((n) => [n, looksSet(env[n])]));
      return Response.json({
        ok: true, env: env.PARADEX_ENV, market: env.MARKET,
        secrets, missing: SECRET_NAMES.filter((n) => !secrets[n]),
        telegramLinked: telegramLinked(env),
        limits: { orderSize: env.ORDER_SIZE, maxPosition: env.MAX_POSITION, maxDailyLoss: env.MAX_DAILY_LOSS, mode: env.EXEC_MODE },
        missingSettings: missingSettings(env),
      });
    }

    // One-time Telegram link: registers this Worker as the bot's webhook, with a secret derived
    // from ADMIN_TOKEN. The token is typed into the page, never put in a URL.
    if (url.pathname === '/setup') {
      if (request.method !== 'POST') {
        return page('Link your Telegram bot', `<p>Paste your <b>Admin token</b> from Apple Passwords, then press the button. This connects your Telegram bot to this DTS bot.</p>
<form method="post"><input type="password" name="token" placeholder="Admin token" autocomplete="off" required><button type="submit">Link Telegram</button></form>`);
      }
      const form = await request.formData().catch(() => null);
      if (!safeEqual(form?.get('token'), env.ADMIN_TOKEN)) return page('Not linked', '<p class="bad">That admin token is not the one set in Cloudflare. Go back and paste it again.</p>');
      if (!looksSet(env.TELEGRAM_BOT_TOKEN)) return page('Not linked', '<p class="bad">The Telegram bot token is not set in Cloudflare yet.</p>');
      const hook = `${url.origin}/telegram`;
      const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: hook, secret_token: await webhookSecret(env), allowed_updates: ['message'], drop_pending_updates: true }),
      });
      const out = await r.json().catch(() => ({}));
      await setCommands(env);
      return out.ok
        ? page('Telegram linked', `<p class="ok">Done. Now open your bot in Telegram and send <b>/start</b>.</p>`)
        : page('Not linked', `<p class="bad">Telegram refused: ${esc(out.description || r.status)}. Check the bot token in Cloudflare.</p>`);
    }

    if (url.pathname === '/probe') {
      // From the Cloudflare location nearest the caller, then from the engine (Seoul, near Paradex).
      const out = { here: await probeFromHere() };
      try { out.engine = await (await engine(env).fetch('https://engine/probe')).json(); } catch (e) { out.engine = { error: String(e.message || e) }; }
      return Response.json(out);
    }

    if (url.pathname === '/binance') {
      // Read-only: public Binance streams, no key. ?json=1 for the raw numbers.
      const r = await binanceBoth(env);
      if (url.searchParams.get('json')) return Response.json(r);
      return new Response(describeBinance(r), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (url.pathname === '/egress') {
      // Read-only: public data, no key. ?json=1 for the raw numbers.
      const r = await egressFromEngine(env);
      if (url.searchParams.get('json')) return Response.json(r);
      return new Response(describeEgress(r), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (url.pathname === '/check') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      const lines = [];
      try {
        await runCheck(paradex(env), env.MARKET, (...a) => lines.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')));
      } catch { /* the failing step is already in lines */ }
      return new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain' } });
    }

    // All incoming webhooks (TradingView/MMT/OpenMarket alerts: /alert, /tick, /signal) are refused unless
    // WEBHOOKS = "on" in wrangler.toml. Nothing is read, stored or forwarded to the engine while off.
    if (['/alert', '/tick', '/signal'].includes(url.pathname) && request.method === 'POST' && env.WEBHOOKS !== 'on') {
      return new Response('webhooks are off (WEBHOOKS in wrangler.toml)', { status: 503 });
    }

    if (url.pathname === '/alert' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      if (!body || !safeEqual(body.secret, env.ALERT_SECRET || env.SIGNAL_SECRET)) return new Response('forbidden', { status: 403 });
      const age = Date.now() - toMs(body.ts);
      if (!(Math.abs(age) <= MAX_ALERT_AGE_MS)) return new Response('stale or missing ts', { status: 400 });
      const { secret, ...rest } = body;
      await alert(env, 'info', `Alert received: ${JSON.stringify(rest)}`);
      return Response.json({ relayed: true });
    }

    // A charting tool's 1-minute bar-close alert on the Binance chart: measures delays and the price gap.
    // "src" names the tool (each gets its own scoreboard in /latency); "ts", its firing time, is optional:
    // without it we still get bar close -> Cloudflare, just not the split. Same secret as signals; never trades.
    // A tool that cannot put a secret in its message (OpenMarket sends its own fixed JSON) proves itself
    // with ?key=TICK_SECRET in the URL instead. That secret opens /tick only: it can never trade.
    if (url.pathname === '/tick' && request.method === 'POST') {
      const edgeAt = Date.now();
      const raw = await request.json().catch(() => null);
      const tool = fromToolPayload(raw);
      const body = tool || raw;
      const allowed = (raw && safeEqual(raw.secret, env.SIGNAL_SECRET)) || safeEqual(url.searchParams.get('key'), env.TICK_SECRET);
      if (!body || !allowed) return new Response('forbidden', { status: 403 });
      const barOpen = toMs(body.bar), tvAt = body.ts === undefined || body.ts === '' ? NaN : toMs(body.ts);
      if (!(Math.abs(edgeAt - barOpen) <= 10 * 60_000)) return new Response('stale or missing bar time', { status: 400 });
      if (Number.isFinite(tvAt) && !(Math.abs(edgeAt - tvAt) <= 5 * 60_000)) return new Response('stale ts', { status: 400 });
      const noPrice = body.price === undefined || body.price === null || body.price === '';   // optional (MMT script alerts have none)
      if (!noPrice && !(Number(body.price) > 0)) return new Response('bad price', { status: 400 });
      const src = String(body.src || 'tradingview').toLowerCase();
      if (!/^[a-z0-9_-]{1,20}$/.test(src)) return new Response('bad src: 1 to 20 of a-z 0-9 _ -', { status: 400 });
      return engine(env).fetch('https://engine/tick', { method: 'POST', body: JSON.stringify({
        src, tvAt, barOpen, interval: String(body.tf ?? '1'), price: noPrice ? null : Number(body.price), edgeAt, edgeColo: request.cf?.colo,
        // where the tool's webhook comes from (Cloudflare's own lookup of the sender's address): information only
        from: { org: request.cf?.asOrganization, city: request.cf?.city, country: request.cf?.country, colo: request.cf?.colo } }) });
    }

    if (url.pathname === '/signal' && request.method === 'POST') {
      const edgeAt = Date.now();
      const body = await request.json().catch(() => null);
      if (!body || !safeEqual(body.secret, env.SIGNAL_SECRET)) return new Response('forbidden', { status: 403 });
      const age = Date.now() - toMs(body.ts);
      if (!(Math.abs(age) <= MAX_ALERT_AGE_MS)) return new Response('stale or missing ts', { status: 400 });
      const id = String(body.id || '');
      if (!/^[A-Za-z0-9._:-]{1,48}$/.test(id)) return new Response('bad id: 1 to 48 of A-Z a-z 0-9 . _ : -', { status: 400 });
      if (!['long', 'short', 'flat'].includes(body.side)) return new Response('bad side: long, short or flat', { status: 400 });
      // tvAt: when TradingView fired ({{timenow}}, to the second); edgeAt: when Cloudflare received it.
      const sig = { id, side: body.side, source: body.source, tvAt: toMs(body.ts), edgeAt, edgeColo: request.cf?.colo };
      if (body.price !== undefined) { if (!(Number(body.price) > 0)) return new Response('bad price', { status: 400 }); sig.price = Number(body.price); }
      if (body.size !== undefined) {
        if (!(Number(body.size) > 0)) return new Response('bad size', { status: 400 });
        if (!(Number(body.size) <= Number(env.MAX_POSITION))) return new Response('size above MAX_POSITION', { status: 400 });
        sig.size = String(body.size);
      }
      return engine(env).fetch('https://engine/signal', { method: 'POST', body: JSON.stringify(sig) });
    }

    if (url.pathname === '/version') {
      return new Response(await versionsNow(env), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (url.pathname === '/feed') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      return engine(env).fetch(`https://engine/feed${url.search}`);
    }

    if (url.pathname === '/quotes') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      return engine(env).fetch(`https://engine/quotes${url.search}`);
    }

    if (url.pathname === '/h1/export') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      // ?region=apac-ne (and &slot=3 if it had one) reads a retired engine's saved rows, kept H1_KEEP_DAYS
      // after a move. No slot = the engine that had none.
      const region = url.searchParams.get('region'), oldSlot = url.searchParams.get('slot') || '';
      const target = region && /^[a-z-]{2,12}$/.test(region) ? env.ENGINE.get(env.ENGINE.idFromName(engineName({ ...env, ENGINE_REGION: region, ENGINE_SLOT: oldSlot }))) : engine(env);
      return target.fetch(`https://engine/h1/export${url.search}`);
    }

    // PR #113: the bot's commands from the DTS app (Commands tab). Same code as Telegram (runCommand); the
    // answers come back to the app. Risk commands and the heavy studies need Face ID in the last 5 minutes.
    if (url.pathname.startsWith('/m/api/cmd') || url.pathname === '/m/api/export') {
      const store = appStore(env);
      if (!store) return Response.json({ error: 'The app store (APP binding) is not deployed yet.' }, { status: 503 });
      return appCommand(request, env, store, url);
    }
    // PR #109: the DTS app (home-screen web app): set up, passkey sign-in, its icon. Never trades.
    if (url.pathname === '/m' || url.pathname.startsWith('/m/')) {
      const store = appStore(env);
      if (!store) return new Response('The app store (APP binding) is not deployed yet.', { status: 503 });
      return handleApp(request, env, store, url);
    }

    // The trade dashboard (PR #63): a Telegram Mini App, opened from the bot's Dashboard button. The page
    // itself holds no data; /app/data answers only to Telegram's signed launch data from an allowed user.
    // Read-only: there is no route here that trades.
    if (url.pathname === '/app') {
      return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
    }
    // PR #66: the live push, 4 frames a second, for a valid ticket from /app/data. Read-only: what the page
    // sends is ignored.
    if (url.pathname === '/app/ws') {
      if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
      const ticket = url.searchParams.get('ticket');
      const okTicket = (await checkTicket(env.TELEGRAM_BOT_TOKEN, ticket, { allowedIds: allowedUsers(env) }))
        || (Boolean(env.ADMIN_TOKEN) && await checkTicket(APP_TICKET_KEY(env), ticket, { allowedIds: ['app'] }));   // PR #109: signed in by the app
      if (!okTicket) return new Response('forbidden', { status: 403 });
      const book = parseBook(url.searchParams.get('book'));
      return engine(env).fetch(`https://engine/live${book === 'pro' ? '' : `?book=${book}`}`, { headers: { upgrade: 'websocket' } });
    }
    if (url.pathname === '/app/data') {
      // PR #66: the page asks every second; it reads the pause flag on every 10th ask only (lite=1 the others),
      // and the order view does not need it.
      const lite = url.searchParams.get('lite') === '1' || url.searchParams.get('view') === 'orders';
      const initData = request.headers.get('x-telegram-init-data');
      let who;
      if (initData) who = await checkInitData(initData, { botToken: env.TELEGRAM_BOT_TOKEN, allowedIds: allowedUsers(env) });
      else {
        // PR #109: opened in the DTS app: the passkey sign-in cookie. The store (removed passkey?) is read on the
        // full asks only, so the 1 s polls stay cheap.
        const store = appStore(env);
        const u = store ? await appUser(request, env, store, { checkStore: !lite }) : { ok: false };
        if (!u.ok) return Response.json({ error: 'Sign in to the DTS app', signin: true }, { status: 401, headers: { 'cache-control': 'no-store' } });
        who = { ok: true, userId: 'app', app: true };
      }
      if (!who.ok) return Response.json({ error: who.why }, { status: 403, headers: { 'cache-control': 'no-store' } });
      const q = new URLSearchParams();
      for (const k of ['from', 'to', 'step', 'tf', 'view', 'book', 'same']) if (url.searchParams.get(k)) q.set(k, url.searchParams.get(k));
      const [r, ctl] = await Promise.all([engine(env).fetch(`https://engine/chart?${q}`), lite ? null : controlCall(env, '').catch(() => null)]);
      const j = await r.json();
      if (j.live && !lite) j.live.paused = ctl ? Boolean(ctl.halted) : null;
      // PR #66: a 5-minute ticket for the live push (/app/ws), on the full asks.
      if (!lite && r.ok) j.ws = await makeTicket(who.app ? APP_TICKET_KEY(env) : env.TELEGRAM_BOT_TOKEN, who.userId);
      return Response.json(j, { status: r.status, headers: { 'cache-control': 'no-store' } });
    }

    if (url.pathname === '/engine') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      return engine(env).fetch('https://engine/state');
    }

    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (!safeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), await webhookSecret(env))) return new Response('forbidden', { status: 403 });
      const update = await request.json().catch(() => ({}));
      const msg = update.message;
      if (!msg) return new Response('ignored');
      const first = (msg.text || '').trim().split(/\s+/)[0].replace(/@\w+$/, '');
      // Not linked yet: /start answers with the numbers the owner gives Claude. Nothing else works.
      if (!telegramLinked(env)) {
        if (first === '/start') {
          await telegram(env, `Hello. To finish linking, give Claude these two numbers:\nChat number: ${msg.chat?.id}\nUser number: ${msg.from?.id}\nUntil then this bot obeys no command.`, msg.chat?.id);
        }
        return new Response('not linked');
      }
      // Allowed chat AND allowed sender (review D8): anyone added to the chat cannot command the bot.
      if (String(msg.chat?.id) !== String(env.TELEGRAM_CHAT_ID) || !allowedUsers(env).includes(String(msg.from?.id))) return new Response('ignored');
      const cmd = first;
      const inAt = Date.now();
      try {
        if (cmd === '/start' || cmd === '/help') {
          await setCommands(env);                                  // refreshes the menu after an update
          await dashboardButton(env, url.origin);                  // PR #63: the Dashboard button next to the message box
          await telegram(env, 'Linked. Commands: /status, /check, /spread, /latency, /binance, /feed, /version, /killall, /flatten, /resume, /latencytest, /placeprobe, /egress, /quotes, /replay [hours], /export [hours], /flow [hours], /oi, /dashboard, /app.');
        }
        if (cmd === '/dashboard') {
          // PR #63: the trade dashboard (read-only). Sets the chat's Dashboard button and sends one to tap.
          const ok = await dashboardButton(env, url.origin);
          const sent = await telegramButton(env, 'Trade dashboard (read-only): prices, paper quotes and paper fills. Tap the button below, or the Dashboard button next to the message box.',
            { text: '📈 Open dashboard', web_app: { url: `${url.origin}/app` } });
          if (!sent || !ok) await telegram(env, `Telegram refused the dashboard button${ok ? '' : ' (menu)'}. It works only in a private chat with the bot.`);
        }
        if (cmd === '/app') {
          // PR #109: a one-time link (10 min) to set up the DTS app on the iPhone with a passkey (Face ID).
          const store = appStore(env);
          if (!store) await telegram(env, 'The app is not deployed yet (APP binding missing).');
          else await telegram(env, `Set up the DTS app on your iPhone (works once, for 10 minutes):\n${await createEnrolLink(store, url.origin)}\n\nOpen it in Safari (in Telegram: tap ⋯ then Open in Safari), tap "Set up with Face ID", then Share → Add to Home Screen. Telegram keeps working as before.`);
        }
        await runCommand(env, msg.text || '', { text: (t) => telegram(env, t), pre: (t) => telegram(env, `<pre>${esc(t)}</pre>`, env.TELEGRAM_CHAT_ID, 'HTML') });
      } catch (e) {
        await telegram(env, `${cmd} FAILED: ${String(e.message || e).slice(0, 300)}`);
      }
      // Side path timings: command in = Telegram's stamp (to the second) -> here; reply sent = our
      // answer, from receiving the command to Telegram accepting the reply. Never blocks the reply.
      const sendMs = Date.now() - inAt, inMs = Number(msg.date) > 0 ? Math.max(0, inAt - Number(msg.date) * 1000) : null;
      // /binance and /egress listen for seconds on purpose: left out, so they do not skew the reply times.
      if (cmd !== '/binance' && cmd !== '/egress') {
        try { await engine(env).fetch('https://engine/tg', { method: 'POST', body: JSON.stringify({ inMs, sendMs }) }); } catch { /* measurement only */ }
      }
      return new Response('ok');
    }

    return new Response('not found', { status: 404 });
  },

  // PR #114: the Worker's cron (every 10 min, wrangler.toml [triggers]): the long-term archive. Whole hours the engine
  // still keeps go to the private R2 bucket, oldest first. The engine only answers short read calls; the compressing
  // and uploading happen here, off the trading thread.
  async scheduled(event, env, ctx) {
    if (!env.ARCHIVE && !env.RESEARCH) return;   // no bucket bound yet: nothing to do
    const readRange = async (prefix, from, to) => {
      const r = await engine(env).fetch(`https://engine/archive/read?prefix=${encodeURIComponent(prefix)}&from=${from}&to=${to}`);
      if (!r.ok) throw new Error(`engine read ${prefix} -> HTTP ${r.status}`);
      return r.json();
    };
    ctx.waitUntil(runArchive({ sources: SOURCES, env, readRange, now: event?.scheduledTime || Date.now(), version: VERSION })
      .then(async (report) => {
        console.log(JSON.stringify({ event: 'archive.run', report }));
        // The last run's report, so /archive can show a source that keeps failing (e.g. a venue refusing us).
        if (env.ARCHIVE) await env.ARCHIVE.put(LAST_RUN_KEY, JSON.stringify({ at: Date.now(), report }), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
        // Only our own recording warns: it is the one that can be lost (7 days). History sources just retry.
        const failed = report.filter((r) => r.error && SOURCES.find((x) => x.id === r.source)?.kind === 'recorder');
        // At most one warning an hour (the first run of the hour), so a lasting problem doesn't flood the phone.
        if (failed.length && new Date().getUTCMinutes() < 10) {
          await alert(env, 'warning', `Archive: could not save to R2 (${failed.map((r) => `${r.source}: ${r.error}`).join('; ')}). It retries every 10 min; hours stay in the engine for 7 days.`);
        }
      }));
  },
};
