// reports/feed.js: the /feed and /placeprobe text (moved out of strategy.js unchanged, PR #118). Read-only.
import { SIGN_MS_OFFLINE } from '../latency-test.js';
import { describeLag, describeFollow } from '../leadlag.js';
import { describeHealth } from '../health.js';
import { describeState } from '../paradex-state.js';
import { describeRace } from '../race.js';
import { describeRates } from '../msg-rates.js';

// PR #167: which price the reference is, in words; funding as % per 8 h (hours = the venue's own funding period).
const refName = (r) => {
  const gap = r.basisBps != null ? ` ${(r.basisBps >= 0 ? '+' : '') + r.basisBps.toFixed(1)} bp` : '';
  return { perp: 'Binance perp', hl: `Hyperliquid perp${gap} (last gap to the Binance perp: Binance perp silent)`, 'hl-raw': 'Hyperliquid perp (Binance perp silent, no gap known yet)',
    spot: `Binance spot${gap} (last perp gap)`, 'spot-raw': 'Binance spot (no perp gap known yet)' }[r.src] || r.src;
};
const pct8 = (rate, hours) => (rate == null || !Number.isFinite(rate) ? '?' : `${((rate * 8) / hours * 100).toFixed(4)}%`);
// API is the book our orders can trade against; Retail is the app's book, which can include RPI orders.
export function describeSpreads(sp) {
  if (!sp?.now && !sp?.hour?.api && !sp?.hour?.retail) return [];
  const f = (x) => (x == null || !Number.isFinite(x) ? '-' : x.toFixed(1));
  const row = (label, a, b, c, d) => `${label.padEnd(9)}${[a, b, c, d].map((x) => String(x).padStart(6)).join('')}`;
  const span = (ms) => (ms >= 3_600_000 - 60_000 ? `${(ms / 3_600_000).toFixed(ms < 36_000_000 ? 1 : 0)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);
  const lines = ['', row('Spread bp', 'now', 'p50', 'p99', 'max')];
  for (const [label, w] of [['1 h', sp.hour], ['24 h', sp.day]]) {
    if (!w || (!w.api && !w.retail)) continue;
    if (label === '24 h' && sp.hour && w.coveredMs <= sp.hour.coveredMs + 60_000) continue;   // same data as 1 h: skip
    lines.push(row(`API ${label}`, label === '1 h' ? f(sp.now?.api) : '', f(w.api?.p50), f(w.api?.p99), f(w.api?.max)));
    lines.push(row(`Ret ${label}`, label === '1 h' ? f(sp.now?.retail) : '', f(w.retail?.p50), f(w.retail?.p99), f(w.retail?.max)));
  }
  const h = sp.hour;
  if (h?.coveredMs > 0) {
    lines.push(`Data: last ${span(h.coveredMs)}${sp.day && sp.day.coveredMs > h.coveredMs + 60_000 ? ` (24 h table: ${span(sp.day.coveredMs)})` : ''}, 1 sample/s`);
  }
  if (h?.retailTighterPct != null) lines.push(`Retail tighter than API ${Math.round(h.retailTighterPct)}% of the time (1 h)`);
  lines.push('API = what our orders can trade. Ret = Retail, the app\'s book (can include RPI orders).');
  return lines;
}

// The REST check for /feed: both books read once over REST (GET /orderbook/{market}, and its
// /interactive view for Retail), so the live binary feed can be compared with an independent source.
// test/bench-feed.mjs: a Worker's clock does not move during pure computation, so it can't be timed live.
export const COMPUTE_US_PER_BOOK = 15;   // Node 22, 15 levels a side, 2026-11-29

// The latency budget for the market-making loop: how soon after a big player's move on Paradex we could
// have a cancel acknowledged, against the 300 ms delay on Retail orders. ping: pingParadex() (REST round
// trips to /system/time and Paradex's clock minus ours). One way Paradex -> us = age on arrival + clock
// offset, since the age is measured with Paradex's stamp against our clock. Read-only.
// "colo=ICN loc=KR" (from Cloudflare's trace page) -> "ICN (KR)": the data centre's airport code and country.
export function placeLabel(s) {
  const colo = /colo=([A-Z]{3})/.exec(String(s || ''))?.[1], loc = /loc=([A-Z]{2})/.exec(String(s || ''))?.[1];
  return colo ? `${colo}${loc ? ` (${loc})` : ''}` : null;
}

// /placeprobe's answer: one line per probe object, the best slots first. Read-only.
export function describePlaceProbe(rows, { region, engineSlot, controlSlot } = {}) {
  const ms = (x) => (x == null ? '?' : String(Math.round(x)));
  const line = (r) => `${r.kind.padEnd(11)}${`${r.hint} ~${r.slot}`.padEnd(11)}${(r.where || (r.error ? 'error' : '?')).padEnd(10)}${r.kind === 'engine' ? `${ms(r.rttMin)} ms to Paradex` : ''}`;
  const engines = rows.filter((r) => r.kind === 'engine').sort((a, b) => (a.rttMin ?? 1e9) - (b.rttMin ?? 1e9));
  const flags = rows.filter((r) => r.kind !== 'engine');
  const bestE = engines.find((r) => r.where);
  const sameColo = bestE ? flags.find((f) => f.where && f.where.slice(0, 3) === bestE.where.slice(0, 3)) : null;
  return [
    `Where would a new engine land? (read-only; now: ENGINE_REGION ${region || '-'}, slot ${engineSlot || '-'}, pause-flag slot ${controlSlot || '-'})`,
    'kind       hint/slot  place     round trip (best of 5)',
    ...engines.map(line),
    ...flags.map(line),
    bestE ? `Best engine: ${bestE.hint} slot ${bestE.slot}, ${bestE.where}, ${ms(bestE.rttMin)} ms.${sameColo ? ` Pause flag in the same place: ${sameColo.hint} slot ${sameColo.slot}.` : ' No pause flag landed there.'}` : 'No probe answered.',
    'Moving there is a separate PR, done while flat (the new pause flag starts paused).',
  ].join('\n');
}

// ctrl: Engine.controlPing() (reads of the pause flag, and where the engine and the Control object live).
export function describeLatency(st, ping, ctrl) {
  if (!ping) return [];
  const ms = (x) => (x == null || !Number.isFinite(x) ? '?' : `${Math.round(x)}`);
  const off = ping.clockOffset;
  const oneWay = (age) => (age != null && off != null ? Math.max(0, age + off) : null);
  const book = oneWay(st.ageMs?.book), bbo = oneWay(st.ageMs?.bbo);
  const rtt = ping.n ? ping.rttMedian : null;
  const row = (label, v, note = '') => `${label.padEnd(30)}${String(v).padStart(5)}${note ? `  ${note}` : ''}`;
  const total = book != null && rtt != null ? book + COMPUTE_US_PER_BOOK / 1000 + rtt : null;
  return [
    '',
    'Latency budget, ms (a cancel after a big player moves):',
    row('Paradex -> us, book (one way)', ms(book), `age ${ms(st.ageMs?.book)}, Paradex clock ${off >= 0 ? '+' : ''}${ms(off)}${ping.clockOffsetErr != null ? ` ±${ms(ping.clockOffsetErr)}` : ''}`),
    row('Paradex -> us, best bid/ask', ms(bbo)),
    row('our work per book update', (COMPUTE_US_PER_BOOK / 1000).toFixed(2), 'measured offline'),
    row('us -> Paradex -> us (REST)', ms(rtt), ping.n ? `best ${ms(ping.rttMin)}, ${ping.n} tries` : 'no answer'),
    row('= cancel answered after a move', ms(total), 'if a cancel takes one round trip'),
    row('Retail orders are delayed by', '300'),
    ...(ping.clockOffsetRange ? [`Paradex clock vs ours: ${ms(off)} ms from the fastest try (±${ms(ping.clockOffsetErr)}); all tries ${ms(ping.clockOffsetRange[0])} to ${ms(ping.clockOffsetRange[1])}. One-way figures move with it.`] : []),
    ...(ctrl ? [
      row('pause-flag check (Control)', ms(ctrl.n ? ctrl.median : null), ctrl.n ? `best ${ms(ctrl.min)}, ${ctrl.n} tries; before each new order, not a cancel` : 'no answer'),
      `Where: engine ${ctrl.engineWhere || '?'}, pause flag ${ctrl.controlWhere || '?'}, Paradex AWS Tokyo (Cloudflare airport codes; NRT/KIX = Japan).`,
    ] : []),
    `Placing a new order adds our signing, ~${SIGN_MS_OFFLINE} ms (measured offline); a cancel needs none.`,
    'Real order and cancel times: /latencytest.',
  ];
}

// Two lines for one book: levels, dollars and best price per side; the average price for depthUsd.
export function bookLines(label, b, depthUsd) {
  if (!b) return [];
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const k = (x) => (x == null || !Number.isFinite(x) ? '?' : x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1000)}k`);
  return [
    `${label}: ${b.bid.levels} bids ($${k(b.bid.usd)}) best ${n(b.bid.best)} · ${b.ask.levels} asks ($${k(b.ask.usd)}) best ${n(b.ask.best)}`,
    `  average price for $${k(depthUsd)}: selling ${n(b.bidVwap, 2)} · buying ${n(b.askVwap, 2)}`,
  ];
}

// The /feed answer in plain words. rest: the REST check ({ api, retail }: book summaries or { error }).
export function describeFeed(st, lags, rest, ping, ctrl) {
  if (!st) return 'H1 feed is off (H1_FEED is not "on" in wrangler.toml).';
  const n = (x, d = 1) => (x == null || !Number.isFinite(x) ? '?' : x.toFixed(d));
  const bp = (x) => (x == null ? '?' : `${x >= 0 ? '+' : ''}${x.toFixed(1)} bp`);
  const ms = (x) => (x == null ? '?' : `${Math.round(x)} ms`);
  const k = (x) => (x == null || !Number.isFinite(x) ? '?' : x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : `${Math.round(x / 1000)}k`);
  const sock = st.sockets.map((s) => `${s.state === 'open' ? '✅' : '❌'} ${s.name}: ${s.messages} msgs`
    + (s.drops ? `, reconnected ${s.drops}× (last: ${s.lastDrop || '?'})` : '')
    + (s.gaps ? `, longest quiet ${(s.gaps.maxMs / 1000).toFixed(1)} s (>1 s ${s.gaps.over1s}×, >3 s ${s.gaps.over3s}×, >15 s ${s.gaps.over15s}×)` : '')
    + (s.binary ? ` (${s.binary} binary: ${s.sbeDecoded || 0} read${s.sbeVersion != null ? `, format 1:${s.sbeVersion}` : ''}${s.sbeSkipped ? `, ${s.sbeSkipped} skipped` : ''}${s.sbeErrors ? `, ${s.sbeErrors} unreadable: ${s.sbeLastError}` : ''})` : '')
    // Frames per channel, so a channel that sends nothing shows as 0.
    + (s.subs ? `\n   · ${Object.keys(s.subs).map((ch) => `${ch.split('.')[0]} ${s.frames?.[ch.split('.')[0]] || 0}`).join(', ')}` : '')
    + Object.entries(s.subs || {}).filter(([, r]) => r !== 'ok').map(([ch, r]) => `\n   · ${ch}: ${r}`).join('')
    + (s.state !== 'open' && s.lastError ? `, ${s.lastError}` : '')
    + (s.errors?.length ? `, refused: ${s.errors.join('; ')}` : '')
    // Every address tried and its answer, when there was more than one or it was refused.
    + Object.entries(s.tried || {}).filter(([, r]) => r !== 'connected' || Object.keys(s.tried).length > 1)
      .map(([u, r]) => `\n   · ${u.replace(/^https:\/\//, '')} → ${r}`).join(''));
  const p = st.sockets[0] || {};
  const own = p.private ? `on (${st.ownOrders} resting, ${st.fills.length} recent fills)` : `off${p.authError ? ` (${p.authError})` : ' (no login)'}`;
  return [
    `H1 live feed (read-only), up ${Math.round(st.upMs / 60_000)} min, snapshot every ${st.snapshotMs} ms`,
    ...sock,
    `Own orders/fills: ${own}`,
    ...describeRates(st.msgRates),
    '',
    ...describeState(st.paradexState),
    ...describeHealth(st.health),
    ...(st.reference ? [`Reference price ${n(st.reference.price)} USD from ${refName(st.reference)}`] : []),
    '',
    `Paradex best ${n(st.bbo?.bid)} / ${n(st.bbo?.ask)}`,
    `Fair (VAMP, $${Math.round((st.depthUsd || 0) / 1000)}k a side) ${n(st.fair?.fair, 2)}${st.fair && !st.fair.filled ? ' (book thinner than the depth)' : ''}`,
    `Mark ${n(st.mark)} · Binance spot ${n(st.binanceUsd)} USD`,
    `Fair vs Binance ${bp(st.gapBps.fairVsBinance)} · fair vs mark ${bp(st.gapBps.fairVsMark)}`,
    ...(st.binancePerpUsd != null ? [`Binance perp ${n(st.binancePerpUsd)} USD · perp vs spot ${bp(st.gapBps.perpVsSpot)} · fair vs perp ${bp(st.gapBps.fairVsPerp)}`] : []),
    // PR #167: Hyperliquid, the backup when the Binance perp is silent; open interest and funding of each venue.
    ...(st.hyperliquid ? [`Hyperliquid perp ${n(st.hyperliquid.mid)} USD · Binance perp vs Hyperliquid ${bp(st.gapBps.perpVsHl)}${st.hyperliquid.gapBps != null ? ` (smoothed ${bp(st.hyperliquid.gapBps)})` : ''}`] : []),
    ...(st.hyperliquid?.ctx ? [`Hyperliquid open interest ${n(st.hyperliquid.ctx.openInterest, 1)} BTC · funding ${pct8(st.hyperliquid.ctx.funding, 1)} per 8 h`] : []),
    ...(st.binanceCtx ? [`Binance perp open interest ${n(st.binanceCtx.openInterest, 1)} BTC · funding ${pct8(st.binanceCtx.funding, 8)} per 8 h`] : []),
    // The book behind the fair price, so a wide spread or a fair price outside it can be checked by eye.
    // Each book behind the prices, so a wide spread or a fair price outside it can be checked by eye.
    // API = what our Pro orders can trade. Retail = the app's book, which can include RPI orders.
    ...bookLines('API book', st.book, st.depthUsd),
    ...bookLines('Retail book', st.bookRetail, st.depthUsd),
    // The same books read over REST, independent of the binary decoder.
    ...(rest ? ['', 'REST check (same moment, not the live feed):',
      ...(rest.api?.error ? [`API book: ${rest.api.error}`] : bookLines('API book', rest.api, st.depthUsd)),
      ...(rest.retail?.error ? [`Retail book: ${rest.retail.error}`] : bookLines('Retail book', rest.retail, st.depthUsd)),
      ...(rest.trades ? [rest.trades.error ? `Trades: ${rest.trades.error}` : `Trades: ${rest.trades.n} in the last ${Math.round(rest.trades.spanMs / 1000)} s, last ${Math.round(rest.trades.lastAgoMs / 1000)} s ago`] : [])] : []),
    ...describeSpreads(st.spreads),
    ...(st.trades ? [`Paradex trades: ${st.trades.count}${st.trades.lastAgoMs != null ? `, last ${Math.round(st.trades.lastAgoMs / 1000)} s ago` : ''}`] : []),
    '',
    `Age on arrival: Paradex best ${ms(st.ageMs.bbo)}, book ${ms(st.ageMs.book)}, trades ${ms(st.ageMs.trades)}; Binance trades ${ms(st.ageMs.binanceTrades)}${st.ageMs.binancePerp != null ? `, Binance perp best ${ms(st.ageMs.binancePerp)}, trades ${ms(st.ageMs.binancePerpTrades)} (via relay${st.perpRelay ? ` ${st.perpRelay.slot}, ${st.perpRelay.where}` : ''})` : ''}`,
    // PR #72: on Binance, does a trade reach us before the best-price change that goes with it?
    ...(st.race ? ['', 'Trade vs best price on Binance (last hour, our arrival times):', describeRace('Spot', st.race.spot), describeRace('Perp (via relay)', st.race.perp)] : []),
    '',
    'Who leads (last 10 min, 5 ms steps):',
    describeLag('Binance spot', 'Paradex best', lags?.binanceVsBbo),
    describeLag('Binance spot', 'Paradex fair', lags?.binanceVsFair),
    describeLag('Binance spot', 'Paradex Retail mid', lags?.binanceVsRetail),
    describeLag('Paradex best', 'Paradex fair', lags?.bboVsFair),
    ...(lags?.perp ? [
      describeLag('Binance perp', 'Binance spot', lags.perp.vsSpot),
      describeLag('Binance perp', 'Paradex best', lags.perp.vsBbo),
      describeLag('Binance perp', 'Paradex fair', lags.perp.vsFair),
      describeLag('Binance perp', 'Paradex Retail mid', lags.perp.vsRetail)] : []),
    '',
    'Who leads (last 10 min, 100 ms steps, up to 3 s):',
    describeLag('Binance spot', 'Paradex Retail mid', lags?.slow?.binanceVsRetail),
    describeLag('Binance spot', 'Paradex fair', lags?.slow?.binanceVsFair),
    '',
    'Does Paradex follow Binance? (share of each Binance move, 100 ms steps)',
    describeFollow('Binance', 'Retail mid', lags?.follow?.retail),
    describeFollow('Binance', 'fair', lags?.follow?.fair),
    // The same over the last hour (once there is more than 10 minutes of data).
    ...(lags?.hour?.spanMs > 11 * 60_000 ? ['', `Last ${Math.round(lags.hour.spanMs / 60_000)} min (100 ms steps):`,
      describeLag('Binance spot', 'Paradex Retail mid', lags.hour.binanceVsRetail),
      describeFollow('Binance', 'Retail mid', lags.hour.followRetail),
      describeFollow('Binance', 'fair', lags.hour.followFair)] : []),
    '',
    ...describeLatency(st, ping, ctrl),
    '',
    'Ages include any clock difference between the exchanges and us. Lead-lag uses our clock only.',
  ].join('\n');
}

// PR #94: an extra paper book's record (the same fields attachMaker fills on the Observer for the main book).
// Its quotes, fills, ended orders and markouts are kept per minute and saved with the Observer's minute under the
