// DTS bot Worker. Routes:
//   GET  /health     liveness, plus which secrets are set (names only, never values)
//   GET  /probe      can Cloudflare reach Paradex and Binance, near the caller and from the engine? (header x-admin-token, PR #209)
//   GET  /binance    can Cloudflare receive Binance's live streams (WebSocket), from the engine and near the caller? Read-only (header x-admin-token, PR #209)
//   GET  /egress     from the engine: which country we are seen from (normal path and Gateway path), does Binance perp answer, other perps. Read-only (header x-admin-token, PR #209)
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
import { runCheck } from './check.js';
import { fromToolPayload } from './market-watch.js';
import { VERSION } from './version.js';
import { describeBinance } from './binance-stream.js';
import { describeEgress } from './egress-probe.js';
import { makeTicket, checkTicket } from './live-push.js';
import { checkInitData, parseView } from './dashboard.js';
import { DASHBOARD_HTML } from './dashboard-page.js';
import { handleApp, appUser, createEnrolLink } from './app/routes.js';
import { runArchive, LAST_RUN_KEY, orderAfterStop } from './archive/archive.js';
import { feedAuditStep } from './archive/feed-audit.js';
import { SOURCES } from './archive/sources.js';
import { deskRangeReader } from './archive/desk-read.js';
import { engineWatch, WATCH_KEY } from './watchdog.js';
import { cfStatus, copyBlackBox, cfAnalytics, CF_ANALYTICS_PREFIX } from './cf-health.js';
import { cronLookups } from './lookups.js';
import { kickListener } from './ams-listen.js';
import { paradexRulesWatch, readRules, httpGetJson, RULES_KEY } from './paradex-watch.js';
import { rulesReminder } from './rules-test.js';
import { BASES } from './paradex-client.js';
import { dashboardRead, deskDashboard, deskStub } from './desk-read-dash.js';
import { captureConsole, shipLogs } from './logbook.js';
import { refreshLeader } from './common.js';
import { APP_TICKET_KEY, MAX_ALERT_AGE_MS, OPTIONAL_SECRETS, SECRET_NAMES, allowedUsers, appStore, blackbox, controlCall, engine, engineName, esc, looksSet, page, paradex, safeEqual, telegramLinked, toMs, versionsNow } from './common.js';
import { binanceBoth, egressFromEngine, probeFromHere } from './probes.js';
import { missingSettings } from './engine.js';
import { alert, dashboardButton, telegram, telegramButton, telegramOn, telegramPre, webhookSecret } from './telegram.js';
import { appCommand, runCommand, setCommands } from './commands.js';
export { Alarms } from './app/alarms-door.js';   // the guard's alerts come in here (service binding only)
export { AppDesk } from './app/desk.js';   // PR #109: the DTS app's own store (passkeys' public keys, setup links)
// The Durable Object classes and a few names the tests read, re-exported from where they now live (PR #118).
export { Control } from './control.js';
export { Cro } from './cro-do.js';   // the CRO (risk officer), beside the pause flag
export { Engine } from './engine.js';
export { Listener } from './ams-listen.js';   // PR #187: read-only Amsterdam listener (measurement only, never trades)
export { describeVersions, SECRET_NAMES, PROBE_HINTS, PROBE_SLOTS } from './common.js';
export { APP_COMMANDS } from './commands.js';

// ---------- routes ----------
export default {
  // PR #122: every console line of a request is also kept for the technical log (logbook.js) and handed to the
  // engine once the answer is out (never awaited by it). The engine's own lines are kept by the engine.
  async fetch(request, env, ctx) {
    captureConsole('worker');
    try {
      return await this.handle(request, env, ctx);
    } finally {
      ctx?.waitUntil?.(shipLogs((rows) => engine(env).fetch('https://engine/log', { method: 'POST', body: JSON.stringify({ rows }) })));
    }
  },

  async handle(request, env, ctx) {
    const url = new URL(request.url);
    // PR #177: which engine slot leads (read from the pause flag at most every 30 s per isolate), so commands, the
    // dashboard and the watchdog reach the standby engine after a takeover. Not on the trading path.
    if (url.pathname !== '/health') await refreshLeader(env);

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

    // PR #209 (audit): these three make the ENGINE open sockets and fetches, so a stranger with the URL must not
    // be able to call them. The app and Telegram commands (/binance, /egress) call the same code directly, not here.
    if (['/probe', '/binance', '/egress'].includes(url.pathname) && !safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) {
      return new Response('forbidden', { status: 403 });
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
    // PR #130: the strategy slots (paper only), same token.
    if (url.pathname === '/strategies') {
      if (!safeEqual(request.headers.get('x-admin-token'), env.ADMIN_TOKEN)) return new Response('forbidden', { status: 403 });
      return engine(env).fetch(`https://engine/strategies${url.search}`);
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
      const book = parseView(url.searchParams.get('book'));   // PR #157: a book or a strategy slot
      // PR #128: through the desk Worker's live hub when DESK_DASHBOARD is "on": the page's socket is held there and the
      // engine sends each frame once. If the hub does not take it, straight to the engine as before.
      if (deskDashboard(env)) {
        try {
          const r = await deskStub(env, 'live').fetch(`https://desk/live?book=${book}`, { headers: { upgrade: 'websocket' } });
          if (r.status === 101) {
            const start = engine(env).fetch(`https://engine/live/start?book=${book}`).catch(() => null);
            if (ctx?.waitUntil) ctx.waitUntil(start); else await start;
            return r;
          }
        } catch { /* the engine below */ }
      }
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
      const [r, ctl] = await Promise.all([dashboardRead(env, q), lite ? null : controlCall(env, '').catch(() => null)]);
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
      // PR #197: Telegram is switched off: commands typed there are not obeyed (the DTS app's Commands tab instead).
      // 200, so Telegram does not resend; logged, so a typed command is not lost without trace.
      if (!telegramOn(env)) { console.log(JSON.stringify({ event: 'telegram.off', what: 'command ignored' })); return new Response('telegram off'); }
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
        await runCommand(env, msg.text || '', { text: (t) => telegram(env, t), pre: (t) => telegramPre(env, t) });   // PR #143: a long answer goes in pieces under Telegram's 4,096 limit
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
    await refreshLeader(env, { force: true });   // PR #177: the watchdog pings the engine that leads
    // PR #137: first, is the engine answering? (a stuck engine is told to the phone, not found by chance)
    if (env.ARCHIVE) {
      await engineWatch({
        ping: () => engine(env).fetch('https://engine/state').then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); }),
        load: () => env.ARCHIVE.get(WATCH_KEY).then((o) => (o ? o.json() : null)),
        save: (st) => env.ARCHIVE.put(WATCH_KEY, JSON.stringify(st), { httpMetadata: { contentType: 'application/json' } }),
        // PR #174: a CRITICAL also says what Cloudflare's public status page reports at that moment.
        alert: async (level, text) => alert(env, level, level === 'critical' ? `${text}\n${(await cfStatus()).line}` : text),
        note: (kind, d) => blackbox(env)?.incidents([[Date.now(), kind === 'no_answer' ? 'critical' : 'info', kind, 'front door', d]]),   // PR #153
      }).then((r) => console.log(JSON.stringify({ event: 'engine.watch', ...r }))).catch((e) => console.log(JSON.stringify({ event: 'engine.watch_failed', error: String(e?.message || e) })));
    }
    // PR #174: the black box's last 24 h copied to the private R2 archive (blackbox/), readable with Thierry's own
    // Cloudflare connector without the app sign-in; and, only if the optional read-only token is set, Cloudflare's
    // own hourly count of the engine's invocations by outcome (cf-analytics/). Neither touches the engine.
    const bbStub = blackbox(env);
    if (env.ARCHIVE && bbStub) {
      await copyBlackBox({ read: (q) => bbStub.readIncidents(q), put: (k, v) => env.ARCHIVE.put(k, v, { httpMetadata: { contentType: 'application/json' } }) })
        .then((r) => console.log(JSON.stringify({ event: 'blackbox.copy', ...r })))
        .catch((e) => console.log(JSON.stringify({ event: 'blackbox.copy_failed', error: String(e?.message || e).slice(0, 200) })));
    }
    if (env.ARCHIVE && env.CF_ANALYTICS_TOKEN && new Date(event?.scheduledTime || Date.now()).getUTCMinutes() < 10) {
      const to = Math.floor(Date.now() / 3_600_000) * 3_600_000, from = to - 3_600_000;
      const a = await cfAnalytics({ token: env.CF_ANALYTICS_TOKEN, account: env.CF_ACCOUNT_ID, from, to });
      console.log(JSON.stringify({ event: 'cf.analytics', ...a }));
      await env.ARCHIVE.put(`${CF_ANALYTICS_PREFIX}${new Date(from).toISOString().slice(0, 13)}.json`, JSON.stringify(a), { httpMetadata: { contentType: 'application/json' } }).catch(() => {});
    }
    // PR #179: the read-only look-ups (/status, /feed, /cro...) saved to the archive by the cron itself (lookups.js),
    // in the background so the archive run below never waits for them. LOOKUPS_CRON = "off" stops them.
    if (env.ARCHIVE && env.LOOKUPS_CRON !== 'off') {
      ctx.waitUntil(cronLookups({ at: event?.scheduledTime || Date.now(),
        run: async (line) => { const parts = []; const cap = { to: 'archive', text: async (t) => { parts.push({ kind: 'text', text: String(t) }); }, pre: async (t) => { parts.push({ kind: 'pre', text: String(t) }); } }; await runCommand(env, line, cap); return parts; },
        save: async () => {} })   // runCommand already saves each answer (via cron)
        .then((r) => console.log(JSON.stringify({ event: 'lookups.cron', ...r, level: r.failed.length ? 'warning' : 'info' })))
        .catch((e) => console.log(JSON.stringify({ event: 'lookups.cron_failed', error: String(e?.message || e).slice(0, 200) }))));
    }
    // PR #187: the read-only Amsterdam listener's window for this hour (10 min, until LISTEN_UNTIL): Binance perp via the
    // Tokyo relay + Hyperliquid direct, stamped in Amsterdam (ams-listen.js). Its own object in Europe; the engine never waits.
    if (env.ARCHIVE && env.LISTENER && new Date(event?.scheduledTime || Date.now()).getUTCMinutes() < 10) {
      ctx.waitUntil(kickListener(env).then((r) => console.log(JSON.stringify({ event: 'amslead.kick', ...r })))
        .catch((e) => console.log(JSON.stringify({ event: 'amslead.kick_failed', error: String(e?.message || e).slice(0, 200) }))));
    }
    // PR #141: once an hour (the first run of the hour), did Paradex change its rules for our market? Public GETs only.
    if (env.ARCHIVE && new Date(event?.scheduledTime || Date.now()).getUTCMinutes() < 10) {
      const market = env.MARKET || 'BTC-USD-PERP';
      await paradexRulesWatch({
        market,
        read: () => readRules(httpGetJson(BASES[env.PARADEX_ENV] || BASES.prod), market),
        load: () => env.ARCHIVE.get(RULES_KEY).then((o) => (o ? o.json() : null)),
        save: (st) => env.ARCHIVE.put(RULES_KEY, JSON.stringify(st), { httpMetadata: { contentType: 'application/json' } }),
        alert: (level, text) => alert(env, level, text),
      }).then((r) => console.log(JSON.stringify({ event: 'paradex.rules_watch', ...r }))).catch((e) => console.log(JSON.stringify({ event: 'paradex.rules_watch_failed', error: String(e?.message || e) })));
    }
    // PR #192: once a day (07:00 UTC = 08:00 UTC+1), remind Thierry when the Paradex rules test (real orders, app + Face
    // ID only) has not run for 7 days. Never runs the test itself.
    { const d = new Date(event?.scheduledTime || Date.now());
      if (env.ARCHIVE && env.LATENCY_TEST === 'on' && d.getUTCHours() === 7 && d.getUTCMinutes() < 10) {
        ctx.waitUntil(env.ARCHIVE.get('lookups/rulestest/latest.json').then((o) => (o ? o.json() : null)).catch(() => null)
          .then((last) => { const t = rulesReminder(last?.at, d.getTime()); return t ? alert(env, 'info', t) : null; })
          .catch((e) => console.log(JSON.stringify({ event: 'rulestest.remind_failed', error: String(e?.message || e).slice(0, 200) }))));
      } }
    // PR #194 (Thierry): the daily feed audit. Yesterday's recording vs each venue's own record (archive/feed-audit.js),
    // one part per run from 06:10 UTC (not in the first run of the hour, which has the hourly jobs); then one app INFO,
    // or a WARNING when an hour has a hole. Read-only; in the background, never in the engine. FEED_AUDIT = "off" stops it.
    { const d = new Date(event?.scheduledTime || Date.now());
      if (env.ARCHIVE && d.getUTCMinutes() >= 10) {
        ctx.waitUntil(feedAuditStep({ bucket: env.ARCHIVE, env, now: d.getTime(),
          relayFetch: env.PERP_RELAY ? (u, i) => env.PERP_RELAY.fetch(u, i) : null,
          alert: (level, text) => alert(env, level, text) })
          .then((r) => { if (r.did !== 'done' && r.did !== 'wait') console.log(JSON.stringify({ event: 'feed.audit', ...r, level: r.did === 'retry' ? 'warning' : 'info' })); })
          .catch((e) => console.log(JSON.stringify({ event: 'feed.audit_failed', level: 'warning', error: String(e?.message || e).slice(0, 200) }))));
      } }
    if (!env.ARCHIVE && !env.RESEARCH) return;   // no bucket bound yet: nothing to do
    const engineRead = async (prefix, from, to) => {
      const r = await engine(env).fetch(`https://engine/archive/read?prefix=${encodeURIComponent(prefix)}&from=${from}&to=${to}`);
      if (!r.ok) throw new Error(`engine read ${prefix} -> HTTP ${r.status}`);
      return r.json();
    };
    // PR #125: hours the desk Worker's copy holds are read there, off the engine's thread (archive/desk-read.js).
    const desk = env.DESK_COPY === 'on' && env.DESK_RECORDER ? env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName('recorder'), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined) : null;
    const readRange = deskRangeReader({ desk, engineRead, log: (e) => console.log(JSON.stringify(e)) });
    // PR #122: Paradex's own history of our account (fills, orders), read by the engine (GET calls only).
    const readAccount = async (from, to) => {
      const r = await engine(env).fetch(`https://engine/archive/account?from=${from}&to=${to}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`engine account read -> ${j.error || `HTTP ${r.status}`}`);
      return j;
    };
    captureConsole('worker');
    // The last run's report, so /archive can show a source that keeps failing (e.g. a venue refusing us). PR #126:
    // also written before each source (done: false), so a run Cloudflare stops still shows where it stopped.
    const startedAt = Date.now();
    const writeRun = (report, extra) => (env.ARCHIVE
      ? env.ARCHIVE.put(LAST_RUN_KEY, JSON.stringify({ at: Date.now(), startedAt, report, ...extra }), { httpMetadata: { contentType: 'application/json' } }).catch(() => {})
      : null);
    // PR #127: a source the previous run was stopped in goes last (archive.js orderAfterStop), and the log says so.
    const lastRun = env.ARCHIVE ? await env.ARCHIVE.get(LAST_RUN_KEY).then((o) => (o ? o.json() : null)).catch(() => null) : null;
    const { sources, stuck } = orderAfterStop(SOURCES, lastRun);
    if (stuck) console.warn(JSON.stringify({ event: 'archive.run_stopped', level: 'warning', source: stuck, startedAt: lastRun.startedAt ?? null }));
    ctx.waitUntil(runArchive({ sources, env, readRange, readAccount, now: event?.scheduledTime || Date.now(), version: VERSION,
      onProgress: (report, current) => writeRun(report, { done: false, current }) })
      .then(async (report) => {
        console.log(JSON.stringify({ event: 'archive.run', ms: Date.now() - startedAt, report, reads: readRange.counts }));   // PR #125: reads = desk / engine
        await writeRun(report, { done: true });
        // PR #122: the hourly reconciliation of our records vs Paradex's: any difference is one app warning.
        const diffs = report.flatMap((r) => r.saved.map((x) => x.alert).filter(Boolean));
        if (diffs.length) await alert(env, 'warning', diffs.join('\n\n').slice(0, 3500));
        // Only our own recording warns: it is the one that can be lost (7 days). History sources just retry.
        const failed = report.filter((r) => r.error && SOURCES.find((x) => x.id === r.source)?.kind === 'recorder');
        // At most one warning an hour (the first run of the hour), so a lasting problem doesn't flood the phone.
        if (failed.length && new Date().getUTCMinutes() < 10) {
          await alert(env, 'warning', `Archive: could not save to R2 (${failed.map((r) => `${r.source}: ${r.error}`).join('; ')}). It retries every 10 min; hours stay in the engine for 7 days.`);
        }
      })
      .finally(() => shipLogs((rows) => engine(env).fetch('https://engine/log', { method: 'POST', body: JSON.stringify({ rows }) }))));
  },
};
