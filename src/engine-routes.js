// engine-routes.js: the Engine's HTTP routes (quantpylib review item 4, PR #149: engine.js tidy-up, no behaviour change).
// Each route is one function (eng = the Engine object, url, request), moved here word for word from Engine.fetch(),
// with `this` written `eng`. Engine.fetch() only looks the path up in ROUTES (EARLY ones answer before the minute
// loop is started, as before). A path with a method (e.g. POST) answers only to it; anything else is 404, as before.

import { BASES } from './paradex-client.js';
import { paradexSocket } from './paradex-ws.js';
import { takeSample, pingParadex, SAMPLE_PREFIX, KEEP_MS, TICK_PREFIX, ORDER_PREFIX, TG_PREFIX, tickDelays, latencyReport, moduleReport } from './market-watch.js';
import { describeBusy } from './busy.js';
import { describeDesk } from './desk-link.js';
import { HubViewer } from './hub-viewer.js';
import { describeDepthSize } from './depth-size.js';
import { h1Config, restBooks, snapshotsCsv, tradesCsv, H1_SNAP_PREFIX, H1_TRADE_PREFIX, h1Key } from './recorder.js';
import { describeFeed } from './reports/feed.js';
import { describePlaces, describeRtt } from './place-watch.js';
import { egressProbe } from './egress-probe.js';
import { runLatencyTest, describeLatencyTest, LATENCY_TEST_MAX_CYCLES, RETAIL_TEST_MAX_CYCLES } from './latency-test.js';
import { runRulesTest, describeRulesTest, rulesWarning } from './rules-test.js';
import { runCodTest, describeCodTest } from './cod-test.js';
import { describeMaker, describeBooks } from './maker.js';
import { describeStrategies } from './runner.js';
import { runDataJob, minuteReader, jobSettings, withLiveRpiFee } from './data-run.js';
import { parseHours, window, fileName, mb, EXPORT_MAX_HOURS, REPLAY_MAX_HOURS, TELEGRAM_FILE_MAX } from './data-jobs.js';
import { LivePush } from './live-push.js';
import { chartData, liveForView, livePanel, BOOKS, BOOK_LABEL, parseBook, parseView } from './dashboard.js';
import { DTS_PREFIXES } from './archive/source-dts.js';
import { BINANCE_LIVE_PREFIXES } from './archive/source-binance-live.js';
import { VENUE_PREFIXES } from './recorder.js';
import { PARADEX_BOOK_PREFIXES } from './archive/source-paradex-book.js';
import { appStore, controlCall, esc, looksSet, paradex, placeProbe, versionInfo, timed } from './common.js';
import { binanceFromHere, probeFromHere } from './probes.js';
import { alert, telegram, telegramFile, telegramOn, telegramPre } from './telegram.js';
import { LOGS, LOG_PREFIX, describeLogs } from './logbook.js';

// /placeprobe (read-only): where this object was placed and its round trip to Paradex. It writes one
// marker so the placement sticks if this name is adopted later; no alarm, no flag, no order.
export async function routePlaceprobe(eng, url, request) {
  // PR #180: engine probes measure every venue (slot search); ?quick=1 = where only.
  // PR #186: ?far=1 = a probe outside Asia (Europe, US): where it is and Propr's round trip only.
  return Response.json(await placeProbe(eng.ctx.storage, eng.env, { venues: true, quick: url.searchParams.get('quick') === '1', far: url.searchParams.get('far') === '1' }));
}

// PR #216 (read-only): when this copy started. The CRO asks every 20 s on a stub it keeps, so when Cloudflare
// resets the engine the CRO receives Cloudflare's own reason (memory limit, code update, lost connection...).
export async function routeAlive(eng) {
  return Response.json({ boot: eng.bornAt });
}

// PR #186 (read-only): p50 / p99 / max of the engine's kept round trips (Paradex, Hyperliquid, Propr, relay -> Binance).
export async function routeRtt(eng, url, request) {
  return new Response(describeRtt(eng.place().history), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// /egress (read-only): which country we are seen from, by the normal path and the Gateway path
// (EGRESS binding), and which perp prices answer. Public data only; it does not start the minute loop.
export async function routeEgress(eng, url, request) {
  return Response.json(await egressProbe(eng.env));
}

export async function routeSignal(eng, url, request) {
  const st = eng.ctx.storage;
  const sig = await request.json();
  if (await st.get(`seen:${sig.id}`)) return Response.json({ duplicate: true, id: sig.id });
  const queue = (await st.get('queue')) || [];
  queue.push({ ...sig, receivedAt: Date.now() });
  await st.put({ [`seen:${sig.id}`]: Date.now(), queue });   // one atomic write
  await st.setAlarm(Date.now());
  return Response.json({ queued: true, id: sig.id }, { status: 202 });
}

export async function routeTick(eng, url, request) {
  const st = eng.ctx.storage;
  const k = await request.json();
  const engineAt = Date.now();
  const dry = await eng.dryRun().catch((e) => ({ stopped: String(e.message || e).slice(0, 120) }));   // the order path, timed
  const pd = await takeSample(eng.px(), eng.env.MARKET, { binance: false }).then((x) => x.pd).catch(() => null);
  // H1: the live fair price (VAMP) and Binance spot at the same moment, next to the tool's Binance close.
  const h1 = eng._h1 ? { fair: eng._h1.feed.fair()?.fair ?? null, spot: eng._h1.feed.binanceUsd() } : undefined;
  const rec = { t: k.edgeAt, src: k.src, price: k.price, pd, dry, from: k.from, delays: tickDelays({ ...k, engineAt }), h1 };
  await st.put(`${TICK_PREFIX}${String(k.edgeAt).padStart(15, '0')}`, rec);
  const stale = [...(await st.list({ prefix: TICK_PREFIX, end: `${TICK_PREFIX}${String(Date.now() - KEEP_MS).padStart(15, '0')}` })).keys()];
  for (let i = 0; i < stale.length; i += 128) await st.delete(stale.slice(i, i + 128));
  return Response.json({ recorded: true });
}

// Saved H1 rows as CSV, for offline analysis: ?hours=1 (at most 2 per call), ?to=<ms> to page back,
// ?trades=1 for the trades instead of the 100 ms rows. Read-only.
export async function routeH1Export(eng, url, request) {
  const st = eng.ctx.storage;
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
export async function routeArchiveRead(eng, url, request) {
  const st = eng.ctx.storage;
  const prefix = url.searchParams.get('prefix');
  const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
  if (!DTS_PREFIXES.includes(prefix) && !BINANCE_LIVE_PREFIXES.includes(prefix) && !VENUE_PREFIXES.includes(prefix) && !PARADEX_BOOK_PREFIXES.includes(prefix)) return Response.json({ error: 'prefix not archived' }, { status: 400 });
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || to - from > 3_600_000) return Response.json({ error: 'bad window' }, { status: 400 });
  const got = await st.list({ prefix, start: h1Key(prefix, from), end: h1Key(prefix, to) });
  return Response.json([...got.entries()]);
}

// The latency test with real orders (latency-test.js). Started ONLY by Thierry's Telegram command
// "/latencytest go"; never by Claude. It runs in the background and posts its result to Telegram.
export async function routeLatencytest(eng, url, request) {
  const st = eng.ctx.storage;
  const env = eng.env;
  if (env.LATENCY_TEST !== 'on') return Response.json({ refused: 'LATENCY_TEST is not "on" in wrangler.toml' });
  if (!looksSet(env.PARADEX_ACCOUNT) || !looksSet(env.PARADEX_PRIVATE_KEY)) return Response.json({ refused: 'no Paradex keys' });
  if (eng._latencyTest) return Response.json({ refused: 'a latency test is already running' });
  const down = eng.paradexBlocking();
  if (down) return Response.json({ refused: `${down} (Paradex release): try again once it is ok` });
  // The test runs whether or not the bot is paused: the pause keeps blocking signals and every other
  // order; only these minimum-size, post-only, far-from-market test orders go through. Any halt request
  // (/killall, the daily-loss stop) sent after it starts stops it before its next order.
  const ctl = await controlCall(env, '');
  const haltSeenAt = ctl.lastHaltAt || 0, paused = Boolean(ctl.halted);
  if ((await st.get('inflight')) || ((await st.get('queue')) || []).length) return Response.json({ refused: 'a signal is being executed' });
  const { cycles, retail, rules, cod } = await request.json().catch(() => ({}));
  if (rules) return startRulesTest(eng, { haltSeenAt, paused });
  if (cod) return startCodTest(eng, { haltSeenAt, paused });   // PR #222
  const h = eng.ensureFeed();
  // PR #68, Retail mode: a separate client logged in with an interactive (Retail) token, on the Retail
  // subaccount when its keys are set (PARADEX_RETAIL_ACCOUNT, PARADEX_RETAIL_PRIVATE_KEY), else on the
  // main account. Our orders feed follows the main account only: on a subaccount, orders are read back.
  const sub = Boolean(retail) && looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY);
  const feedSees = !sub && h?.status().sockets?.[0]?.private;
  const listen = feedSees ? (fn) => h.feed.listenOrders(fn) : null;
  const px = retail ? eng.pxRetail(sub) : eng.px();
  const retailOpts = retail ? { retail: true, ioc: true, spacingMs: 500, gapMs: 3000, pollMs: 20, account: sub ? 'Retail subaccount' : 'main account' } : {};
  // PR #214: Paradex's server time (public, no key), to put the one-way legs on Paradex's clock.
  const base = BASES[env.PARADEX_ENV || 'prod'] || BASES.prod;
  const serverTime = async () => { const x = await fetch(`${base}/system/time`); return x.ok ? Number((await x.json())?.server_time) : null; };
  // PR #215: Pro test with our orders feed: a second, orders-only connection for the test's duration (leanSocket),
  // to time the same order events without the book frames that share the main connection. Closed at the end.
  const lean = !retail && listen ? await leanSocket(env, eng.px(), env.MARKET) : null;
  eng._latencyTest = runLatencyTest({ px, market: env.MARKET, cycles, listen, maxSize: env.MAX_POSITION, serverTime, listenLean: lean?.listen || null, ...retailOpts,
    stop: async () => {
      const c = await controlCall(env, '');
      if ((c.lastHaltAt || 0) > haltSeenAt) return 'a halt (/killall) was sent';
      if (!paused && c.halted) return 'the bot was halted';
      return null;
    } })
    .then(async (r) => {
      const at = Date.now(), cmd = retail ? '/latencytest retail go' : '/latencytest go', text = describeLatencyTest(r);
      st.put('latencytest:last', { at, ...r });
      await archiveLatencyTest(env, at, cmd, text, r);
      return answerInApp(env, cmd, text);
    })
    .catch((e) => alert(env, 'warning', `Latency test FAILED: ${String(e.message || e).slice(0, 200)}. Check open orders (/killall if any).`))
    .finally(() => { eng._latencyTest = null; lean?.stop(); });
  eng.ctx.waitUntil(eng._latencyTest);
  return Response.json({ started: true, paused, retail: Boolean(retail), sub, lean: Boolean(lean?.listen), cycles: Math.min(retail ? RETAIL_TEST_MAX_CYCLES : LATENCY_TEST_MAX_CYCLES, Math.max(1, Math.floor(Number(cycles) || 5))), feed: Boolean(listen) });
}

// PR #215: an orders-only Paradex WebSocket (our private orders channel, nothing else), logged in like the main one.
// Waits up to waitMs for Paradex to confirm the subscription; null listen = it did not (the test runs without it).
export async function leanSocket(env, px, market, { waitMs = 3000, socket = paradexSocket, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const fns = new Set();
  const ch = `orders.${market}`;
  const sock = socket({ env: env.PARADEX_ENV || 'prod', market, name: 'paradex-lean', only: [ch], silentMs: null,
    getJwt: async () => { await px.ensureLogin(); return px.jwt; },
    onData: (family, d, at) => { if (family === 'orders') for (const fn of fns) { try { fn(d, at); } catch { /* never breaks the socket */ } } } });
  sock.start();
  for (let waited = 0; waited < waitMs && sock.stats?.subs?.[ch] !== 'ok'; waited += 50) await sleep(50);
  const ok = sock.stats?.subs?.[ch] === 'ok';
  if (!ok) { sock.stop(); return { listen: null, stop: () => {} }; }
  return { listen: (fn) => { fns.add(fn); return () => fns.delete(fn); }, stop: () => sock.stop() };
}

// PR #214: the latency test's table also goes to the private R2 archive (lookups/latencytest/), so Claude reads it
// there (never asks Thierry to copy it). The .json keeps every single timing.
export const LATENCYTEST_KEY = 'lookups/latencytest/';
export async function archiveLatencyTest(env, at, cmd, text, r) {
  if (!env.ARCHIVE) return;
  const iso = new Date(at).toISOString(), day = `${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}`;
  const head = `${cmd} · ${iso.replace('T', ' ').slice(0, 19)} UTC · via app\n${'-'.repeat(60)}\n`;
  const txt = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } }, js = { httpMetadata: { contentType: 'application/json' } };
  await Promise.all([
    env.ARCHIVE.put(`${LATENCYTEST_KEY}latest.txt`, head + text + '\n', txt), env.ARCHIVE.put(`${LATENCYTEST_KEY}${day}.txt`, head + text + '\n', txt),
    env.ARCHIVE.put(`${LATENCYTEST_KEY}latest.json`, JSON.stringify({ at, cmd, ...r }), js), env.ARCHIVE.put(`${LATENCYTEST_KEY}${day}.json`, JSON.stringify({ at, cmd, ...r }), js),
  ]).catch(() => {});
}

// PR #197: a test's answer (latency test, rules test) goes to the DTS app: a result under Commands > Results (kept
// 7 days, fixed-width) and a short INFO line in the inbox. Telegram only in the old mode (TELEGRAM_ON).
export async function answerInApp(env, cmd, text) {
  if (telegramOn(env)) return telegram(env, `<pre>${esc(text)}</pre>`, env.TELEGRAM_CHAT_ID, 'HTML');
  const store = appStore(env);
  if (!store) return alert(env, 'info', `${cmd} finished:\n${text}`);
  const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  await store.cmdStart(id, cmd);
  await store.cmdDone(id, text, true);
  await alert(env, 'info', `${cmd} finished: the full answer is in Commands > Results.\n${String(text).split('\n').slice(0, 3).join('\n')}`);
  return true;
}

// PR #192: the Paradex rules test (rules-test.js), "/latencytest rules go", from the DTS app only (Face ID; the front
// door refuses it from elsewhere). Retail orders on the Retail subaccount when its keys are set, else the main account;
// the Pro orders (flag reference, RPI) on the main account. The result goes to the app (PR #197; Telegram before) and to the private R2 archive
// (lookups/rulestest/), where Claude reads it without asking Thierry to copy anything.
export const RULESTEST_KEY = 'lookups/rulestest/';
function startRulesTest(eng, { haltSeenAt, paused }) {
  const env = eng.env, st = eng.ctx.storage;
  const sub = looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY);
  const account = sub ? 'Retail subaccount' : 'main account';
  eng._latencyTest = runRulesTest({ px: eng.pxRetail(sub), pro: eng.px(), market: env.MARKET, maxSize: env.MAX_POSITION, account, fills: true,   // PR #199: + the fill part (fill-test.js)
    stop: async () => {
      const c = await controlCall(env, '');
      if ((c.lastHaltAt || 0) > haltSeenAt) return 'a halt (/killall) was sent';
      if (!paused && c.halted) return 'the bot was halted';
      return null;
    } })
    .then(async (r) => {
      const at = Date.now(), text = describeRulesTest(r);
      st.put('rulestest:last', { at, ...r });
      if (env.ARCHIVE) {
        const iso = new Date(at).toISOString(), day = `${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}`;
        const head = `/latencytest rules go · ${iso.replace('T', ' ').slice(0, 19)} UTC · via app\n${'-'.repeat(60)}\n`;
        const txt = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } }, js = { httpMetadata: { contentType: 'application/json' } };
        await Promise.all([
          env.ARCHIVE.put(`${RULESTEST_KEY}latest.txt`, head + text + '\n', txt), env.ARCHIVE.put(`${RULESTEST_KEY}${day}.txt`, head + text + '\n', txt),
          env.ARCHIVE.put(`${RULESTEST_KEY}latest.json`, JSON.stringify({ at, ...r }), js), env.ARCHIVE.put(`${RULESTEST_KEY}${day}.json`, JSON.stringify({ at, ...r }), js),
        ]).catch(() => {});
      }
      const warn = rulesWarning(r);
      if (warn) await alert(env, 'warning', warn).catch(() => {});
      return answerInApp(env, '/latencytest rules go', text);
    })
    .catch((e) => alert(env, 'warning', `Paradex rules test FAILED: ${String(e.message || e).slice(0, 200)}. Check open orders (/killall if any).`))
    .finally(() => { eng._latencyTest = null; });
  eng.ctx.waitUntil(eng._latencyTest);
  return Response.json({ started: true, paused, rules: true, sub });
}

// PR #222: the cancel-on-disconnect test (cod-test.js), "/latencytest cod go", from the DTS app only (Face ID). Main
// account, Pro login (the bot's own). Answer to the app and to the private R2 archive (lookups/codtest/) for Claude.
export const CODTEST_KEY = 'lookups/codtest/';
function startCodTest(eng, { haltSeenAt, paused }) {
  const env = eng.env, st = eng.ctx.storage;
  eng._latencyTest = runCodTest({ px: eng.px(), market: env.MARKET, env: env.PARADEX_ENV || 'prod', maxSize: env.MAX_POSITION,
    stop: async () => {
      const c = await controlCall(env, '');
      if ((c.lastHaltAt || 0) > haltSeenAt) return 'a halt (/killall) was sent';
      if (!paused && c.halted) return 'the bot was halted';
      return null;
    } })
    .then(async (r) => {
      const at = Date.now(), text = describeCodTest(r);
      st.put('codtest:last', { at, ...r });
      if (env.ARCHIVE) {
        const iso = new Date(at).toISOString(), day = `${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, '')}`;
        const head = `/latencytest cod go · ${iso.replace('T', ' ').slice(0, 19)} UTC · via app\n${'-'.repeat(60)}\n`;
        const txt = { httpMetadata: { contentType: 'text/plain; charset=utf-8' } }, js = { httpMetadata: { contentType: 'application/json' } };
        await Promise.all([
          env.ARCHIVE.put(`${CODTEST_KEY}latest.txt`, head + text + '\n', txt), env.ARCHIVE.put(`${CODTEST_KEY}${day}.txt`, head + text + '\n', txt),
          env.ARCHIVE.put(`${CODTEST_KEY}latest.json`, JSON.stringify({ at, ...r }), js), env.ARCHIVE.put(`${CODTEST_KEY}${day}.json`, JSON.stringify({ at, ...r }), js),
        ]).catch(() => {});
      }
      if (r.verdict?.stopsKept === 'NO') await alert(env, 'warning', 'Cancel-on-disconnect test: Paradex ALSO cancelled our reduce-only stop. Do not turn it on as is.').catch(() => {});
      return answerInApp(env, '/latencytest cod go', text);
    })
    .catch((e) => alert(env, 'warning', `Cancel-on-disconnect test FAILED: ${String(e.message || e).slice(0, 200)}. Check open orders (/killall if any).`))
    .finally(() => { eng._latencyTest = null; });
  eng.ctx.waitUntil(eng._latencyTest);
  return Response.json({ started: true, paused, cod: true });
}

// PR #122: the Worker hands over its own log lines (commands, alerts, app) at the end of each request.
export async function routeLog(eng, url, request) {
  const body = await request.json().catch(() => null);
  LOGS.addRows(Array.isArray(body?.rows) ? body.rows.slice(0, 2000) : []);
  return Response.json({ ok: true });
}

// PR #122, read-only: the /logs answer (last hour of the technical log: counts, latest warnings and errors).
export async function routeLogs(eng, url, request) {
  const st = eng.ctx.storage;
  const hours = Math.min(24, Math.max(1, Number(url.searchParams.get('hours')) || 1));
  const from = Date.now() - hours * 3_600_000;
  const saved = [...(await st.list({ prefix: LOG_PREFIX, start: h1Key(LOG_PREFIX, from - (from % 60_000)) })).values()].flatMap((v) => v?.rows || []);
  const rows = [...saved, ...LOGS.lines].filter((r) => r[0] >= from);
  return new Response(describeLogs(rows, { hours }));
}

// PR #122, read-only: Paradex's own history of our account (fills, orders) for one window of at most one hour,
// for the archive (archive/source-paradex-account.js). GET calls only, with the login token.
export async function routeArchiveAccount(eng, url, request) {
  const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || to - from > 3_600_000) return Response.json({ error: 'bad window' }, { status: 400 });
  if (!looksSet(eng.env.PARADEX_ACCOUNT) || !looksSet(eng.env.PARADEX_PRIVATE_KEY)) return Response.json({ error: 'no Paradex keys' }, { status: 400 });
  const px = eng.px(), m = encodeURIComponent(eng.env.MARKET);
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

export async function routeDepthsize(eng, url, request) {
  // PR #119, read-only: the depth size test (counts in memory only).
  // PR #209: switched off (it ran on the trading path); the module stays for a future re-run.
  if (!eng._depth) return new Response('Depth size test: finished and switched off (PR #209). Its result is what depth-rec.js records (PR #124).', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  eng.ensureFeed();
  const m = await eng._depth.measure();
  if (url.searchParams.get('json')) return Response.json(m);
  return new Response(describeDepthSize(m), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export async function routeFeed(eng, url, request) {
  const h = eng.ensureFeed();
  if (!h) return new Response(describeFeed(null), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const lags = h.leadLag();
  if (url.searchParams.get('json')) {
    const drop = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'curve').map(([k, x]) => [k, drop(x)])) : v);
    const slim = drop(lags);
    return Response.json({ ...h.status(), place: eng._place?.status() ?? null, leadLag: slim, busy: eng._busy?.status() ?? null, desk: eng.deskLink()?.status() ?? null });
  }
  // Both books over REST at the same moment, to check the live binary feed against.
  const cfg = h1Config(eng.env);
  const base = BASES[cfg.env] || BASES.prod;
  // The REST check, 5 round trips to Paradex with its clock vs ours, and 5 reads of the pause flag
  // (the Control object, read before every new order), for the latency budget.
  let ctrl = null;
  // PR #137: each check has a time limit, so /feed always answers (a slow part shows as missing).
  const [rest] = await Promise.all([
    timed(restBooks({ base, market: cfg.market, depthUsd: cfg.depthUsd }), 5000, 'paradex books').catch(() => null),
    timed(eng.controlPing(), 5000, 'pause flag').then((c) => { ctrl = c; }).catch(() => null),
  ]);
  // The Paradex pings run alone, after the rest: nothing else in flight, so each timing is cleaner
  // (a Worker's clock only moves when a request finishes).
  const ping = await timed(pingParadex(base, { n: 7, fetchFn: (u, i) => fetch(u, i) }), 5000, 'paradex pings').catch(() => null);
  // PR #125: since when the desk holds everything (/replay, /flow, /export and the archive read there after that).
  const cov = eng.deskLink() ? await timed(eng.deskStub().coverage(), 3000, 'desk').catch(() => null) : null;
  return new Response(`${describeFeed(h.status(), lags, rest, ping, ctrl)}${eng._place ? describePlaces(eng._place.status()).join('\n') : ''}\n\n${describeBusy(eng._busy?.status())}\n${describeDesk(eng.deskLink()?.status(), cov)}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// PR #62, read-only: the recorded data from Telegram, no Terminal. Both run in the background and answer
// in the owner's chat; one at a time.
// PR #67: /flow, the Binance order-flow study (flow.js), the same way: replayed over the saved hours.
export async function routeDataJob(eng, url, request) {
  const st = eng.ctx.storage;
  const env = eng.env, isFlow = url.pathname === '/flow', isReplay = url.pathname === '/replay' || isFlow;
  if (eng._dataJob) return Response.json({ refused: 'a /replay, /flow or /export is already running' });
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
  const desk = await eng.deskForJob(from);
  const args = { kind, from, to, settings: withLiveRpiFee(jobSettings(env), eng._spec) };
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
  eng._dataJob = job
    .catch((e) => {
      const what = `${isFlow ? 'Flow study' : isReplay ? 'Replay' : 'Export'} FAILED: ${String(e.message || e).slice(0, 200)}`;
      if (toApp) appStore(env).cmdDone(id, what, false).catch(() => {});
      return alert(env, 'warning', what);
    })
    .finally(() => { eng._dataJob = null; });
  return Response.json({ started: true, hours, where: desk ? 'desk' : 'engine' });
}

// PR #113: the DTS app's Download buttons: one gzip CSV (rows or trades) straight back, no Telegram.
// One data job at a time, like /export.
export async function routeExportfile(eng, url, request) {
  const st = eng.ctx.storage;
  if (eng._dataJob) return Response.json({ refused: 'a /replay, /flow or /export is already running' }, { status: 409 });
  const kind = url.searchParams.get('kind') === 'trades' ? 'trades' : 'rows';
  const hours = parseHours(url.searchParams.get('hours'), 2, EXPORT_MAX_HOURS);
  const { from, to } = window(hours);
  // PR #125: read and compressed in the desk Worker when it holds the whole window, else here as before.
  const desk = await eng.deskForJob(from);
  const args = { kind: 'file', fileKind: kind, from, to };
  const job = (desk ? desk.job(args) : runDataJob({ ...args, readMinutes: minuteReader((o) => st.list(o)) })).then((o) => o.files[0]);
  eng._dataJob = job.catch(() => null).finally(() => { eng._dataJob = null; });
  const f = await job;
  if (f.tooBig) return Response.json({ refused: `${mb(f.size)}: too big, ask for fewer hours` }, { status: 413 });
  if (!f.lines) return Response.json({ refused: `no ${kind} saved in the last ${hours} h` }, { status: 404 });
  return new Response(f.bytes, { headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${fileName(kind, from, to)}"`, 'x-lines': String(f.lines) } });
}

export async function routeQuotes(eng, url, request) {
  // Step 2 in shadow (paper orders only): what the bot would quote now. ?json=1 for the raw numbers.
  eng.ensureFeed();
  // PR #94: ?book=rpi = the "Pro + RPI" paper book; PR #100: ?book=nohang = "No hanging exit". The text starts
  // with the books side by side.
  const book = parseBook(url.searchParams.get('book'));
  const st = eng.makerFor(book)?.status() ?? null;
  if (url.searchParams.get('json')) return Response.json(st);
  const head = describeBooks(BOOKS.map((b) => [BOOK_LABEL[b], eng.makerFor(b)?.status() ?? null]));
  return new Response(`${head ? `${head}\n\nDetail: ${BOOK_LABEL[book]} (/quotes, /quotes rpi, /quotes nohang, /quotes rpi nohang for the others)\n` : ''}${describeMaker(st)}`, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// PR #164: the engine's copy of the CRO tickets (cro.js CroGate status), read-only, for /cro.
export async function routeCroGate(eng) {
  return Response.json(eng._cro ? eng._cro.status(Date.now()) : null);
}

export async function routeStrategies(eng, url, request) {
  // PR #130: the strategy slots (paper only): what each wants and how it did. ?json=1 for the raw numbers.
  eng.ensureFeed();
  const runners = Object.values(eng._runners || {}), list = runners.map((r) => r.status());
  const pfRunner = runners.find((r) => r.account), account = pfRunner ? eng._portfolio.status(Date.now(), list[runners.indexOf(pfRunner)].mark) : null;
  if (url.searchParams.get('json')) return Response.json(account ? { slots: list, account } : list);
  return new Response(describeStrategies(list, account, eng._ind?.describe(Date.now())), { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// Dashboard live push (PR #66), read-only: 4 frames a second to the chart page (live-push.js). Reached only
// through the Worker's /app/ws, which checks the sign-in ticket first.
export async function routeLive(eng, url, request) {
  if ((request.headers.get('upgrade') || '').toLowerCase() !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
  eng.ensureFeed();
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  server.addEventListener('message', () => {});   // the page sends nothing that matters
  // PR #94: one push per paper book (?book=rpi = Pro + RPI, PR #100: ?book=nohang = No hanging exit)
  const book = parseView(url.searchParams.get('book'));
  eng._pushes ||= {};
  eng._pushes[book] ||= new LivePush(() => ({ obs: eng._h1, maker: eng.makerFor(book), rec: eng._h1?.book(book) ?? null }));
  eng._pushes[book].add(server);
  return new Response(null, { status: 101, webSocket: client });
}

// PR #128: the live push through the desk Worker's live hub. The Worker connects the page to the hub first, then
// calls this: the engine sends its frames (the same 4 a second) to the hub, which passes them to every page
// watching. One remote viewer here, however many pages there; it stops when the hub says nobody watches.
export async function routeLiveStart(eng, url, request) {
  if (!eng.deskLiveOn()) return Response.json({ refused: 'DESK_DASHBOARD is not "on" or the desk binding is missing' }, { status: 409 });
  eng.ensureFeed();
  const book = parseView(url.searchParams.get('book'));
  eng._pushes ||= {};
  eng._pushes[book] ||= new LivePush(() => ({ obs: eng._h1, maker: eng.makerFor(book), rec: eng._h1?.book(book) ?? null }));
  eng._hubs ||= {};
  const push = eng._pushes[book];
  if (!eng._hubs[book] || !push.clients.has(eng._hubs[book])) {
    eng._hubs[book] = new HubViewer({ send: (msg) => eng.deskHub().frame(book, msg), drop: (v) => push.drop(v) });
    push.add(eng._hubs[book]);
  }
  return Response.json({ started: true, book });
}

// Dashboard (PR #63), read-only: prices, paper quotes and fills between two times, and the side panel.
export async function routeChart(eng, url, request) {
  const st = eng.ctx.storage;
  const h = eng.ensureFeed();
  const now = Date.now();
  try {
    // PR #66: ?view=orders = every paper order between from and to (at most 2 h); ?view=perf = the tuning screen.
    // PR #94: ?book=rpi = the "Pro + RPI" paper book, PR #100: ?book=nohang = "No hanging exit"; otherwise
    // "Pro only" (the main one). PR #65: ?tf=1m|15m|1h|4h|1D = candles per timeframe (UTC+1).
    const q = Object.fromEntries(['view', 'tf', 'from', 'to', 'step', 'book'].map((k) => [k, url.searchParams.get(k)]));
    const book = parseView(q.book);
    const mk = eng.makerFor(book);
    const rec = h ? h.book(book) : null;
    const live = rec ? rec.unsaved() : null;
    const cfg = mk ? { maxPosition: mk.cfg.maxPosition, lot: mk.cfg.lot } : null;
    // PR #103 (Thierry): ?same=1 = "same start": every view cut to start when the youngest running book started.
    const same = url.searchParams.get('same') === '1' ? await eng.sameStart(now) : null;
    const since = same?.since ?? null;
    const panel = async () => ({ ...livePanel(h, mk, now, await eng.riskPanel()), book, books: { rpi: Boolean(eng._makers?.rpi), nohang: Boolean(eng._makers?.nohang), rpinohang: Boolean(eng._makers?.rpinohang) }, slots: Object.keys(eng._slotViews || {}), same });   // PR #157: + the slots running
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

export async function routeProbe(eng, url, request) {
  return Response.json(await probeFromHere());
}

export async function routeBinance(eng, url, request) {
  return Response.json(await binanceFromHere());
}

export async function routeLatency(eng, url, request) {
  const st = eng.ctx.storage;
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

export async function routeTg(eng, url, request) {
  const st = eng.ctx.storage;
  // One Telegram command's timings (side path, not the order path). Kept as long as the ticks.
  const r = await request.json();
  await st.put(`${TG_PREFIX}${String(Date.now()).padStart(15, '0')}`, { inMs: r.inMs, sendMs: r.sendMs });
  const stale = [...(await st.list({ prefix: TG_PREFIX, end: `${TG_PREFIX}${String(Date.now() - KEEP_MS).padStart(15, '0')}` })).keys()];
  for (let i = 0; i < stale.length; i += 128) await st.delete(stale.slice(i, i + 128));
  return Response.json({ recorded: true });
}

export async function routeMarket(eng, url, request) {
  const days = url.searchParams.get('range') === '7d' ? 7 : 1;
  const text = url.searchParams.get('full') ? await eng.marketReport() : await eng.shortMarket(days);
  return new Response(text, { headers: { 'content-type': 'text/plain' } });
}

export async function routeVersion(eng, url, request) {
  return Response.json(versionInfo(eng.env, { bornAt: eng.bornAt, feedUpMs: eng._h1 ? Date.now() - eng._h1.startedAt : null }));
}

export async function routeState(eng, url, request) {
  const st = eng.ctx.storage;
  return Response.json({
    target: await st.get('target'), last: await st.get('last'), queue: (await st.get('queue')) || [],
    inflight: (await st.get('inflight')) || null, day: (await st.get('day')) || null,
  });
}

// PR #220: the awake standby's state (its own and Control's restarts so far). Read-only.
async function routeTwin(e) {
  return Response.json((await e.ctx.storage.get('twinWatch')) || {});
}

// Answered before the minute loop is started (they do not start it).
export const EARLY_ROUTES = {
  '/alive': routeAlive,
  '/placeprobe': routePlaceprobe,
  '/egress': routeEgress,
};

// Every other route: path -> function, or { METHOD: function } when only that method is answered.
export const ROUTES = {
  '/twin': routeTwin,   // PR #220 (twin-watch.js): the awake standby's notes; being a normal route, it starts its alarm
  '/signal': routeSignal,
  '/tick': routeTick,
  '/h1/export': routeH1Export,
  '/archive/read': routeArchiveRead,
  '/latencytest': { POST: routeLatencytest },
  '/log': { POST: routeLog },
  '/logs': routeLogs,
  '/archive/account': routeArchiveAccount,
  '/depthsize': routeDepthsize,
  '/feed': routeFeed,
  '/rtt': routeRtt,
  '/replay': { POST: routeDataJob },
  '/export': { POST: routeDataJob },
  '/flow': { POST: routeDataJob },
  '/exportfile': routeExportfile,
  '/quotes': routeQuotes,
  '/strategies': routeStrategies,
  '/crogate': routeCroGate,
  '/live': routeLive,
  '/live/start': routeLiveStart,
  '/chart': routeChart,
  '/probe': routeProbe,
  '/binance': routeBinance,
  '/latency': routeLatency,
  '/tg': routeTg,
  '/market': routeMarket,
  '/version': routeVersion,
  '/state': routeState,
};

// The function for a path and method, or null (-> 404).
export function routeFor(table, path, method) {
  const r = Object.hasOwn(table, path) ? table[path] : null;
  if (!r) return null;
  return typeof r === 'function' ? r : (r[method] || null);
}
