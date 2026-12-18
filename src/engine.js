// engine.js: the Engine Durable Object (Tokyo): feeds, paper books, Track A executor, risk guard, reconcile.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { DurableObject } from 'cloudflare:workers';
import { BASES } from './paradex-client.js';
import { specFromEnv, SPEC_REFRESH_MS, applyRpiFee } from './market-spec.js';
import { warmPedersen } from './paradex-sign.js';
import { executeSignal, signedPosition, DEFAULTS } from './executor.js';
import { toInt8, fromInt8 } from './paradex-client.js';
import { syncDisasterStop, describeStop, DEFAULT_STOP_BPS, stopCheckAlert } from './disaster.js';
import { takeSample, summarise, describeNow, pingParadex, timedClient, timingLine, priceLine, binanceSymbol, SAMPLE_PREFIX, KEEP_MS, TICK_PREFIX, ORDER_PREFIX, summariseTicks, describeTicks, markGaps, markWatchStep, describeMark, shortReport } from './market-watch.js';
import { BusyGauge } from './busy.js';
import { storeSizes, STORE_EVERY_MS } from './mem-sizes.js';
import { BlackBox, BB_BEAT_MS, BB_STALL_MS, BB_FREEZE_MS, BB_SLOW_MS, safePath } from './blackbox.js';
import { DeskLink } from './desk-link.js';
import { Observer, h1Config, H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, H1_BIN_PERP_BBO_PREFIX, PERP_BBO_KEEP_MS, VENUE_PREFIXES, h1Key } from './recorder.js';
import { placeLabel } from './reports/feed.js';
import { Maker, marketFromFeed, attachMaker } from './maker.js';
import { quoteConfig } from './quoter.js';
import { runningBooks } from './books.js';
import { PaperOms } from './paper-oms.js';
import { runningSlots, STRATEGIES } from './slots.js';
import { Portfolio } from './portfolio.js';
import { StrategyRunner, attachRunner } from './runner.js';
import { deskCovers, JOB_PREFIXES } from './data-run.js';
import { backfillSummaries, acctRow, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX, BOOKS, bookStarts, sameStart, SLOT_VIEWS, slotPrefixes, isSlotView } from './dashboard.js';
import { attachSlotRecords } from './slot-view.js';
import { controlCall, engineId, engineName, looksSet, paradex, refreshLeader, retailParadex, timed } from './common.js';
import { twinActive, twinBeat, TWIN_KEY, TWIN_MS } from './twin-watch.js';
import { whereAmI } from './probes.js';
import { alert, telegram } from './telegram.js';
import { LEDGER_NAMES, ledgerPrefix, paperLedgerHooks, fanOutHooks, paradexPosition, paradexOpenOrders } from './ledger.js';
import { LOG_PREFIX, captureConsole } from './logbook.js';
import { VERSION } from './version.js';
import { H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX } from './depth-rec.js';
import { compareAccount } from './reconcile.js';
import { Indicators, IND_KEY } from './indicators.js';
import { viewFor } from './venue-view.js';
import { ROUTES, EARLY_ROUTES, routeFor } from './engine-routes.js';
import { CroGate, gateVeto, NO_CRO, DEFAULT_PLAN, planOf, paperBalance, levelFromTicket } from './cro.js';
import { croStub } from './cro-do.js';
import { PlaceWatch, RTT_KEY } from './place-watch.js';
import { ProprClient, proprPing } from './propr-client.js';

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
export const CRO_REPORT_MS = 30_000;         // the CRO gets each scope's equity and sends fresh tickets every 30 s (they last 3 min)
// Every paper book and strategy slot the engine starts must obey the CRO: one without its veto is refused (never started).
export function assertCro(x, what) {
  if (!x || x.veto === NO_CRO || !x.veto?.cro) throw new Error(`${what}: started without the CRO veto (refused)`);
}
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
    // PR #153: the black box hears each start too (the desk says whether it was a deploy or a Cloudflare restart).
    // PR #216: written in ensureFeed(), only by the engine that really runs. The constructor also runs for the
    // throwaway copies the hourly /placeprobe wakes (25 an hour) and for the sleeping standby: they wrote ~600
    // "starts" a day, which hid the real restarts (~4-9 a day).
  }

  // PR #153: the black box (blackbox.js): incidents written OUTSIDE the engine, to the desk's "blackbox" object, so they
  // survive a freeze. Null when BLACKBOX is not "on" or the desk binding is missing. Nothing here waits on it.
  bb() {
    const env = this.env;
    if (env?.BLACKBOX !== 'on' || !env.DESK_RECORDER) return null;
    if (!this._bb) {
      const stub = () => env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName('blackbox'), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);
      this._bb = new BlackBox({ send: (rows) => stub().incidents(rows), beat: (b) => stub().beat(b) });
    }
    return this._bb;
  }

  // PR #217: the 10-min memory count stops with the feed (feed off, stood down, retired).
  stopMemCount() { if (this._memTimer) { clearInterval(this._memTimer); this._memTimer = null; } }

  // PR #153: the heartbeat's short state: busy, each feed connection, requests running now.
  bbState() {
    const now = Date.now(), b = this._busy?.status?.()?.lastMinute;
    const feeds = {};
    for (const s of this._h1?.sockets || []) feeds[s.name] = { state: s.state, ago: s.stats?.lastAt != null ? now - s.stats.lastAt : null };
    const running = [...(this._running?.values() || [])].map((r) => ({ path: r.path, ms: now - r.at })).sort((x, y) => y.ms - x.ms).slice(0, 5);
    return { boot: this.bornAt, version: VERSION, busy: b ? { p99: b.p99, max: b.max } : null, feeds, running, desk: this._desk?.status?.().pending ?? null, relay: this._h1?.relayWatch?.status?.() ?? null };
  }

  // PR #176: where the engine, the pause flag and the perp relay run, and each venue's round trip (place-watch.js).
  // The relay re-roll goes through the private link to dts-probe; dts-probe refuses it while the relay is in Tokyo.
  place() {
    const env = this.env;
    if (!this._place) {
      const slotOf = (slot) => slot || env.PERP_RELAY_SLOT;
      this._place = new PlaceWatch({
        alert: (level, text) => alert(env, level, text),
        note: (kind, d) => this.bb()?.note(kind, d, kind.endsWith('_ok') ? 'info' : 'warning'),
        reroll: env.PERP_RELAY && env.PLACE_REROLL !== 'off'
          ? async (slot) => (await env.PERP_RELAY.fetch(`https://dts-probe/reroll?slot=${encodeURIComponent(slotOf(slot))}`, { method: 'POST' })).json()
          : null,
      });
      // PR #186: the round-trip rows kept before a restart (background; a failure only means a shorter history).
      this.ctx.storage.get(RTT_KEY).then((saved) => this._place.loadHistory(saved)).catch(() => {});
    }
    return this._place;
  }

  // PR #176: from the minute alarm, in the background (never awaited): engine + Control city once an hour, Paradex and
  // Propr round trips every 10 minutes. Each check has a time limit; a failure just shows as "no answer" in /feed.
  async placeCheck() {
    const env = this.env, pw = this.place(), t = Date.now(), d = pw.due(t);
    if (d.colo) {
      pw.lastColoAt = t;
      await Promise.all([
        timed(whereAmI(), 5000, 'engine place').then((w) => pw.seeColo('engine', w)).catch(() => null),
        timed(controlCall(env, '/where'), 5000, 'control place').then((r) => pw.seeColo('control', r?.where)).catch(() => null),
        // PR #180: the other engine slot (the standby while the home slot leads, or the home slot after a takeover).
        ...this.otherSlots().map((k) => timed(env.ENGINE.get(env.ENGINE.idFromName(engineName({ ...env, ENGINE_SLOT: k })), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined)
          .fetch('https://engine/placeprobe?quick=1').then((r) => r.json()), 5000, 'standby place').then((r) => pw.seeColo('standby', r?.where)).catch(() => null)),
        // PR #220: wake the other slot's own 30 s loop (a normal route starts its alarm); it then stays awake by itself.
        ...(twinActive(t) ? this.otherSlots().map((k) => timed(env.ENGINE.get(env.ENGINE.idFromName(engineName({ ...env, ENGINE_SLOT: k })), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined)
          .fetch('https://engine/twin'), 5000, 'standby twin').catch(() => null)) : []),
      ]);
    }
    if (d.venues) {
      pw.lastVenueAt = t;
      const p = await timed(pingParadex(BASES[env.PARADEX_ENV] || BASES.prod, { n: 3, fetchFn: (u, i) => fetch(u, i) }), 5000, 'paradex ping').catch(() => null);
      pw.seeVenue('paradex', p?.n ? { median: p.rttMedian, best: p.rttMin } : { err: 'no answer' });
      if (env.PLACE_PROPR !== 'off') {
        const r = await timed(proprPing(new ProprClient({ key: env.PROPR_API_KEY, base: env.PROPR_API })), 8000, 'propr ping').catch((e) => ({ err: String(e?.message || e) }));
        pw.seeVenue('propr', r?.median != null ? r : { err: r?.err || 'no answer' });
      }
      // PR #186: one row of round trips per check, kept 7 days (/rtt: p50, p99, max). ~40 KB at most, background.
      pw.sample(Date.now());
      this.ctx.storage.put(RTT_KEY, pw.history).catch(() => {});
    }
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
    if (!cfg.on) { this._busy?.stop(); this._busy = null; this._h1?.stop(); this._h1 = null; this._makers = {}; this.stopMemCount(); return null; }
    if (this._h1) return this._h1;
    // PR #117: the "engine busy" gauge (busy.js), read-only: how long a message waits while the engine does
    // something else (dashboard, export, archive). Shown in /feed; one log line a minute.
    // PR #153: a timer 250 ms+ late is a black-box line ("stuck"); a minute or more = "frozen".
    this._busy ||= new BusyGauge({ onMinute: (r) => console.log(JSON.stringify({ event: 'engine.busy', ...r })), stallMs: BB_STALL_MS,
      onStall: (late, from) => this.bb()?.note(late >= BB_FREEZE_MS ? 'freeze' : 'stall', { lateMs: late, from }) }).start();
    // PR #216: one "start" row per copy of the engine that really runs (see the constructor).
    if (!this._startNoted) { this._startNoted = true; this.bb()?.note('start', { version: VERSION, boot: this.bornAt }); }
    // PR #153: the heartbeat to the desk, every 30 s (the desk writes "engine silent" when it stops).
    if (this.bb() && !this._beat) { this._beat = setInterval(() => { this.bb()?.beat(this.bbState()); }, BB_BEAT_MS); this.bb().beat(this.bbState()); }
    // PR #217: every 10 min, the engine's biggest in-memory stores (items per list / map) go to the black box, so the
    // one that grows until Cloudflare resets the engine (every 2-4 h, likely its memory limit) shows. ~1-2 ms each.
    if (this.bb() && !this._memTimer) {
      this._memTimer = setInterval(() => {
        try { const r = storeSizes(this); this.bb()?.note('mem', { upMs: Date.now() - this.bornAt, ...r }); } catch { /* a count never breaks the engine */ }
      }, STORE_EVERY_MS);
    }
    const env = this.env;
    const loggedIn = looksSet(env.PARADEX_ACCOUNT) && looksSet(env.PARADEX_PRIVATE_KEY);
    this._h1 = new Observer(cfg, {
      // Binance perp through the dts-probe relay (a private service binding), when it is set up.
      relayFetch: env.PERP_RELAY ? (u, i) => env.PERP_RELAY.fetch(u, i) : null,
      // PR #59: one Telegram message when a feed goes stale, one when it is back (health.js).
      onAlert: (text, level) => { this.bb()?.note('feed_alert', { text: String(text).slice(0, 200), feed: String(text).slice(0, 30) }, level === 'critical' ? 'critical' : 'warning'); return alert(env, level, text); },   // PR #108: level from health.js / paradex-state.js; PR #153 black box
      onIncident: (kind, d) => this.bb()?.note(kind, d),   // PR #153: drops, reconnects, silences per connection
      // PR #176: the relay's city (hello, health note) and Hyperliquid's pong round trip, to the place watch.
      onPlace: env.PLACE_WATCH === 'off' ? null : (kind, e) => (kind === 'relay' ? this.place().seeRelay(e) : this.place().seeVenue(kind, { ms: e.rttMs })),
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
      save: (entries) => this.saveMinute(entries, cfg),   // PR #149: moved to saveMinute(), unchanged
    }).start();
    // PR #122: our real account's exchange-style records (orders and fills from Paradex's private channels).
    if (loggedIn) this._h1.ledger('paradex');
    // PR #209 (audit): the 1-hour depth size test (depth-size.js, PR #119) is no longer plugged in. It led to
    // depth-rec.js (PR #124) and only cost CPU on every Paradex book change for 3 h after each restart.
    this.startCro();     // the CRO's local gate (cro.js), before any book or slot: each of them obeys it
    this.startBooks();   // PR #149: the paper books and the market spec (moved, unchanged)
    this.startSlots();   // PR #149: the strategy slots and the shared indicators (moved, unchanged)
    return this._h1;
  }

  // PR #149 (engine.js tidy-up): one saved minute (the Observer's save), then the old keys past their keep time.
  async saveMinute(entries, cfg) {
    const st = this.ctx.storage;
    await st.put(entries);
    // PR #123: the same minute also goes to the desk Worker's Recorder, in the background (desk-link.js).
    // PR #155: with the minute's account row (dailyLoss), so the desk's Stats and top numbers have the account value too.
    const acct = this._acctToDesk; this._acctToDesk = null;
    this.deskLink()?.send(acct ? { ...entries, ...acct } : entries);
    for (const prefix of [H1_SNAP_PREFIX, H1_TRADE_PREFIX, H1_QUOTE_PREFIX, H1_MIN_PREFIX, H1_ACCT_PREFIX, H1_QUOTE_RPI_PREFIX, H1_MIN_RPI_PREFIX, H1_QUOTE_NOHANG_PREFIX, H1_MIN_NOHANG_PREFIX, H1_QUOTE_RPI_NOHANG_PREFIX, H1_MIN_RPI_NOHANG_PREFIX, ...SLOT_VIEWS.flatMap((id) => Object.values(slotPrefixes(id)))]) {   // PR #157: + the slots' dashboard rows
      const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.keepMs), limit: 128 })).keys()];
      if (old.length) await st.delete(old);
    }
    // PR #122: the exchange-style records (one prefix per account) and the technical log, kept like the rows.
    for (const prefix of [...LEDGER_NAMES.map(ledgerPrefix), LOG_PREFIX]) {
      const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.keepMs), limit: 128 })).keys()];
      if (old.length) await st.delete(old);
    }
    // PR #116: Binance trades are kept a shorter time (H1_BINANCE_TRADES_KEEP_HOURS); the archive has them by then.
    // PR #167: Hyperliquid's rows and the venues' open interest and funding, the same time.
    for (const prefix of [H1_BIN_SPOT_PREFIX, H1_BIN_PERP_PREFIX, H1_BIN_PERP_BBO_PREFIX, ...VENUE_PREFIXES]) {   // PR #190: + perp best bid/ask, 6 h only
      const keepMs = prefix === H1_BIN_PERP_BBO_PREFIX ? Math.min(cfg.binanceKeepMs, PERP_BBO_KEEP_MS) : cfg.binanceKeepMs;
      const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - keepMs), limit: 128 })).keys()];
      if (old.length) await st.delete(old);
    }
    // PR #124: the order book rows are kept H1_DEPTH_KEEP_HOURS (48 h); the archive has them by then.
    for (const prefix of [H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX]) {
      const old = [...(await st.list({ prefix, end: h1Key(prefix, Date.now() - cfg.depthKeepMs), limit: 128 })).keys()];
      if (old.length) await st.delete(old);
    }
  }

  // PR #149 (engine.js tidy-up): the paper books, moved out of ensureFeed() unchanged.
  startBooks() {
    const env = this.env;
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
        const maker = new Maker(c, { market: marketFromFeed(this._h1), veto: gateVeto(this._cro, `book:${b.id}`),
          oms: new PaperOms(b.rpi ? { makerFeeBps: c.makerFeeBps, rpiFeeBps: c.rpiFeeBps } : { makerFeeBps: c.makerFeeBps }),
          log: b.id === 'pro' ? (e) => console.log(JSON.stringify(e)) : (e) => console.log(JSON.stringify({ ...e, book: b.id })) });
        // The main book records into the Observer itself; the others into their own book (obs.addBook, PR #94).
        if (b.id === 'pro') attachMaker(this._h1, maker); else attachMaker(this._h1, maker, this._h1.addBook(b.id));
        maker.oms.records = paperLedgerHooks(this._h1.ledger(b.id));   // PR #122: its exchange-style records
        assertCro(maker, `book ${b.id}`);
        this._makers[b.id] = maker;
        spec.listeners.add((sp) => { maker.cfg.tick = sp.tick; });
        // PR #191: an RPI book reads Paradex's RPI maker fee (hourly with the spec); it charges it only if not below QUOTE_RPI_FEE_BPS.
        if (b.rpi) { const floor = c.rpiFeeBps, fee = (sp) => applyRpiFee(maker.oms, maker.cfg, sp.rpiFeeBps, floor); spec.feeListeners.add(fee); fee(spec); }
      }
    }
  }

  // PR #149 (engine.js tidy-up): the strategy slots and their shared indicators, moved out of ensureFeed() unchanged.
  startSlots() {
    const env = this.env;
    // PR #130: the strategy slots of the portfolio design (slots.js), PAPER ONLY: each its own paper order book (no
    // network, no keys) and its own exchange-style records (h1r:<slot>:). Same market view and paper fill rules as the books.
    // Build step 3: the slots marked account 'portfolio' share one paper account (portfolio.js: shared trades, account
    // limits, self-trade guard) and write into its records too (h1r:pf:). Drill slots never run here (slots.js).
    this._runners = {};
    this._slotViews = {};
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
      // PR #169: a slot on another venue (ptf: Hyperliquid, where Propr trades) sees that venue's prices (venue-view.js).
      const runner = new StrategyRunner(s, { strategy: STRATEGIES[s.strategy], market: viewFor(s, marketFromFeed(this._h1), this._h1.feed), oms, bookCross: qc.bookCross, log, account: pf, spec: this._spec, ind: this._ind,
        veto: gateVeto(this._cro, `slot:${s.id}`, pf ? pf.id : null) });
      assertCro(runner, `slot ${s.id}`);
      oms.records = pf ? fanOutHooks(paperLedgerHooks(this._h1.ledger(s.id)), paperLedgerHooks(this._h1.ledger(pf.id))) : paperLedgerHooks(this._h1.ledger(s.id));
      attachRunner(this._h1, runner);
      this._runners[s.id] = runner;
      // PR #191: same for a solo Pro slot's RPI orders (if any): never below QUOTE_RPI_FEE_BPS.
      if (!pf && runner.venue.profile === 'pro' && this._spec) {
        const floor = qc.rpiFeeBps, fee = (sp) => applyRpiFee(runner.oms, runner.managed?.cfg, sp.rpiFeeBps, floor);
        this._spec.feeListeners.add(fee); fee(this._spec);
      }
      // PR #157: recorded for the dashboard like a paper book (slot-view.js), so it can be picked on Chart and Stats.
      this._slotViews[s.id] = attachSlotRecords(this._h1, runner);
    }
  }

  // The CRO (cro.js, cro-do.js). The engine keeps a local copy of the CRO's tickets (CroGate): every 100 ms step a
  // book or slot compares its equity with its ticket's floors (a local read, nothing awaited). Every CRO_REPORT_MS the
  // engine sends each scope's equity to the CRO object and gets fresh tickets back, in the background. No answer for
  // 3 minutes (TICKET_MS) = every gate pauses: no new risk. The CRO never places, changes or cancels an order.
  startCro() {
    this._cro = new CroGate();
    this._croSession = Date.now();   // paper PnL restarts from 0 with the engine: so does its CRO bookkeeping
    this._croNext = 0; this._croBusy = false;
    this._h1.runners.add((t) => this.croTick(t));
  }

  croTick(t) {
    if (this._croBusy || t < this._croNext) return;
    const stub = croStub(this.env);
    this._croNext = t + CRO_REPORT_MS;
    if (!stub) return;   // no CRO bound: no tickets, so every book and slot stays paused (fail-safe)
    const reports = this.croReports(t);
    if (!reports.length) { this._croNext = t + 5_000; return; }
    this._croBusy = true;
    timed(stub.report(reports, Date.now(), { boot: this.bornAt }), 10_000, 'CRO').then((r) => {   // PR #205: + when this engine started
      this._cro.set(r?.tickets, Date.now());
      for (const c of r?.changes || []) console.log(JSON.stringify({ event: 'cro.level', ...c }));
      // A book or slot with no price yet had no ticket: asked again in 5 s, not 30.
      const expected = Object.keys(this._makers || {}).length + Object.keys(this._runners || {}).length;
      if (reports.length < expected || reports.some((x) => !this._cro.tickets[x.scope])) this._croNext = Date.now() + 5_000;
    }).catch((e) => {
      console.log(JSON.stringify({ event: 'cro.report_failed', error: String(e.message || e) }));
      this._croNext = Date.now() + 5_000;
    }).finally(() => { this._croBusy = false; });
  }

  // Each scope's equity now, measured by the Propr plan in CRO_PLAN (cro.js PLANS). Paper: a balance at which the plan's
  // daily percent equals its dollar daily stop (paperBalance), plus its PnL at the fair price since the engine started
  // (session). Real account: its value, with MAX_DAILY_LOSS kept as an extra dollar cap on the daily loss.
  croReports(t) {
    const env = this.env, out = [], planName = env.CRO_PLAN || DEFAULT_PLAN, plan = planOf(planName);
    const pxOf = (m) => (m?.apiVamp > 0 ? m.apiVamp : m?.reference?.price > 0 ? m.reference.price : null);
    const paper = (scope, pnl, dailyUsd, label) => {
      const bal = paperBalance(dailyUsd, plan);
      if (bal > 0 && Number.isFinite(pnl)) out.push({ scope, equity: bal + pnl, base: bal, plan: planName, session: this._croSession, label });
    };
    for (const [id, mk] of Object.entries(this._makers || {})) {
      const px = pxOf(mk.market.snapshot(t));
      if (px) paper(`book:${id}`, mk.oms.pnl(px), env.MAX_DAILY_LOSS, `paper book ${id}`);
    }
    let ppx = null;
    for (const [id, r] of Object.entries(this._runners || {})) {
      const px = pxOf(r.market.snapshot(t));
      if (!px) continue;
      ppx ||= px;
      paper(`slot:${id}`, r.oms.pnl(px), r.slot.budget?.dailyLossUsd, `strategy slot ${id}`);
    }
    const pf = this._portfolio;
    if (pf && ppx) paper(pf.id, pf.pnl(ppx), pf.cfg.budget?.dailyLossUsd, 'portfolio paper account');
    // The real account: watched and recorded by the CRO from now; its limits still act through the daily-loss halt
    // (guard below) until the CRO joins the live order path.
    if (Number.isFinite(this._acctValue)) out.push({ scope: 'account', equity: this._acctValue, plan: planName, capUsd: Number(env.MAX_DAILY_LOSS) || 0, label: 'real Paradex account' });
    return out;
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
  makerFor(book) {
    if (isSlotView(book)) return this._slotViews?.[book] ?? null;   // PR #157: a strategy slot, seen like a book
    return this._makers?.[book === 'rpi' || book === 'nohang' || book === 'rpinohang' ? book : 'pro'] ?? null;
  }

  // PR #149: every route is a function in engine-routes.js (moved there word for word); fetch() only finds it.
  // PR #177: is this object the home slot or the standby slot of the current region (as opposed to a retired one)?
  isOwnSlot() {
    const id = this.ctx.id.toString(), env = this.env;
    return [env.ENGINE_SLOT, env.ENGINE_STANDBY_SLOT].filter((x) => x != null && x !== '')
      .some((k) => env.ENGINE.idFromName(engineName({ ...env, ENGINE_SLOT: k })).toString() === id);
  }

  // PR #220 (twin-watch.js): one beat of the awake standby: its own copy and Control's, compared with the last beat.
  async twinCheck(now = Date.now()) {
    const st = this.ctx.storage;
    let controlBoot = null;
    let controlVersion = null;
    try { const c = await timed(controlCall(this.env, ''), 5000, 'pause flag'); controlBoot = c?.boot ?? null; controlVersion = c?.version ?? null; } catch { /* unread: no Control check this beat */ }
    const { next, notes } = twinBeat((await st.get(TWIN_KEY)) || {}, { boot: this.bornAt, version: VERSION, controlBoot, controlVersion, now });
    await st.put(TWIN_KEY, next);
    const bb = this.bb();
    for (const [kind, d] of notes) bb?.note(kind, d, kind === 'twin_start' ? 'info' : 'warning');
    if (notes.length) await bb?.flush?.().catch?.(() => {});   // Gemini review: sent now, not lost if evicted within 2 s
    return next;
  }

  // PR #180: the own slots (home + standby) that are not this object, for the Tokyo check.
  otherSlots() {
    const env = this.env, id = this.ctx.id.toString();
    return [env.ENGINE_SLOT, env.ENGINE_STANDBY_SLOT].filter((x) => x != null && x !== '')
      .filter((k) => env.ENGINE.idFromName(engineName({ ...env, ENGINE_SLOT: k })).toString() !== id);
  }

  // PR #177: is this object the leader the pause flag names (c = the flag's answer)? Unknown = yes (home behaviour).
  isLeader(c) {
    if (!c || !('leader' in c)) return true;
    const k = c.leader == null ? this.env.ENGINE_SLOT : c.leader;
    return this.env.ENGINE.idFromName(engineName({ ...this.env, ENGINE_SLOT: k })).toString() === this.ctx.id.toString();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const st = this.ctx.storage;
    // /placeprobe and /egress (read-only) answer without starting the minute loop.
    const early = routeFor(EARLY_ROUTES, url.pathname, request.method);
    if (early) return early(this, url, request);
    // Any contact starts the minute loop (reconcile, disaster stop, samples) if it is not running:
    // a new engine starts it at its first /status or /spread, not only at its first signal.
    if (!(await st.getAlarm())) await st.setAlarm(Date.now() + 1000);
    const route = routeFor(ROUTES, url.pathname, request.method);
    if (!route) return new Response('not found', { status: 404 });
    // PR #153 (black box): which requests are running (sent with the heartbeat) and the slow ones (1 s+).
    const id = (this._reqN = (this._reqN || 0) + 1), at = Date.now(), path = safePath(request.url);
    (this._running ||= new Map()).set(id, { path, at });
    let status = null;
    try { const r = await route(this, url, request); status = r?.status ?? null; return r; }
    finally {
      this._running.delete(id);
      const ms = Date.now() - at;
      if (ms >= BB_SLOW_MS) this.bb()?.note('slow', { path, ms, status });
    }
  }

  async alarm() {
    // PR #177: which slot leads (the pause flag keeps it; read at most every 30 s). The home slot or the standby
    // slot that is NOT the leader stands down without forgetting anything: feeds stopped, no trading (its order
    // guard refuses too), checked again every minute, so it can lead again later (failback).
    // PR #220 (Gemini review): while the standby is kept awake, it reads the flag fresh at every beat, so a takeover
    // (the CRO hands it the lead and wakes it) is seen at the next beat, not up to 30 s later.
    await refreshLeader(this.env, { force: twinActive(Date.now()) && this.isOwnSlot() && this.ctx.id.toString() !== engineId(this.env).toString() });
    if (this.ctx.id.toString() !== engineId(this.env).toString() && this.isOwnSlot()) {
      const wasRunning = Boolean(this._h1);   // PR #220 (Gemini review): a fresh standby copy waking up stood down is no news
      if (this._h1) { this._h1.stop(); this._h1 = null; }
      this.stopMemCount();   // PR #217 (Gemini review): a stood-down engine writes no memory rows
      if (!this._stoodDown) { this._stoodDown = Date.now(); console.log(JSON.stringify({ event: 'engine.stood_down', level: 'warning', id: this.ctx.id.toString() })); if (wasRunning) this.bb()?.note('stood_down', { why: 'another engine slot leads (standby took over)' }, 'warning'); }
      // PR #220 (twin-watch.js): until TWIN_UNTIL the slot that does not lead stays awake (every 30 s, on its own alarm)
      // and notes its own and Control's restarts in the black box: do two Tokyo objects die together?
      // Gemini review: after the test, the standby slot (only) goes back to sleep; the CRO wakes it if it must lead.
      const now = Date.now(), standbySlot = this.env.ENGINE_STANDBY_SLOT && this.env.ENGINE.idFromName(engineName({ ...this.env, ENGINE_SLOT: this.env.ENGINE_STANDBY_SLOT })).toString() === this.ctx.id.toString();
      if (twinActive(now)) await this.ctx.storage.setAlarm(now + TWIN_MS);
      else if (standbySlot && (await this.ctx.storage.get(TWIN_KEY))) { await this.ctx.storage.deleteAlarm?.(); return; }
      else await this.ctx.storage.setAlarm(now + 60_000);
      if (twinActive(now)) await this.twinCheck(now).catch((e) => console.log(JSON.stringify({ event: 'twin.check_failed', error: String(e.message || e) })));
      return;
    }
    if (this._stoodDown) { this._stoodDown = null; this.bb()?.note('leads_again', {}, 'warning'); }
    // A retired engine (ENGINE_REGION changed) stops its minute loop and forgets its state, so two
    // engines never manage the same account. Its disaster stops are left to the new engine.
    // Its saved H1 rows stay readable (/h1/export?region=<old>) for H1_KEEP_DAYS, then everything goes.
    if (this.ctx.id.toString() !== engineId(this.env).toString()) {
      const st = this.ctx.storage, keepMs = h1Config(this.env).keepMs;
      this._h1?.stop(); this._h1 = null; this.stopMemCount();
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
    // PR #176: where things run + venue round trips (background, never awaited; nothing new wakes the engine).
    if (this.env.PLACE_WATCH !== 'off') this.placeCheck().catch((e) => console.log(JSON.stringify({ event: 'place.check_failed', error: String(e.message || e) })));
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
      await alert(this.env, 'warning', `ENGINE ERROR: ${String(e.message || e).slice(0, 300)}`).catch(() => {});   // PR #197: to the app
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
      const ctl = await controlCall(env, '');
      halted = ctl.halted || (!this.isLeader(ctl) && { by: 'not the leading engine' });   // PR #177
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
        guard: (o) => this.guard(o),                             // before EVERY order (D2, D3); o.reduceOnly for the CRO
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

  // PR #164: the CRO on the live order path. The real account's ticket (from the CRO object, cro.js) is compared with
  // the account value this guard has just read anyway: a local check, nothing more is awaited. At 80% of a Propr limit
  // used (pause), at 90% (flatten), with no ticket or an expired one (the CRO not answering), only an order that
  // reduces the position (reduceOnly) may go. Shrink (60%) does not stop Track A's fixed small orders.
  async guard(o = {}) {
    const down = this.paradexBlocking();                       // PR #61: no new order during a Paradex release
    if (down) return `${down}: no new orders`;
    const [ctl, loss] = await Promise.allSettled([controlCall(this.env, ''), this.dailyLoss()]);
    if (ctl.status === 'rejected') throw ctl.reason;
    if (ctl.value.halted) return 'HALTED';
    if (!this.isLeader(ctl.value)) return 'NOT THE LEADING ENGINE (another slot took over): no orders';   // PR #177
    if (loss.status === 'rejected') throw loss.reason;
    const d = loss.value;
    if (d.breached) return `MAX_DAILY_LOSS reached (lost ${d.loss.toFixed(2)} since ${d.date} 00:00 UTC): engine HALTED`;
    const cro = levelFromTicket(this._cro?.tickets?.account, d.value - (this._cro?.tickets?.account?.base || 0), Date.now());
    if ((cro.level === 'pause' || cro.level === 'flatten') && !o?.reduceOnly) return `CRO ${cro.level.toUpperCase()}: ${cro.why || 'held'}. Only orders that reduce the position may go`;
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
    this._acctValue = value;   // the CRO's 'account' scope reads it (croReports)
    // PR #81 (dashboard risk block): one account row per minute, kept as long as the other dashboard rows.
    const now = Date.now(), m = now - (now % 60_000), row = acctRow(info, now);
    this._acct = row;
    if (this._acctMin !== m) {
      this._acctMin = m; const k = `${H1_ACCT_PREFIX}${String(m).padStart(15, '0')}`;
      await st.put(k, row);
      (this._acctToDesk ||= {})[k] = row;   // PR #155: goes to the desk with the next saved minute (no extra call)
    }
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
      // PR #212: CRITICAL only after 3 failed minutes in a row; one Paradex hiccup is only logged.
      const w = (this._stopWatch ||= {});
      let err = null;
      try {
        const s = await syncDisasterStop(this.px(), env.MARKET, { bps: stopBps(env) });
        if (s.action === 'placed' || s.action === 'cancelled') await alert(env, 'info', `RECONCILE: ${describeStop(s)}`);
      } catch (e) {
        err = e;
        console.log(JSON.stringify({ event: 'disaster.check_failed', run: (w.fails || 0) + 1, error: String(e.message || e).slice(0, 200) }));
      }
      const a = stopCheckAlert(w, err);
      if (a) await alert(env, a.level, a.text);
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
