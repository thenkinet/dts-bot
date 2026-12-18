// cod-test.js (PR #222, Thierry 18 Dec, step 1 of the restart-safety plan; Gemini: "exchange-side safety first").
// Does Paradex's "cancel on disconnect" take our quotes off the book when our connection dies, and does it KEEP our
// stop orders? RUN ONLY BY THIERRY, from the DTS app (Commands > Latency test "Cancel on disconnect" > Run, Face ID):
// "/latencytest cod go". Claude never runs it; Telegram cannot start it.
//
// Paradex docs (WebSocket "order.cancel_on_disconnect", read 18 Dec 2026): params { enabled: true }; "orders placed (or
// already tracked) during this connection" are cancelled "if the WebSocket disconnects unexpectedly"; scoped to the
// connection, not kept across reconnects. Not documented: whether orders sent over REST count, whether a clean close
// counts, and whether STOP orders are cancelled too. This test answers those three with real, tiny orders.
//
// Two rounds, one per way of losing the connection:
//   clean   the socket is closed politely (close code 1000), like a planned reconnect;
//   abrupt  the network link is cut without a goodbye (raw TCP close), like an engine restart. If Cloudflare does not
//           allow the raw connection, the round is skipped and the answer says so.
// Each round: a private connection (login, cancel-on-disconnect on, our orders channel), then over REST:
//   QUOTE  BUY, post-only, minimum size (~$10), 10% below the best bid: it cannot fill;
//   STOP   SELL STOP_MARKET, REDUCE_ONLY, minimum size, trigger 20% below the mark: a reduce-only order can never open
//          a position (the bot is flat). If Paradex refuses a reduce-only stop without a position, a plain stop (no
//          flag) is placed instead, 50% below the market as in /check, and the answer says which kind was tested.
// We wait until the connection has seen them (tracked), drop it, wait COD_WAIT_MS, read both back over REST, then cancel
// whatever is left and check it is gone. At most COD_MAX_ORDERS orders in all; /killall stops it before its next step.
import { floorToTick, ceilToStep } from './paradex-client.js';

export const COD_MAX_ORDERS = 6;     // 2 rounds x (quote + stop + the plain-stop fallback)
export const COD_WAIT_MS = 3000;          // after the drop: time for Paradex to notice and cancel
const SEEN_MS = 4000;                     // how long we wait for the connection to see our orders
const READY_MS = 5000;                    // login + cancel-on-disconnect + subscription answers
const HANDSHAKE_MS = 5000;                // the raw connection's WebSocket handshake
const WS_HOST = (env) => `ws.api.${env || 'prod'}.paradex.trade`;
const WS_PATH = '/v1?sbeSchemaId=1&sbeSchemaVersion=1';

// ---------- the private connection ----------
// A JSON-RPC session on top of any socket that can send text and report text: the same in both modes.
// Gemini review: cancel-on-disconnect and the subscription are sent only once the login (auth) is answered OK.
// status: the last status the connection reported for each of our orders (to spot one Paradex closed before the cut).
export function session(sendText, market, jwt) {
  const answers = new Map(), seen = new Set(), status = new Map();
  let n = 0;
  const ids = {};
  const call = (method, params) => { const id = ++n; sendText(JSON.stringify({ jsonrpc: '2.0', method, params, id })); return id; };
  const onText = (text) => {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.id != null) {
      answers.set(m.id, m.error ? { error: m.error } : { ok: m.result ?? true });
      if (m.id === ids.auth && !m.error && ids.cod == null) {
        ids.cod = call('order.cancel_on_disconnect', { enabled: true });
        ids.sub = call('subscribe', { channel: `orders.${market}` });
      }
    }
    const d = m.params?.data;
    if (m.method === 'subscription' && d?.id) { seen.add(String(d.id)); if (d.status) status.set(String(d.id), d.status); }
  };
  const start = () => { ids.auth = call('auth', { bearer: jwt }); };
  const answer = (k) => (ids[k] == null ? null : answers.get(ids[k]) || null);
  return { onText, start, answer, seen, status };
}

// clean: Cloudflare's own WebSocket (fetch with Upgrade), closed with code 1000.
export async function openClean({ env, market, jwt, fetchFn = fetch }) {
  const res = await fetchFn(`https://${WS_HOST(env)}${WS_PATH}`, { headers: { Upgrade: 'websocket' } });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no WebSocket (HTTP ${res.status})`);
  ws.accept();
  const s = session((t) => ws.send(t), market, jwt);
  ws.addEventListener('message', (ev) => { if (typeof ev.data === 'string') s.onText(ev.data); });
  s.start();
  return { ...s, drop: async () => { try { ws.close(1000, 'dts cod test'); } catch { /* closed */ } } };
}

// abrupt: a raw TLS connection (cloudflare:sockets) speaking WebSocket by hand, then cut without a close frame.
export function frame(text, mask = crypto.getRandomValues(new Uint8Array(4))) {
  const data = new TextEncoder().encode(text), len = data.length;
  const head = len < 126 ? [0x81, 0x80 | len] : len < 65536 ? [0x81, 0x80 | 126, len >> 8, len & 255] : null;
  if (!head) throw new Error('frame too big');
  const out = new Uint8Array(head.length + 4 + len);
  out.set(head); out.set(mask, head.length);
  for (let i = 0; i < len; i++) out[head.length + 4 + i] = data[i] ^ mask[i & 3];
  return out;
}
// Reads server frames (never masked) from a byte buffer; returns { frames: [{ op, payload }], rest }.
export function unframe(buf) {
  const frames = [];
  let i = 0;
  for (;;) {
    if (buf.length - i < 2) break;
    const fin = (buf[i] & 0x80) !== 0, op = buf[i] & 0x0f; let len = buf[i + 1] & 0x7f, p = i + 2;
    if (len === 126) { if (buf.length - p < 2) break; len = (buf[p] << 8) | buf[p + 1]; p += 2; }
    else if (len === 127) { if (buf.length - p < 8) break; len = Number(new DataView(buf.buffer, buf.byteOffset + p, 8).getBigUint64(0)); p += 8; }
    if (buf.length - p < len) break;
    frames.push({ op, fin, payload: buf.slice(p, p + len) });
    i = p + len;
  }
  return { frames, rest: buf.slice(i) };
}

export async function openAbrupt({ env, market, jwt, connectFn }) {
  const connect = connectFn || (await import('cloudflare:sockets')).connect;
  const host = WS_HOST(env);
  const sock = connect({ hostname: host, port: 443 }, { secureTransport: 'on' });
  const writer = sock.writable.getWriter(), reader = sock.readable.getReader();
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  await writer.write(new TextEncoder().encode(`GET ${WS_PATH} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  let buf = new Uint8Array(0);
  const more = async () => { const { value, done } = await reader.read(); if (done) throw new Error('connection closed'); const b = new Uint8Array(buf.length + value.length); b.set(buf); b.set(value, buf.length); buf = b; };
  const cut = async () => { try { await reader.cancel(); } catch { /* gone */ } try { await writer.abort(); } catch { /* gone */ } try { await sock.close(); } catch { /* gone */ } };
  // Gemini review: the handshake has a time limit, and a refused or stalled handshake closes the socket.
  let timer;
  try {
    await Promise.race([(async () => {
      for (;;) {   // the HTTP answer (101) ends with an empty line
        const text = new TextDecoder().decode(buf), end = text.indexOf('\r\n\r\n');
        if (end >= 0) { if (!/^HTTP\/1\.1 101/.test(text)) throw new Error(`handshake refused: ${text.split('\r\n')[0]}`); buf = buf.slice(new TextEncoder().encode(text.slice(0, end + 4)).length); return; }
        await more();
      }
    })(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no handshake in ${HANDSHAKE_MS / 1000} s`)), HANDSHAKE_MS); })]);
  } catch (e) { await cut(); throw e; } finally { clearTimeout(timer); }
  const s = session((t) => writer.write(frame(t)).catch(() => {}), market, jwt);
  let open = true;
  (async () => {   // the reading loop: text to the session, pings answered (a pong carries the ping's bytes back)
    let part = null;   // a text message split over several frames (FIN bit clear, then continuation frames)
    try {
      for (;;) {
        const r = unframe(buf); buf = r.rest;
        for (const f of r.frames) {
          if (f.op === 1 && !f.fin) part = [f.payload];
          else if (f.op === 0 && part) { part.push(f.payload); if (f.fin) { s.onText(new TextDecoder().decode(join(part))); part = null; } }
          else if (f.op === 1) s.onText(new TextDecoder().decode(f.payload));
          else if (f.op === 9) await writer.write(pong(f.payload));
          else if (f.op === 8) open = false;
        }
        if (!open) break;
        await more();
      }
    } catch { /* cut */ }
  })();
  s.start();
  // The cut: the TCP connection is closed with no WebSocket goodbye, as when an engine copy disappears.
  return { ...s, drop: async () => { open = false; await cut(); } };
}
const join = (parts) => { const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
function pong(payload, mask = crypto.getRandomValues(new Uint8Array(4))) {
  const out = new Uint8Array(6 + payload.length);
  out[0] = 0x8a; out[1] = 0x80 | payload.length; out.set(mask, 2);
  for (let i = 0; i < payload.length; i++) out[6 + i] = payload[i] ^ mask[i & 3];
  return out;
}

// ---------- the test ----------
// px: the normal (Pro) Paradex client of the main account. open: { clean, abrupt } (injectable for tests).
export async function runCodTest({ px, market, env = 'prod', maxSize, stop = async () => null, open = { clean: openClean, abrupt: openAbrupt },
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), waitMs = COD_WAIT_MS, modes = ['clean', 'abrupt'] }) {
  const spec = await px.market(market);
  const top = await px.bestPrices(market);
  const bid = Number(top.bid), ask = Number(top.ask);
  if (!(bid > 0)) return { refused: 'the order book is empty' };
  const tick = spec.price_tick_size;
  const quotePrice = floorToTick(bid * 0.9, tick), stopTrigger = floorToTick(bid * 0.8, tick), plainTrigger = floorToTick(bid * 0.5, tick);
  const minSize = Number(spec.min_notional || 0) > 0 ? (Number(spec.min_notional) * 1.05) / Number(plainTrigger) : Number(spec.order_size_increment);
  const size = ceilToStep(Math.max(minSize, Number(spec.order_size_increment)), spec.order_size_increment);
  if (maxSize != null && Number(size) > Number(maxSize) + 1e-12) return { refused: `the minimum size ${size} is above MAX_POSITION ${maxSize}` };
  const pos = await px.positions().catch(() => undefined);
  if (pos === undefined) return { refused: 'could not read the account position' };
  const open0 = (Array.isArray(pos) ? pos : pos?.results || []).find((p) => p.market === market && Number(p.size) !== 0);
  if (open0) return { refused: `the account holds a ${market} position (${open0.size}): the test needs it flat` };

  let sent = 0, seq = 0;
  const left = new Set();
  const rounds = [], errors = [];
  const place = async (o) => {
    if (sent >= COD_MAX_ORDERS) throw new Error(`order cap ${COD_MAX_ORDERS} reached`);
    sent++;
    const r = await px.placeOrder({ market, size, clientId: `dts-cod-${now()}-${++seq}`, ...o });
    left.add(r.id);
    return r;
  };
  const read = async (id) => { try { const o = await px.getOrder(id); return { status: o.status, reason: o.cancel_reason || null }; } catch (e) { return { status: 'unreadable', reason: String(e.message || e).slice(0, 80) }; } };

  // Gemini review: the clean-up below always runs, whatever happens in the rounds (try/finally).
  try {
    for (const mode of modes) {
      const why = await stop();
      if (why) { errors.push(`stopped before the ${mode} round: ${why}`); break; }
      const round = { mode, quote: null, stop: null };
      rounds.push(round);
      let conn;
      try {
        await px.ensureLogin();
        conn = await open[mode]({ env, market, jwt: px.jwt });
      } catch (e) { round.skipped = `could not open the connection: ${String(e.message || e).slice(0, 120)}`; continue; }
      for (let t = 0; t < READY_MS && !(conn.answer('auth') && conn.answer('cod') && conn.answer('sub')); t += 100) await sleep(100);
      round.answers = { auth: conn.answer('auth'), cod: conn.answer('cod'), sub: conn.answer('sub') };
      // Gemini review: no order unless the login, cancel-on-disconnect AND the orders channel were all answered OK.
      const bad = ['auth', 'cod', 'sub'].find((k) => !round.answers[k] || round.answers[k].error);
      if (bad) {
        const name = { auth: 'the login', cod: 'cancel on disconnect', sub: 'the orders channel' }[bad];
        round.skipped = `${name} was not accepted: ${JSON.stringify(round.answers[bad]?.error || 'no answer').slice(0, 120)}`;
        await conn.drop(); continue;
      }
      try { round.quote = { id: (await place({ side: 'BUY', type: 'LIMIT', price: quotePrice, instruction: 'POST_ONLY' })).id }; }
      catch (e) { round.quote = { error: String(e.message || e).slice(0, 140) }; }
      try { round.stop = { kind: 'reduce-only', id: (await place({ side: 'SELL', type: 'STOP_MARKET', triggerPrice: stopTrigger, instruction: 'GTC', flags: ['REDUCE_ONLY'] })).id }; }
      catch (e) {
        const w = String(e.message || e).slice(0, 140);
        try { round.stop = { kind: 'plain', reduceOnlyRefused: w, id: (await place({ side: 'SELL', type: 'STOP_MARKET', triggerPrice: plainTrigger, instruction: 'GTC' })).id }; }
        catch (e2) { round.stop = { error: `${w}; plain stop: ${String(e2.message || e2).slice(0, 100)}` }; }
      }
      const ours = [round.quote?.id, round.stop?.id].filter(Boolean).map(String);
      for (let t = 0; t < SEEN_MS && !ours.every((id) => conn.seen.has(id)); t += 100) await sleep(100);
      round.seenOnConnection = ours.filter((id) => conn.seen.has(id)).length;
      // Gemini review: an order Paradex accepted and then closed BEFORE the cut (e.g. a reduce-only stop with no
      // position) must not be blamed on cancel on disconnect. Read both just before the cut; only OPEN ones count.
      for (const k of ['quote', 'stop']) {
        const o = round[k];
        if (!o?.id) continue;
        const b = await read(o.id), ws = conn.status.get(String(o.id));
        o.before = b.status;
        if (b.status !== 'OPEN' || ws === 'CLOSED') o.notOpenBeforeCut = `${b.status}${b.reason ? ` (${b.reason})` : ''}`;
      }
      round.droppedAt = now();
      await conn.drop();
      await sleep(waitMs);
      for (const k of ['quote', 'stop']) if (round[k]?.id) Object.assign(round[k], await read(round[k].id));
      // whatever is still open is cancelled by us, and checked
      for (const k of ['quote', 'stop']) {
        const o = round[k];
        if (!o?.id) continue;
        if (o.status === 'CLOSED') { left.delete(o.id); continue; }
        try { await px.cancelOrder(o.id); } catch { /* read back below */ }
      }
      await sleep(1000);
      for (const k of ['quote', 'stop']) {
        const o = round[k];
        if (!o?.id || o.status === 'CLOSED') continue;
        const after = await read(o.id);
        o.afterOurCancel = after.status;
        if (after.status === 'CLOSED') left.delete(o.id);
      }
    }
  } catch (e) {
    errors.push(`the test stopped on an error: ${String(e.message || e).slice(0, 120)}`);
  } finally {
    // Last safety net: any test order still open (by our client id) is cancelled.
    try {
      const rows = await px.openOrders(market);
      for (const o of (Array.isArray(rows) ? rows : rows?.results || [])) if (String(o.client_id || '').startsWith('dts-cod-')) { try { await px.cancelOrder(o.id); } catch { /* reported */ } }
      const again = await px.openOrders(market);
      const still = (Array.isArray(again) ? again : again?.results || []).filter((o) => String(o.client_id || '').startsWith('dts-cod-'));
      // /killall keeps stop orders on purpose, so a leftover test stop must be cancelled by hand.
      if (still.length) errors.push(`${still.length} test order(s) still open (client id dts-cod-...): cancel them in the Paradex app; /killall would keep a stop`);
    } catch (e) { errors.push(`final check failed: ${String(e.message || e).slice(0, 100)}: check open orders in the Paradex app`); }
  }
  return { market, size, quotePrice, stopTrigger, plainTrigger, sent, rounds, errors, verdict: verdictOf(rounds) };
}

// What the rounds say, in three answers: quotes cancelled on an abrupt cut? on a clean close? stops kept?
export function verdictOf(rounds) {
  // Gemini review: only orders OPEN just before the cut count; an unreadable order = unknown; the stop answer counts
  // only in a round where Paradex did cancel the quote (otherwise cancel on disconnect never fired), except a
  // cancelled stop, which is always a NO.
  const valid = (o) => o?.id && !o.notOpenBeforeCut;
  const ans = (o) => (o.status === 'unreadable' ? 'unknown' : o.status === 'CLOSED' ? 'yes' : 'no');
  const live = rounds.filter((x) => !x.skipped);
  const q = (m) => { const x = live.find((y) => y.mode === m); return valid(x?.quote) ? ans(x.quote) : 'not tested'; };
  const stops = live.filter((x) => valid(x.stop));
  let stopsKept;
  if (stops.some((x) => x.stop.status === 'CLOSED')) stopsKept = 'NO';
  else if (stops.some((x) => x.stop.status === 'unreadable')) stopsKept = 'unknown';
  else if (stops.some((x) => valid(x.quote) && x.quote.status === 'CLOSED')) stopsKept = 'yes';
  else stopsKept = stops.length ? 'not tested (cancel on disconnect never fired)' : 'not tested';
  const stopKind = [...new Set(stops.map((x) => x.stop.kind))].join(' + ') || null;
  return { abruptCancelsQuotes: q('abrupt'), cleanCancelsQuotes: q('clean'), stopsKept, stopKind };
}

export function describeCodTest(r) {
  if (r.refused) return `Cancel-on-disconnect test refused: ${r.refused}`;
  const v = r.verdict;
  const L = ['PARADEX CANCEL ON DISCONNECT, with real tiny orders (none could fill)', ''];
  L.push(`Connection cut without a goodbye (like an engine restart): quotes cancelled by Paradex? ${v.abruptCancelsQuotes}`);
  L.push(`Connection closed politely (like a planned reconnect): quotes cancelled by Paradex? ${v.cleanCancelsQuotes}`);
  L.push(`Stops kept? ${v.stopsKept}${v.stopKind ? ` (${v.stopKind} stop${v.stopKind === 'plain' ? ': Paradex refused a reduce-only stop with no position, so a plain one was tested' : ''})` : ''}${v.stopsKept === 'NO' ? '   WARNING: cancel on disconnect would leave a position without its stop' : ''}`);
  L.push('', `Orders: ${r.sent} sent, size ${r.size}; quote BUY post-only at ${r.quotePrice}; stop SELL reduce-only, trigger ${r.stopTrigger} (plain stop, if needed, ${r.plainTrigger}).`);
  for (const x of r.rounds) {
    if (x.skipped) { L.push(`  ${x.mode}: skipped, ${x.skipped}`); continue; }
    const o = (k) => (x[k]?.error ? `refused (${x[k].error})` : x[k]?.id ? `${x[k].notOpenBeforeCut ? `already ${x[k].notOpenBeforeCut} before the cut (not counted); ` : ''}${x[k].status}${x[k].reason ? ` (${x[k].reason})` : ''}${x[k].afterOurCancel ? `, then cancelled by us: ${x[k].afterOurCancel}` : ''}` : 'not placed');
    L.push(`  ${x.mode}: quote ${o('quote')}; stop ${o('stop')}; seen on the connection before the cut: ${x.seenOnConnection ?? 0} of 2`);
  }
  if (r.errors?.length) L.push('', ...r.errors.map((e) => `Problem: ${e}`));
  L.push('', 'Orders sent over REST while the connection was open. "seen" = Paradex was tracking them on that connection.');
  return L.join('\n');
}
