// engine.js: the Engine Durable Object (Tokyo): feeds, paper books, Track A executor, risk guard, reconcile.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { DurableObject } from 'cloudflare:workers';
import { BASES } from './paradex-client.js';
import { specFromEnv, SPEC_REFRESH_MS } from './market-spec.js';
import { warmPedersen } from './paradex-sign.js';
import { executeSignal, signedPosition, DEFAULTS } from './executor.js';
import { toInt8, fromInt8 } from './paradex-client.js';
import { syncDisasterStop, describeStop, DEFAULT_STOP_BPS } from './disaster.js';
import { takeSample, summarise, describeNow, pingParadex, timedClient, timingLine, priceLine, binanceSymbol, SAMPLE_PREFIX, KEEP_MS, TICK_PREFIX, ORDER_PREFIX, TG_PREFIX, tickDelays, summariseTicks, describeTicks, markGaps, markWatchStep, describeMark, shortReport, latencyReport, moduleReport } from './market-watch.js';
import { BusyGauge, describeBusy } from './busy.js';
import { DeskLink, describeDesk } from './desk-link.js';
import { HubViewer } from './hub-viewer.js';
import { DepthSizer, describeDepthSize } from './depth-size.js';
import { Observer, h1Config, restBooks, snapshotsCsv, tradesCsv, H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, h1Key } from './recorder.js';
import { describeFeed, placeLabel } from './reports/feed.js';
import { egressProbe } from './egress-probe.js';
import { runLatencyTest, describeLatencyTest, LATENCY_TEST_MAX_CYCLES, RETAIL_TEST_MAX_CYCLES } from './latency-test.js';
import { Maker, marketFromFeed, attachMaker, describeMaker, describeBooks } from './maker.js';
import { quoteConfig } from './quoter.js';
import { runningBooks } from './books.js';
import { PaperOms } from './paper-oms.js';
import { runningSlots, STRATEGIES } from './slots.js';
import { Portfolio } from './portfolio.js';
import { StrategyRunner, attachRunner, describeStrategies } from './runner.js';
import { runDataJob, minuteReader, jobSettings, deskCovers, JOB_PREFIXES } from './data-run.js';
import { parseHours, window, fileName, mb, EXPORT_MAX_HOURS, REPLAY_MAX_HOURS, TELEGRAM_FILE_MAX } from './data-jobs.js';
import { LivePush } from './live-push.js';
import { chartData, liveForView, livePanel, backfillSummaries, acctRow, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX, BOOKS, BOOK_LABEL, parseBook, bookStarts, sameStart } from './dashboard.js';
import { DTS_PREFIXES } from './archive/source-dts.js';
import { BINANCE_LIVE_PREFIXES } from './archive/source-binance-live.js';
import { PARADEX_BOOK_PREFIXES } from './archive/source-paradex-book.js';
import { appStore, controlCall, engineId, esc, looksSet, paradex, placeProbe, retailParadex, versionInfo, timed } from './common.js';
import { binanceFromHere, probeFromHere, whereAmI } from './probes.js';
import { alert, telegram, telegramFile, telegramPre } from './telegram.js';
import { LEDGER_NAMES, ledgerPrefix, paperLedgerHooks, fanOutHooks, paradexPosition, paradexOpenOrders } from './ledger.js';
import { LOGS, LOG_PREFIX, captureConsole, describeLogs } from './logbook.js';
import { VERSION } from './version.js';
import { H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX } from './depth-rec.js';
import { compareAccount } from './reconcile.js';
import { Indicators, IND_KEY } from './indicators.js';

// Track A engine: one per market. Signals are queued by fetch and executed one at a time
// in the alarm handler (alarms never overlap). Latest signal wins: older queued signals are
// skipped, because the strategy only cares about the position it should hold now.
export const execConfig = (env) => ({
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
export const RECONCILE_MS = 60_000;
export const RETRY_MS = 10_000;              // a signal that could not start is retried this soon
export const MAX_START_TRIES = 3;
export const SIGNAL_HOLD_MAX_MS = 20 * 60_000;   // PR #61: a signal waits at most this long for a Paradex release to end
export const SEEN_TTL_MS = 7 * 86_400_000;   // idempotency keys kept 7 days
export const stopBps = (env) => Number(env.DISASTER_STOP_BPS || DEFAULT_STOP_BPS);

// Settings the Engine refuses to trade without (review D2, D6).
export function missingSettings(env) {
  const miss = [];
  if (!(Number(env.MAX_POSITION) > 0)) miss.push('MAX_POSITION');
  if (!(Number(env.MAX_DAILY_LOSS) > 0)) miss.push('MAX_DAILY_LOSS');
  if (env.PARADEX_ENV === 'prod' && !env.PARADEX_KILL_PRIVATE_KEY) miss.push('PARADEX_KILL_PRIVATE_KEY (required on prod)');
  return miss;
}

export class Engine extends DurableObject {
  // When this copy of the engine started: it restarts on each deploy (up to 5 min later) or eviction.
  bornAt = Date.now();

  // PR #122: every console line of the engine is also kept for the technical log (logbook.js), and each start
  // (a deploy, up to 5 min later, or an eviction) is one line of it.
  constructor(ctx, env) {
    super(ctx, env);
    captureConsole('engine');
    console.log(JSON.stringify({ event: 'engine.start', level: 'warning', version: VERSION, cfVersion: env?.CF_VERSION_METADATA?.id ?? null, cfAt: env?.CF_VERSION_METADATA?.timestamp ?? null }));
  }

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

  // H1: the read-only live feed (recorder.js), started here and kept running while the engine is in
  // memory. The minute alarm restarts it after a deploy or an eviction. It never trades.
  ensureFeed() {
    const cfg = h1Config(this.env);
    if (!cfg.on) { this._busy?.stop(); this._busy = null; this._h1?.stop(); this._h1 = null; this._makers = {}; return null; }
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
        // PR #123: the same minute also goes to the desk Worker's Recorder, in the background (desk-link.js).
        this.deskLink()?.send(entries);
        for (const prefix of [H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.keepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
        // PR #122: the exchange-style records (one prefix per account) and the technical log, kept like the rows.
        for (const prefix of [...LEDGER_NAMES.map(ledgerPrefix), LOG_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.keepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
        // PR #116: Binance trades are kept a shorter time (H1_BINANCE_TRADES_KEEP_HOURS); the archive has them by then.
        for (const prefix of [H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.binanceKeepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
        // PR #124: the order book rows are kept H1_DEPTH_KEEP_HOURS (48 h); the archive has them by then.
        for (const prefix of [H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX]) {
          const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.depthKeepMs), limit: 128 })).keys()];
          if (old.length) await st.delete(old);
        }
      },
    }).start();
    // PR #122: our real account's exchange-style records (orders and fills from Paradex's private channels).
    if (loggedIn) this._h1.ledger('paradex');
    // PR #119: the 1-hour depth size test (depth-size.js), read-only: counts Paradex book changes and their
    // size in memory, saves nothing; stops by itself after 3 h. Shown by /depthsize.
    this._depth ||= new DepthSizer();
    this._h1.feed.depthSize = this._depth;
    // Step 2 (PR #60), SHADOW ONLY: the quoting loop on paper orders (paper-oms.js has no network and no
    // keys). It is never given a Paradex client, so it cannot place, change or cancel a real order.
    // PR #118: the paper books come from one table (books.js): Pro only, Pro + RPI, No hanging exit, Pro + RPI no
    // hanging exit. Each is the same quoting with a few settings changed, on its own paper order book.
    this._makers = {};
    // PR #147: one market spec (tick, size step, minimum order value) for every paper order of this engine
    // (market-spec.js). Starts from QUOTE_TICK; refreshSpec() reads Paradex's own at start and once an hour. When
    // Paradex changes its tick, the books follow it at once (their cfg.tick), the slots read it on every step.
    const spec = this._spec = specFromEnv(env);
    if (quoteConfig(env).mode === 'shadow') {
      for (const b of runningBooks(env)) {
        const c = quoteConfig({ ...env, ...b.env });
        const maker = new Maker(c, { market: marketFromFeed(this._h1),
          oms: new PaperOms(b.rpi ? { makerFeeBps: c.makerFeeBps, rpiFeeBps: c.rpiFeeBps } : { makerFeeBps: c.makerFeeBps }),
          log: b.id === 'pro' ? (e) => console.log(JSON.stringify(e)) : (e) => console.log(JSON.stringify({ ...e, book: b.id })) });
        // The main book records into the Observer itself; the others into their own book (obs.addBook, PR #94).
        if (b.id === 'pro') attachMaker(this._h1, maker); else attachMaker(this._h1, maker, this._h1.addBook(b.id));
        maker.oms.records = paperLedgerHooks(this._h1.ledger(b.id));   // PR #122: its exchange-style records
        this._makers[b.id] = maker;
        spec.listeners.add((sp) => { maker.cfg.tick = sp.tick; });
      }
    }
    // PR #130: the strategy slots of the portfolio design (slots.js), PAPER ONLY: each its own paper order book (no
    // network, no keys) and its own exchange-style records (h1r:<slot>:). Same market view and paper fill rules as the books.
    // Build step 3: the slots marked account 'portfolio' share one paper account (portfolio.js: shared trades, account
    // limits, self-trade guard) and write into its records too (h1r:pf:). Drill slots never run here (slots.js).
    this._runners = {};
    this._portfolio = null;
    const slots = runningSlots(env);
    const log = (e) => console.log(JSON.stringify(e));
    if (slots.some((s) => s.account === 'portfolio')) this._portfolio = new Portfolio(undefined, { log });
    // PR #148: the shared indicators (indicators.js), fed once for all slots: the Binance reference at every tick
    // (added before the slots' ticks, so a slot sees this tick's close) and every Paradex trade. The minute closes
    // saved before a restart are read back in the background (alarm() saves them once a minute).
    this._ind = null;
    if (slots.length) {
      const ind = this._ind = new Indicators(), f = this._h1.feed;
      this._h1.runners.add((t) => ind.onRef(t, f.reference(t)?.price));
      f.tradeListeners.add((tr) => ind.onTrade(tr));
      this.ctx.storage.get(IND_KEY).then((saved) => {
        const n = ind.load(saved, Date.now());
        if (n) console.log(JSON.stringify({ event: 'ind.loaded', closes: n }));
      }).catch(() => {});
    }
    for (const s of slots) {
      const qc = quoteConfig(env);
      const oms = new PaperOms({ makerFeeBps: qc.makerFeeBps, idPrefix: s.id });
      const pf = s.account === 'portfolio' ? this._portfolio : null;
      const runner = new StrategyRunner(s, { strategy: STRATEGIES[s.strategy], market: marketFromFeed(this._h1), oms, bookCross: qc.bookCross, log, account: pf, spec, ind: this._ind });
      oms.records = pf ? fanOutHooks(paperLedgerHooks(this._h1.ledger(s.id)), paperLedgerHooks(this._h1.ledger(pf.id))) : paperLedgerHooks(this._h1.ledger(s.id));
      attachRunner(this._h1, runner);
      this._runners[s.id] = runner;
    }
    return this._h1;
  }

  // PR #147: read Paradex's market settings (GET /v1/markets, public: no key, no account) into the engine's spec.
  // A failed read keeps the values in force; it is tried again at the next minute's alarm.
  async refreshSpec(fetchFn = fetch) {
    const sp = this._spec;
    if (!sp || this._specReading) return null;
    this._specReading = true;
    try {
      const base = BASES[this.env.PARADEX_ENV || 'prod'] || BASES.prod;
      const r = await fetchFn(`${base}/markets?market=${encodeURIComponent(sp.market)}`, { headers: { 'User-Agent': 'dts-bot (Cloudflare Workers)' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const m = (j?.results || []).find((x) => x.symbol === sp.market) || j?.results?.[0];
      const before = { tick: sp.tick, step: sp.step };
      const changed = sp.update(m);
      console.log(JSON.stringify({ event: 'spec.read', market: sp.market, tick: sp.tick, step: sp.step, minNotional: sp.minNotional, changed, before }));
      return sp;
    } catch (e) {
      console.log(JSON.stringify({ event: 'spec.read_failed', error: String(e.message || e) }));
      return null;
    } finally { this._specReading = false; }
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
  // PR #123: the link to the desk Worker's Recorder (dts-desk), or null when DESK_COPY is not "on" or the binding
  // is missing. The Recorder sits near the engine (same location hint). Nothing here waits on it.
  deskLink() {
    const env = this.env;
    if (env.DESK_COPY !== 'on' || !env.DESK_RECORDER) return null;
    if (!this._desk) {
      const cfg = h1Config(env);
      this._desk = new DeskLink({ call: (entries, keep) => this.deskStub().put(entries, keep), keep: { keepMs: cfg.keepMs, shortKeepMs: cfg.binanceKeepMs, depthKeepMs: cfg.depthKeepMs },
        log: (e) => console.log(JSON.stringify(e)) });
    }
    return this._desk;
  }
  deskStub() {
    const env = this.env;
    return env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName('recorder'), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
  }
  // PR #125: the desk's Recorder when it holds the whole window [from, now) of rows and trades and every saved
  // minute has reached it; otherwise null (the job runs here, as before). One short call; never throws.
  async deskForJob(from) {
    const link = this.deskLink();
    if (!link || !link.idle()) return null;
    try {
      const stub = this.deskStub();
      return deskCovers(await stub.coverage(), JOB_PREFIXES, from) ? stub : null;
    } catch { return null; }
  }
  // PR #128: the dashboard reads through the desk Worker when DESK_DASHBOARD is "on" (the hub is the Recorder class's
  // "live" object: same class, its own object and thread, next to the engine).
  deskLiveOn() { return this.env.DESK_DASHBOARD === 'on' && Boolean(this.env.DESK_RECORDER); }
  deskHub() {
    const env = this.env;
    return env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName('live'), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
  }
  makerFor(book) { return this._makers?.[book === 'rpi' || book === 'nohang' || book === 'rpinohang' ? book : 'pro'] ?? null; }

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
      if (!DTS_PREFIXES.includes(prefix) && !BINANCE_LIVE_PREFIXES.includes(prefix) && !PARADEX_BOOK_PREFIXES.includes(prefix)) return Response.json({ error: 'prefix not archived' }, { status: 400 });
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
    // PR #122: the Worker hands over its own log lines (commands, alerts, app) at the end of each request.
    if (url.pathname === '/log' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      LOGS.addRows(Array.isArray(body?.rows) ? body.rows.slice(0, 2000) : []);
      return Response.json({ ok: true });
    }
    // PR #122, read-only: the /logs answer (last hour of the technical log: counts, latest warnings and errors).
    if (url.pathname === '/logs') {
      const hours = Math.min(24, Math.max(1, Number(url.searchParams.get('hours')) || 1));
      const from = Date.now() - hours * 3_600_000;
      const saved = [...(await st.list({ prefix: LOG_PREFIX, start: h1Key(LOG_PREFIX, from - (from % 60_000)) })).values()].flatMap((v) => v?.rows || []);
      const rows = [...saved, ...LOGS.lines].filter((r) => r[0] >= from);
      return new Response(describeLogs(rows, { hours }));
    }
    // PR #122, read-only: Paradex's own history of our account (fills, orders) for one window of at most one hour,
    // for the archive (archive/source-paradex-account.js). GET calls only, with the login token.
    if (url.pathname === '/archive/account') {
      const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
      if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || to - from > 3_600_000) return Response.json({ error: 'bad window' }, { status: 400 });
      if (!looksSet(this.env.PARADEX_ACCOUNT) || !looksSet(this.env.PARADEX_PRIVATE_KEY)) return Response.json({ error: 'no Paradex keys' }, { status: 400 });
      const px = this.px(), m = encodeURIComponent(this.env.MARKET);
      const pages = async (path) => {
        const out = [];
        let cursor = null;
        for (let i = 0; i < 50; i++) {
          const j = await px.priv('GET', `${path}?market=${m}&start_at=${from}&end_at=${to - 1}&page_size=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
          for (const x of j?.results || []) out.push(x);
          cursor = j?.next || null;
          if (!cursor || !(j?.results || []).length) break;
        }
        return out;
      };
      try {
        return Response.json({ fills: await pages('/fills'), orders: await pages('/orders-history') });
      } catch (e) {
        return Response.json({ error: String(e?.message || e).slice(0, 200) }, { status: 502 });
      }
    }
    if (url.pathname === '/depthsize') {
      // PR #119, read-only: the depth size test (counts in memory only).
      this.ensureFeed();
      const m = this._depth ? await this._depth.measure() : null;
      if (url.searchParams.get('json')) return Response.json(m);
      return new Response(describeDepthSize(m), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (url.pathname === '/feed') {
      const h = this.ensureFeed();
      if (!h) return new Response(describeFeed(null), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const lags = h.leadLag();
      if (url.searchParams.get('json')) {
        const drop = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'curve').map(([k, x]) => [k, drop(x)])) : v);
        const slim = drop(lags);
        return Response.json({ ...h.status(), leadLag: slim, busy: this._busy?.status() ?? null, desk: this.deskLink()?.status() ?? null });
      }
      // Both books over REST at the same moment, to check the live binary feed against.
      const cfg = h1Config(this.env);
      const base = BASES[cfg.env] || BASES.prod;
      // The REST check, 5 round trips to Paradex with its clock vs ours, and 5 reads of the pause flag
      // (the Control object, read before every new order), for the latency budget.
      let ctrl = null;
      // PR #137: each check has a time limit, so /feed always answers (a slow part shows as missing).
      const [rest] = await Promise.all([
        timed(restBooks({ base, market: cfg.market, depthUsd: cfg.depthUsd }), 5000, 'paradex books').catch(() => null),
        timed(this.controlPing(), 5000, 'pause flag').then((c) => { ctrl = c; }).catch(() => null),
      ]);
      // The Paradex pings run alone, after the rest: nothing else in flight, so each timing is cleaner
      // (a Worker's clock only moves when a request finishes).
      const ping = await timed(pingParadex(base, { n: 7, fetchFn: (u, i) => fetch(u, i) }), 5000, 'paradex pings').catch(() => null);
      // PR #125: since when the desk holds everything (/replay, /flow, /export and the archive read there after that).
      const cov = this.deskLink() ? await timed(this.deskStub().coverage(), 3000, 'desk').catch(() => null) : null;
      return new Response(`${describeFeed(h.status(), lags, rest, ping, ctrl)}\n\n${describeBusy(this._busy?.status())}\n${describeDesk(this.deskLink()?.status(), cov)}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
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
      // PR #125: computed in the desk Worker when it holds the whole window, else here as before (data-run.js).
      const kind = isFlow ? 'flow' : isReplay ? 'replay' : 'export';
      const desk = await this.deskForJob(from);
      const args = { kind, from, to, settings: jobSettings(env) };
      const run = desk ? desk.job(args)
        : runDataJob({ ...args, readMinutes: minuteReader((o) => st.list(o)) });
      const job = run.then(async (out) => {
        if (out.text != null) return sendPre(out.text);
        const sent = [];
        for (const f of out.files || []) {
          if (!f.lines) { sent.push(`${f.kind}: none saved in that window`); continue; }
          if (f.tooBig || f.size > TELEGRAM_FILE_MAX) { sent.push(`${f.kind}: ${mb(f.size)}, too big for Telegram: ask for fewer hours`); continue; }
          const ok = await telegramFile(env, fileName(f.kind, from, to), f.bytes,
            `${f.kind === 'rows' ? '100 ms rows' : 'Paradex trades'}: ${f.lines.toLocaleString('en-US')} lines, ${f.minutes} min, ${mb(f.size)} (gzip CSV)`);
          sent.push(`${f.kind}: ${ok ? 'sent' : 'Telegram refused the file'}`);
        }
        if (sent.some((x) => !x.endsWith('sent'))) await telegram(env, `Export: ${sent.join('; ')}.`);
      });
      this._dataJob = job
        .catch((e) => {
          const what = `${isFlow ? 'Flow study' : isReplay ? 'Replay' : 'Export'} FAILED: ${String(e.message || e).slice(0, 200)}`;
          if (toApp) appStore(env).cmdDone(id, what, false).catch(() => {});
          return alert(env, 'warning', what);
        })
        .finally(() => { this._dataJob = null; });
      return Response.json({ started: true, hours, where: desk ? 'desk' : 'engine' });
    }
    // PR #113: the DTS app's Download buttons: one gzip CSV (rows or trades) straight back, no Telegram.
    // One data job at a time, like /export.
    if (url.pathname === '/exportfile') {
      if (this._dataJob) return Response.json({ refused: 'a /replay, /flow or /export is already running' }, { status: 409 });
      const kind = url.searchParams.get('kind') === 'trades' ? 'trades' : 'rows';
      const hours = parseHours(url.searchParams.get('hours'), 2, EXPORT_MAX_HOURS);
      const { from, to } = window(hours);
      // PR #125: read and compressed in the desk Worker when it holds the whole window, else here as before.
      const desk = await this.deskForJob(from);
      const args = { kind: 'file', fileKind: kind, from, to };
      const job = (desk ? desk.job(args) : runDataJob({ ...args, readMinutes: minuteReader((o) => st.list(o)) })).then((o) => o.files[0]);
      this._dataJob = job.catch(() => null).finally(() => { this._dataJob = null; });
      const f = await job;
      if (f.tooBig) return Response.json({ refused: `${mb(f.size)}: too big, ask for fewer hours` }, { status: 413 });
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
    if (url.pathname === '/strategies') {
      // PR #130: the strategy slots (paper only): what each wants and how it did. ?json=1 for the raw numbers.
      this.ensureFeed();
      const runners = Object.values(this._runners || {}), list = runners.map((r) => r.status());
      const pfRunner = runners.find((r) => r.account), account = pfRunner ? this._portfolio.status(Date.now(), list[runners.indexOf(pfRunner)].mark) : null;
      if (url.searchParams.get('json')) return Response.json(account ? { slots: list, account } : list);
      return new Response(describeStrategies(list, account, this._ind?.describe(Date.now())), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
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
    // PR #128: the live push through the desk Worker's live hub. The Worker connects the page to the hub first, then
    // calls this: the engine sends its frames (the same 4 a second) to the hub, which passes them to every page
    // watching. One remote viewer here, however many pages there; it stops when the hub says nobody watches.
    if (url.pathname === '/live/start') {
      if (!this.deskLiveOn()) return Response.json({ refused: 'DESK_DASHBOARD is not "on" or the desk binding is missing' }, { status: 409 });
      this.ensureFeed();
      const book = parseBook(url.searchParams.get('book'));
      this._pushes ||= {};
      this._pushes[book] ||= new LivePush(() => ({ obs: this._h1, maker: this.makerFor(book), rec: this._h1?.book(book) ?? null }));
      this._hubs ||= {};
      const push = this._pushes[book];
      if (!this._hubs[book] || !push.clients.has(this._hubs[book])) {
        this._hubs[book] = new HubViewer({ send: (msg) => this.deskHub().frame(book, msg), drop: (v) => push.drop(v) });
        push.add(this._hubs[book]);
      }
      return Response.json({ started: true, book });
    }
    // Dashboard (PR #63), read-only: prices, paper quotes and fills between two times, and the side panel.
    if (url.pathname === '/chart') {
      const h = this.ensureFeed();
      const now = Date.now();
      try {
        // PR #66: ?view=orders = every paper order between from and to (at most 2 h); ?view=perf = the tuning screen.
        // PR #94: ?book=rpi = the "Pro + RPI" paper book, PR #100: ?book=nohang = "No hanging exit"; otherwise
        // "Pro only" (the main one). PR #65: ?tf=1m|15m|1h|4h|1D = candles per timeframe (UTC+1).
        const q = Object.fromEntries(['view', 'tf', 'from', 'to', 'step', 'book'].map((k) => [k, url.searchParams.get(k)]));
        const book = parseBook(q.book);
        const mk = this.makerFor(book);
        const rec = h ? h.book(book) : null;
        const live = rec ? rec.unsaved() : null;
        const cfg = mk ? { maxPosition: mk.cfg.maxPosition, lot: mk.cfg.lot } : null;
        // PR #103 (Thierry): ?same=1 = "same start": every view cut to start when the youngest running book started.
        const same = url.searchParams.get('same') === '1' ? await this.sameStart(now) : null;
        const since = same?.since ?? null;
        const panel = async () => ({ ...livePanel(h, mk, now, await this.riskPanel()), book, books: { rpi: Boolean(this._makers?.rpi), nohang: Boolean(this._makers?.nohang), rpinohang: Boolean(this._makers?.rpinohang) }, same });
        const resting = q.view === 'orders' && mk ? mk.oms.resting() : [];
        // PR #128: ?part=live = only what the engine alone knows (the minute not saved yet, the side panel, the paper
        // book now). The Worker then has the saved minutes read in the desk Worker (dts-desk), off this thread.
        if (url.searchParams.get('part') === 'live') {
          return Response.json({ now, live: liveForView(q, live), panel: q.view === 'orders' ? null : await panel(), cfg, resting, since, lot: cfg?.lot ?? null });
        }
        const out = await chartData({ list: (o) => st.list(o), q, now, live, cfg, resting, since });
        if (q.view === 'orders') return Response.json({ ...out, lot: cfg?.lot ?? null });
        return Response.json({ ...out, live: await panel() });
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
    // PR #147: Paradex's tick, size step and minimum order value, read in the background (never awaited here).
    if (this._spec && !this._specReading && (this._spec.readAt == null || Date.now() - this._spec.readAt >= SPEC_REFRESH_MS)) this.refreshSpec();
    // PR #148: the shared indicators' minute closes, so a restart does not start them from nothing (~4 KB).
    if (this._ind?.count()) this.ctx.storage.put(IND_KEY, this._ind.save()).catch(() => {});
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

  // Liquidity watch, every minute: Paradex mid vs mark. One alert when the gap passes MAX_MARK_GAP_BPS
  // (signals would be refused), one when it is back.
  // PR #142: only while the bot is live (not paused). Paused, nothing can trade, so the alert would be noise:
  // the event is written to the technical log only (liquidity.wide / liquidity.normal, muted: 'paused').
  // Pausing while an alert is open: the "back to normal" goes to the log too. Resuming while the gap is still
  // wide: the next minute's check sends the alert. The pause is read only when the gap is wide or an alert is
  // open (one Control read a minute at most, off the trading path).
  async markWatch(s) {
    const st = this.ctx.storage, env = this.env;
    const g = markGaps(s);
    if (g.mid == null) return;
    const limit = Number(env.MAX_MARK_GAP_BPS || 50);
    const wide = Math.abs(g.mid) > limit;
    const was = await st.get('markAlerted');
    const quietWas = await st.get('markQuiet');
    if (!wide && !was && !quietWas) return;
    const paused = await controlCall(env, '').then((c) => Boolean(c?.halted)).catch(() => false);  // unknown = treat as live
    const r = markWatchStep({ wide, alerted: Boolean(was), quiet: Boolean(quietWas), paused });
    const wideText = `LIQUIDITY: Paradex mid is ${g.mid.toFixed(1)} bp from the mark price (limit ${limit}). Signals are refused until it narrows. Spread ${g.spread.toFixed(1)} bp, last trade ${g.last == null ? '?' : g.last.toFixed(1)} bp from mark.`;
    const backText = `LIQUIDITY: back to normal, Paradex mid ${g.mid.toFixed(1)} bp from the mark price.`;
    if (r.log) console.log(JSON.stringify({ event: r.log === 'wide' ? 'liquidity.wide' : 'liquidity.normal', muted: 'paused', mid_bps: Number(g.mid.toFixed(1)), limit_bps: limit, spread_bps: Number(g.spread.toFixed(1)) }));
    if (r.alerted === true) await st.put('markAlerted', Date.now()); else if (r.alerted === false && was) await st.delete('markAlerted');
    if (r.quiet === true) await st.put('markQuiet', Date.now()); else if (r.quiet === false && quietWas) await st.delete('markQuiet');
    if (r.send === 'wide') await alert(env, 'warning', wideText);
    else if (r.send === 'back') await alert(env, 'info', backText);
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
    // PR #122: the real account's position and open orders as Paradex shows them, once a minute (2 GET calls).
    const real = this._h1?.ledgers?.get('paradex');
    if (real) {
      try {
        const [pos, open] = await Promise.all([this.px().positions(), this.px().openOrders(env.MARKET)]);
        const snap = { position: paradexPosition(pos, env.MARKET), open: paradexOpenOrders(open, env.MARKET), t: Date.now() };
        // Live reconciliation (reconcile.js): our records vs Paradex; a difference seen 2 minutes in a row is
        // reported with its numbers and our records adopt Paradex's. Nothing is sent to Paradex.
        const r = compareAccount(real, snap, (this._recon ||= {}));
        if (r.diffs.length) console.log(JSON.stringify({ event: r.alert ? 'reconcile.mismatch' : 'reconcile.pending', level: r.alert ? r.alert.level : 'info', diffs: r.diffs.slice(0, 10) }));
        if (r.alert) await alert(env, r.alert.level, r.alert.text);
        real.setSnapshot(snap);
      } catch (e) {
        console.log(JSON.stringify({ event: 'ledger.account_read_failed', error: String(e.message || e) }));
      }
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
