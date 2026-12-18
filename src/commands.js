// commands.js: the bot's commands, shared by Telegram and the DTS app; /killall, /flatten and the reachability probes.
// Moved out of worker.js unchanged (PR #118, no behaviour change).
import { runCheck } from './check.js';
import { floorToStep, floorToTick, ceilToTick } from './paradex-client.js';
import { syncDisasterStop, describeStop, cancelKeepingStops } from './disaster.js';
import { binanceSymbol } from './market-watch.js';
import { describeBinance } from './binance-stream.js';
import { describeSlotSearch, betterStep, BETTER_RUNS } from './slot-search.js';
const SLOT_SEARCH_KEY = 'lookups/placeprobe/better.json';   // PR #180: the 3-hours-in-a-row counter
import { describeEgress } from './egress-probe.js';
import { LATENCY_TEST_MAX_CYCLES, RETAIL_TEST_MAX_CYCLES } from './latency-test.js';
import { openInterest, describeOi } from './binance-rest.js';
import { appUser, FRESH_MS } from './app/routes.js';
import { randomId } from './app/passkey.js';
import { archiveStatus } from './archive/archive.js';
import { SOURCES } from './archive/sources.js';
import { describeIncidents } from './blackbox.js';
import { croStub, describeCro } from './cro-do.js';
import { ProprClient, proprLook, describePropr } from './propr-client.js';
import { blackbox, controlCall, engine, list, setLeaderCache, looksSet, paradex, placeProbeAll, leaderSlot, versionsNow, timed, ENGINE_WAIT_MS } from './common.js';
import { binanceBoth, egressFromEngine } from './probes.js';
import { stopBps } from './engine.js';
import { telegram, alert } from './telegram.js';
import { lookupName, saveLookup } from './lookups.js';

// PR #113: one place for the bot's commands, shared by Telegram and the DTS app. line: the command
// ("/replay 12h"); out: where answers go: out.text(t) plain, out.pre(t) fixed-width; out.to/out.id: where a
// background job (/replay, /flow) answers ('app' = the app's results list, else the Telegram chat).
// PR #179: read-only look-ups also go to the private archive (lookups.js), so Claude reads them without a copy/paste.
export async function runCommand(env, line, out) {
  if (!env.ARCHIVE || !lookupName(line) || out.noArchive) return runCommandNow(env, line, out);
  const parts = [];
  const tee = { ...out, text: async (t) => { parts.push({ kind: 'text', text: String(t) }); return out.text(t); }, pre: async (t) => { parts.push({ kind: 'pre', text: String(t) }); return out.pre(t); } };
  try { return await runCommandNow(env, line, tee); }
  finally { await saveLookup(env.ARCHIVE, line, parts, { via: out.to === 'app' ? 'app' : out.to === 'archive' ? 'cron' : 'telegram' }).catch((e) => console.log(JSON.stringify({ event: 'lookup.save_failed', error: String(e?.message || e).slice(0, 120) }))); }
}

// The commands themselves.
async function runCommandNow(env, line, out) {
  const cmd = line.trim().split(/\s+/)[0].replace(/@\w+$/, '');
  // PR #122: every command run is a line of the technical log (risk actions as warnings).
  console.log(JSON.stringify({ event: 'command', cmd, args: line.trim().split(/\s+/).slice(1, 4).join(' ').slice(0, 40), via: out.to === 'app' ? 'app' : out.to === 'archive' ? 'cron' : 'telegram',
    ...(['/killall', '/flatten', '/resume', '/latencytest', '/check'].includes(cmd) || (cmd === '/leader' && line.trim().split(/\s+/).length > 1) ? { level: 'warning' } : {}) }));
  if (cmd === '/logs') {
    // PR #122, read-only: the technical log: counts, the latest warnings and errors. "/logs 6" = last 6 hours.
    const h = Math.min(24, Math.max(1, Number(line.trim().split(/\s+/)[1]) || 1));
    await out.pre((await (await engine(env).fetch(`https://engine/logs?hours=${h}`)).text()).slice(0, 3800));
  }
  if (cmd === '/incidents') {
    // PR #153, read-only: the black box (blackbox.js), read from the desk, so it answers even while the engine is stuck.
    // "/incidents" = 24 h, "/incidents 6" = 6 h, "/incidents 7d" = 7 days (30 at most).
    const a = (line.trim().split(/\s+/)[1] || '').toLowerCase();
    const hours = /^\d+d$/.test(a) ? Math.min(30, Number(a.slice(0, -1))) * 24 : Math.min(720, Math.max(1, Number(a) || 24));
    const bb = blackbox(env);
    if (!bb) await out.text('Black box: off (BLACKBOX is not "on" or the dts-desk link is missing).');
    else {
      let r = null, err = null;
      try { r = await timed(bb.readIncidents({ since: Date.now() - hours * 3_600_000 }), 10_000, 'black box'); } catch (e) { err = String(e?.message || e).slice(0, 200); }
      await out.pre(err ? `Black box: could not read it (${err}). dts-desk may be deploying: try again in a minute.` : describeIncidents(r, { hours }));
    }
  }
  if (cmd === '/leader') {
    // PR #177: which engine slot leads (home = ENGINE_SLOT, standby = ENGINE_STANDBY_SLOT). "/leader" reads;
    // "/leader home" or "/leader <slot>" hands the lead over, which also PAUSES the bot (then /resume).
    const to = (line.trim().split(/\s+/)[1] || '').toLowerCase();
    if (to && !/^(home|[0-9]{1,2})$/.test(to)) await out.text('Use /leader, /leader home or /leader <slot number>.');
    else if (to && to !== 'home' && to !== String(env.ENGINE_STANDBY_SLOT) && to !== String(env.ENGINE_SLOT)) await out.text(`Slot ${to} is neither the home slot (${env.ENGINE_SLOT}) nor the standby slot (${env.ENGINE_STANDBY_SLOT || 'not set'}).`);
    else {
      const c = await controlCall(env, to ? `/leader?to=${to === String(env.ENGINE_SLOT) ? 'home' : to}&by=${out.to === 'app' ? 'app' : 'telegram'}` : '/leader');
      setLeaderCache(c.leader ?? null);
      await out.text(describeLeader(env, c) + (to ? ' The bot is PAUSED: check /feed and /status, then /resume.' : ''));
    }
  }
  if (cmd === '/cro') {
    // PR #164, read-only: the CRO's levels per scope, limits and last changes. Read from the CRO object itself, so it
    // answers even while the engine is stuck; the engine's copy of the tickets is added when the engine answers.
    const stub = croStub(env);
    if (!stub) await out.text('CRO: not bound (wrangler.toml CRO). Without it nothing may add risk.');
    else {
      const [s, g] = await Promise.allSettled([timed(stub.state(), 10_000, 'CRO'), timed(engine(env).fetch('https://engine/crogate').then((r) => r.json()), 5_000, 'engine')]);
      await out.pre(s.status === 'fulfilled' ? describeCro(s.value, g.status === 'fulfilled' ? g.value : null) : `CRO: could not read it (${String(s.reason?.message || s.reason).slice(0, 200)}).`);
    }
  }
  if (cmd === '/propr') {
    // PR #168, READ-ONLY: the Propr challenge account (balance, positions, open orders) and how far Propr is from us
    // (round trip of its public health check). Nothing here can send an order (propr-client.js has no such code).
    const client = new ProprClient({ key: env.PROPR_API_KEY, base: env.PROPR_API });
    await out.pre(describePropr(await proprLook(client)));
  }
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
    else await out.pre(describeOi(await openInterest((u, i) => env.PERP_RELAY.fetch(u, i), binanceSymbol(env.MARKET, env.BINANCE_SYMBOL), env.PERP_RELAY_SLOT)));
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
  if (cmd === '/depthsize') {
    // PR #119, read-only: the 1-hour depth size test (how big recording the order book at every change would be).
    await out.pre((await (await engine(env).fetch('https://engine/depthsize')).text()).slice(0, 3800));
  }
  if (cmd === '/feed') {
    // H1, read-only: what the live feed sees now, and who leads.
    // PR #137: never wait forever: a stuck engine is said in plain words.
    const text = await timed(engine(env).fetch('https://engine/feed').then((r) => r.text()), 20_000, 'engine').catch((e) => `ENGINE NOT ANSWERING (${e.message}). It may be stuck: see /status.`);
    await out.pre(text.slice(0, 3500));
  }
  if (cmd === '/rtt') {
    // PR #186, read-only: p50 / p99 / max of the engine's round trips to Paradex, Hyperliquid, Propr and relay -> Binance.
    const text = await timed(engine(env).fetch('https://engine/rtt').then((r) => r.text()), 20_000, 'engine').catch((e) => `ENGINE NOT ANSWERING (${e.message}). It may be stuck: see /status.`);
    await out.pre(text.slice(0, 3500));
  }
  if (cmd === '/replay' || cmd === '/export' || cmd === '/flow') {
    // PR #62: the recorded data from Telegram (read-only). The engine answers in this chat when done.
    const arg = line.trim().split(/\s+/)[1] || '';
    const r = await (await engine(env).fetch(`https://engine${cmd}`, { method: 'POST', body: JSON.stringify({ hours: arg, to: out.to, id: out.id }) })).json();
    await out.text((r.refused ? `${cmd} refused: ${r.refused}.`
      : cmd === '/flow' ? `Running the order-flow study over the last ${r.hours} h (paper only). The tables come in about a minute.`
      : cmd === '/replay' ? `Replaying the last ${r.hours} h through step 2 (paper orders only). The table comes in about a minute.`
        : `Preparing the last ${r.hours} h as two files (rows and trades). They come in a moment.`)
      // PR #125: computed in the desk Worker when it holds the whole window, so the engine's thread is not used.
      + (r.refused ? '' : r.where === 'desk' ? ' Computed in dts-desk.' : ''));
  }
  if (cmd === '/strategies') {
    // PR #130: the strategy slots of the portfolio design (paper only).
    // PR #143: 7 slots + the account no longer fit one Telegram message: sent whole (Telegram gets it in pieces).
    await out.pre(await (await engine(env).fetch('https://engine/strategies')).text());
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
    const s = await timed(controlCall(env, ''), ENGINE_WAIT_MS, 'pause flag');
    // PR #137: a stuck engine answers "not answering" here instead of nothing at all.
    let e;
    try { e = await timed(engine(env).fetch('https://engine/state').then((r) => r.json()), ENGINE_WAIT_MS, 'engine'); } catch (err) {
      await out.text(`ENGINE NOT ANSWERING (${err.message}). Halted: ${s.halted ? 'YES' : 'no'}. The engine may be stuck: a redeploy (or a rollback in the Cloudflare dashboard) restarts it.`);
      return;
    }
    const last = e.last ? `${e.last.signalId} ${e.last.ok === false ? 'INCOMPLETE' : e.last.error ? 'FAILED' : e.last.refused || 'ok'}` : 'none';
    await out.text(`Alive. Paradex ${env.PARADEX_ENV}, ${env.MARKET}, mode ${env.EXEC_MODE || 'taker'}. Halted: ${s.halted ? 'YES' : 'no'}. Target ${e.target ?? 'none'}. Last signal: ${last}.`);
  }
  if (cmd === '/killall') {
    const r = await killAll(env);
    await out.text((r.openOrdersLeft === 0
      ? `Kill switch: HALTED, ${r.cancelled} order(s) cancelled and verified; ${r.stopsKept} stop loss(es) kept on purpose. Positions untouched; /flatten to close them.`
      : `Kill switch: HALTED, but ${r.openOrdersLeft} order(s) still open after 3 checks. Act manually now.`)
      + (r.fallback ? '\nSingle cancels failed: Paradex cancel-all was used (it removes stops too), so the disaster stop was put back.' : '')
      + `\n${r.protection}`);
  }
  if (cmd === '/flatten') {
    const r = await flatten(env);
    await out.text(r.refused ? `Flatten refused: ${r.refused}`
      : `Flatten: ${r.orders.length} order(s) sent. Positions left: ${r.positionsLeft.length ? r.positionsLeft.join('; ') + ' -> /flatten again or act manually' : 'none'}.`
        + (r.orders.some((o) => o.skipped) ? `\n${r.orders.filter((o) => o.skipped).map((o) => `${o.market}: ${o.skipped}`).join('\n')}` : ''));
  }
  if (cmd === '/resume') { await controlCall(env, '/resume'); await out.text('Resumed: halt flag cleared.'); }
  if (cmd === '/placeprobe') {
    // PR #180: the slot search, per venue (slot-search.js). A better slot 3 hourly runs in a row = one WARNING; never a move.
    const rows = await placeProbeAll(env);
    const { text, rank } = describeSlotSearch(rows, { region: env.ENGINE_REGION, engine: leaderSlot(env), standby: env.ENGINE_STANDBY_SLOT });
    await out.pre(text);
    if (env.ARCHIVE) {
      try {
        const st = await env.ARCHIVE.get(SLOT_SEARCH_KEY).then((o) => (o ? o.json() : null));
        const r = betterStep(st, rank.better, new Date().toISOString().slice(0, 13));
        await env.ARCHIVE.put(SLOT_SEARCH_KEY, JSON.stringify(r.state), { httpMetadata: { contentType: 'application/json' } });
        if (r.warn) await alert(env, 'warning', `LOCATION: slot ${rank.better.slot} (${rank.better.where || '?'}) has beaten the engine's slot by about ${Math.round(rank.better.gain)} ms (Paradex + relay hop + Hyperliquid) for ${BETTER_RUNS} hours in a row. Nothing moves by itself: /placeprobe shows the details, and moving is your decision (a PR, while flat).`);
      } catch { /* the search itself is already answered */ }
    }
  }
  if (cmd === '/latencytest') {
    // Real orders, so two steps: "/latencytest" explains, "/latencytest go [cycles]" runs.
    let args = line.trim().toLowerCase().split(/\s+/).slice(1);
    // PR #68: "/latencytest retail" explains, "/latencytest retail go [cycles]" runs the Retail version.
    const retail = args[0] === 'retail';
    // PR #192: "/latencytest rules" explains, "/latencytest rules go" checks Paradex's Retail/Pro rules: APP ONLY (Face ID).
    const rules = args[0] === 'rules';
    // PR #222: "/latencytest cod" explains, "/latencytest cod go" tests Paradex's cancel on disconnect: APP ONLY (Face ID).
    const cod = args[0] === 'cod';
    if (retail || rules || cod) args = args.slice(1);
    if (cod && args[0] !== 'go') {
      await out.text(`CANCEL-ON-DISCONNECT TEST with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}, main account. Question: when our connection dies, does Paradex take our quotes off the book by itself, and does it KEEP our stop orders? `
        + 'Two rounds: the connection closed politely (like a planned reconnect), then cut without a goodbye (like an engine restart; skipped if Cloudflare does not allow it). '
        + 'Each round: cancel-on-disconnect switched on, then one BUY post-only at a tiny size (~$20), 10% below the best bid (cannot fill), and one SELL reduce-only stop 20% below (can never open a position; if Paradex refuses it without a position, a plain stop 50% below, as in /check); the connection is dropped, both orders are read back after 3 s, and whatever is left is cancelled and checked. '
        + 'At most 6 orders, about 30 s. The account must be flat. It runs even while the bot is paused; /killall stops it.\n'
        + 'Start it from the DTS app only (Commands > Latency test "Cancel on disconnect" > Run, with Face ID). The answer comes in the app (Commands > Results) and is saved for Claude.');
      return;
    }
    if (cod) {
      if (out.to !== 'app') { await out.text('The cancel-on-disconnect test starts only from the DTS app, with Face ID (Commands > Latency test "Cancel on disconnect" > Run).'); return; }
      const r = await (await engine(env).fetch('https://engine/latencytest', { method: 'POST', body: JSON.stringify({ cod: true }) })).json();
      await out.text(r.refused ? `Cancel-on-disconnect test refused: ${r.refused}`
        : `Cancel-on-disconnect test started${r.paused ? ' (bot paused: only these test orders go out)' : ''}. Results in the app (Commands > Results) in about 30 s.`);
      return;
    }
    if (rules && args[0] !== 'go') {
      await out.text(`PARADEX RULES TEST with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}. It checks, one by one, what Paradex support told us on 5 and 9 Dec: the 300 ms speed bump on new and modified Retail orders, the 300 ms minimum quote life on cancels, the INTERACTIVE flag, that cancels cost nothing and a batch costs one unit of the Retail budget, what happens over the 3-a-second limit, that an RPI order from the Pro login has no bump, and the RPI maker fee. `
        + `Retail orders on ${looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY) ? 'the Retail subaccount' : 'the main account (no Retail subaccount keys set)'}; Pro orders on the main account.\n`
        + `About 23 orders over ~40 s, all BUY at the minimum size (~$10), post-only, 10% below the best bid so none can fill; at most 6 open at once; everything cancelled and checked at the end. Then the FILL part: for Pro, RPI and Retail in turn, one BUY at the best bid and one SELL at the best ask (minimum size, ~$10 each); when a real trader hits one, the other is cancelled and the position is closed at once with an IOC, and the fees Paradex charged are read back (up to ~4 min per kind; the account must be flat). It runs even while the bot is paused; /killall stops it.\n`
        + 'Start it from the DTS app only (Commands > Latency test "Paradex rules" > Run, with Face ID). The answer comes in the app (Commands > Results) and is saved for Claude.');
    } else if (rules) {
      if (out.to !== 'app') { await out.text('The Paradex rules test starts only from the DTS app, with Face ID (Commands > Latency test "Paradex rules" > Run).'); return; }
      const r = await (await engine(env).fetch('https://engine/latencytest', { method: 'POST', body: JSON.stringify({ rules: true }) })).json();
      await out.text(r.refused ? `Paradex rules test refused: ${r.refused}`
        : `Paradex rules test started (Retail orders on the ${r.sub ? 'Retail subaccount' : 'main account'}${r.paused ? '; bot paused: only these test orders go out' : ''}). Results in the app (Commands > Results) in about 1 to 13 minutes (the fill part waits for real traders).`);
    } else if (retail && args[0] !== 'go') {
      await out.text(`RETAIL latency test with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}, sent with a Retail (interactive) login token: Paradex adds a 300 ms speed bump to each order and cancel, charges 0 fees, and allows 3 orders a second, 30 a minute, 300 an hour, 1,000 a day (more switches the account to Pro behaviour). `
        + `Account: ${looksSet(env.PARADEX_RETAIL_ACCOUNT) && looksSet(env.PARADEX_RETAIL_PRIVATE_KEY) ? 'the Retail subaccount (PARADEX_RETAIL_ACCOUNT)' : 'the main account (no Retail subaccount keys set)'}.\n`
        + `Each cycle: one post-only BUY at the minimum size (~$10), 10% below the best bid so it cannot fill, timed until it rests, then cancelled; then one IOC BUY at the same price, which cannot fill and expires. 3 orders a cycle, 3 s apart, at most ${RETAIL_TEST_MAX_CYCLES} cycles. It runs even while the bot is paused; /killall stops it.\n`
        + 'Send "/latencytest retail go" for 3 cycles, or "/latencytest retail go 5".');
    } else if (args[0] !== 'go') {
      await out.text(`Latency test with REAL orders on Paradex ${env.PARADEX_ENV}, ${env.MARKET}. Each cycle: one post-only BUY at the minimum size (~$10), 10% below the best bid so it cannot fill; timed from sending to Paradex's answer, to our feed seeing it rest, then cancelled and timed until our feed sees it gone. It also times the one-way legs on Paradex's own clock (send -> Paradex stamp, Paradex stamp -> our private feed) and gives n/min/p50/p95/p99/max. One order at a time; anything left open is cancelled at the end. It runs even while the bot is paused (the pause still blocks everything else); /killall stops it.\n`
        + `Send "/latencytest go" for 5 cycles, or "/latencytest go 50" (at most ${LATENCY_TEST_MAX_CYCLES}). Results in about 2 s per cycle.`);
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
  status: {}, feed: {}, quotes: {}, strategies: {}, spread: {}, latency: {}, version: {}, binance: {}, egress: {}, oi: {}, placeprobe: {}, rtt: {}, archive: {}, depthsize: {}, logs: {}, incidents: {}, cro: {}, propr: {},
  replay: { face: true, job: true }, flow: { face: true, job: true },
  check: { face: true }, latencytest: { face: 'go' }, leader: { face: 'arg' },   // PR #197: 'arg' = Face ID to hand over, not to read
  killall: { face: true }, flatten: { face: true }, resume: { face: true },
};
export const appJson = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function appCommand(request, env, store, url) {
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
  const face = spec.face === true || (spec.face === 'go' && /(^|\s)go(\s|$)/.test(args)) || (spec.face === 'arg' && args !== '');
  if (face && Date.now() - u.authAt >= FRESH_MS) return appJson({ error: 'Confirm with Face ID first.', fresh: false }, 403);
  const id = spec.job ? randomId(12) : null;
  if (id) await store.cmdStart(id, line);
  const outs = [];
  const out = { text: async (t) => { outs.push({ kind: 'text', text: String(t) }); return true; }, pre: async (t) => { outs.push({ kind: 'pre', text: String(t) }); return true; }, to: 'app', id };
  // A risk command run from the app is noted in the app's inbox (PR #197; Telegram before), so nothing happens unseen.
  if (face) await alert(env, 'info', `RISK ACTION from the DTS app (${u.passkey.name}, Face ID): ${line}`).catch(() => {});
  try { await runCommand(env, line, out); } catch (e) { outs.push({ kind: 'text', text: `${line} FAILED: ${String(e.message || e).slice(0, 300)}` }); }
  if (id && !outs.some((o) => /^Replaying|^Running/.test(o.text))) await store.cmdDone(id, outs.map((o) => o.text).join('\n'), false);
  return appJson({ line, out: outs, job: id && outs.some((o) => /^Replaying|^Running/.test(o.text)) ? id : null });
}

export const COMMANDS = [
  { command: 'status', description: 'Position, limits, last signal' },
  { command: 'cro', description: 'Risk officer: levels, Propr limits, last changes' },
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
  { command: 'rtt', description: 'Round trips to Paradex, Hyperliquid, Propr, Binance: p50, p99, max (1 h, 24 h, 7 d)' },
  { command: 'egress', description: 'Seen from which country? Binance perp, other perps (read-only, ~6 s)' },
  { command: 'latencytest', description: 'Real-order latency: place, rest, cancel (asks to confirm); "retail" for Retail mode; "rules" explains the Paradex rules test (app only)' },
  { command: 'quotes', description: 'Step 2 shadow: what the bot would quote now (paper only)' },
  { command: 'strategies', description: 'Strategy slots (paper only): what each test strategy does and how it did' },
  { command: 'replay', description: 'Replay recorded hours through step 2, e.g. /replay 12h' },
  { command: 'export', description: 'Recorded rows and trades as files, e.g. /export 2h' },
  { command: 'flow', description: 'Binance order-flow study: Retail trend follower + maker alarm (paper), e.g. /flow 12h' },
  { command: 'dashboard', description: 'Trade dashboard: chart of prices, paper quotes and fills' },
  { command: 'app', description: 'Set up the DTS app on your iPhone: one-time link (10 min)' },
  { command: 'oi', description: 'Binance perp open interest now, change over 1 h (read-only, via relay)' },
  { command: 'archive', description: 'Long-term archive (R2): hours saved, still to save, gaps' },
  { command: 'depthsize', description: 'Depth size test: how big saving every order book change would be' },
  { command: 'logs', description: 'Technical log: errors, warnings, most frequent events, e.g. /logs 6' },
  { command: 'leader', description: 'Which engine slot leads (home or standby); /leader home|<slot> hands over and pauses' },
  { command: 'incidents', description: 'Black box: freezes, feed drops, restarts, slow requests (24 h; /incidents 7d)' },
];
export const setCommands = (env) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setMyCommands`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commands: COMMANDS }),
}).catch(() => {});
export async function killAll(env) {
  const halt = await controlCall(env, '/halt');                 // 1. persistent halt first
  const px = paradex(env, { kill: true });
  // 2. cancel every order EXCEPT the stop losses (PR #202: Paradex's cancel-all now removes stops too),
  // 3. verify (up to 3 reads), 4. check the disaster stop is there, re-place it if not.
  const r = await cancelKeepingStops(px, { stopMarket: env.MARKET, bps: stopBps(env) });
  return { halted: Boolean(halt.halted), openOrdersLeft: r.left, stopsKept: r.kept, cancelled: r.cancelled, fallback: r.fallback, protection: r.protection };
}

// Closes each open position with a reduce-only IOC LIMIT order capped FLATTEN_CAP_BPS (default
// 100 = 1%) beyond the touch, never a market order (review D6). Then re-reads the positions.
export async function flatten(env) {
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

// PR #177: the /leader answer in one line.
export function describeLeader(env, c) {
  const lead = c?.leader ?? env.ENGINE_SLOT;
  const since = c?.leaderSince ? `, since ${new Date(c.leaderSince + 3_600_000).toISOString().slice(5, 16).replace('T', ' ')} UTC+1 (by ${c.leaderBy || '?'})` : '';
  return `Leading engine: slot ${lead} (${c?.leader == null ? 'home' : 'STANDBY'})${since}. Home slot ${env.ENGINE_SLOT}, standby slot ${env.ENGINE_STANDBY_SLOT || 'not set: no automatic takeover'}.`;
}
