// feed-stats.js (PR #210): what the signals room hears, minute by minute. Pure code (tested in Node), no network.
//
// Step 1 of the signals room only LISTENS. These numbers answer three questions before any signal is built:
//   1. Does each feed arrive, and how old is the data when it does? (age = our arrival time - the exchange's time;
//      two different clocks, so a few ms either way: UNVERIFIED accuracy)
//   2. How many messages does the room receive? Cloudflare bills them (about 20 received WebSocket messages = one
//      billed request, $0.15 per million requests), so this is the room's running cost.
//   3. How busy is the room? (the same event-loop gauge as the engine, busy.js)

export const FEEDS = ['binancePerp', 'binanceSpot', 'hyperliquid', 'paradex'];
export const FEED_NAMES = { binancePerp: 'Binance perp (relay tap)', binanceSpot: 'Binance spot', hyperliquid: 'Hyperliquid', paradex: 'Paradex' };
export const KEEP_AGES = 4000;   // age samples kept per feed per minute (enough for p99)
export const KEEP_MIN = 60;

// Cloudflare prices (docs, 5 Dec 2026; estimates): received WebSocket messages count 20:1 as requests, $0.15 per million
// requests; a Durable Object awake all month at 128 MB = ~332k GB-s, $12.50 per million GB-s (the engine already uses
// most of the 400k included, so we count it all: the high end).
export const MSGS_PER_REQUEST = 20;
export const USD_PER_M_REQUESTS = 0.15;
export const AWAKE_USD_MONTH = 4.15;
const MONTH_S = 30 * 86400;
export const messagesUsdMonth = (perS) => (perS * MONTH_S) / MSGS_PER_REQUEST / 1e6 * USD_PER_M_REQUESTS;

const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
const blank = () => ({ events: 0, trades: 0, ages: [], lastAt: null });

export class FeedStats {
  constructor() {
    this.cur = Object.fromEntries(FEEDS.map((f) => [f, blank()]));
    this.minutes = [];          // closed minutes, oldest first
    this.lastAt = Object.fromEntries(FEEDS.map((f) => [f, null]));
    this.msgBase = null;        // socket message counters at the start of the minute
    this.relay = null;          // the relay's last health note
  }

  // One event from a feed. exchTs = the exchange's own time (ms), when the message carries one.
  event(feed, at, exchTs, isTrade = false) {
    const c = this.cur[feed];
    if (!c) return;
    c.events++;
    if (isTrade) c.trades++;
    c.lastAt = at; this.lastAt[feed] = at;
    if (exchTs > 0 && c.ages.length < KEEP_AGES) c.ages.push(at - exchTs);
  }

  // Close the minute. messages = { feed: total messages received so far on that feed's sockets } (billing count).
  close(minute, messages = {}, busy = null) {
    const row = { minute, feeds: {}, busy };
    let msgs = 0;
    for (const f of FEEDS) {
      const c = this.cur[f];
      const s = [...c.ages].sort((a, b) => a - b);
      const m = this.msgBase && messages[f] != null && this.msgBase[f] != null ? Math.max(0, messages[f] - this.msgBase[f]) : null;
      if (m != null) msgs += m;
      row.feeds[f] = { events: c.events, trades: c.trades, messages: m, ageP50: pct(s, 0.5), ageP90: pct(s, 0.9), ageP99: pct(s, 0.99) };
      this.cur[f] = blank();
    }
    row.messages = this.msgBase ? msgs : null;
    this.msgBase = { ...messages };
    this.minutes.push(row);
    if (this.minutes.length > KEEP_MIN) this.minutes.shift();
    return row;
  }

  // The last hour: messages a second on average and the estimated monthly cost.
  hour() {
    const rows = this.minutes.filter((r) => r.messages != null);
    if (!rows.length) return null;
    const perS = rows.reduce((a, r) => a + r.messages, 0) / (rows.length * 60);
    return { minutes: rows.length, perS, usdMessages: messagesUsdMonth(perS), usdTotal: messagesUsdMonth(perS) + AWAKE_USD_MONTH };
  }
}

const hm = (t) => (t ? new Date(t + 3_600_000).toISOString().slice(11, 16) : '?');
const ms = (v) => (v == null ? '?' : `${Math.round(v)} ms`);

// The look-up text (lookups/signals/latest.txt): plain words, Malta time (UTC+1).
export function describeRoom({ row, hour, since, version, where, relay, sockets = {}, now = Date.now() }) {
  const L = [];
  L.push(`Signals room (${version}). STEP 1: listening only. It sends nothing to the engine and cannot trade.`);
  L.push(`Running since ${hm(since)} UTC+1${where ? `, at ${where}` : ''}.`);
  if (row?.busy?.lastMinute) {
    const b = row.busy.lastMinute;
    L.push(`Busy (event-loop delay, 50 ms timer), last minute: p50 ${b.p50} ms, p99 ${b.p99} ms, worst ${b.max} ms.`);
  }
  L.push('');
  L.push(`Last minute (${hm(row?.minute)} UTC+1), per feed:`);
  for (const f of FEEDS) {
    const r = row?.feeds?.[f], s = sockets[f];
    const state = s ? ` [${s.state}${s.drops ? `, ${s.drops} drops` : ''}${s.lastError && s.state !== 'open' ? `, ${s.lastError}` : ''}]` : '';
    if (!r) { L.push(`  ${FEED_NAMES[f]}: no data yet${state}`); continue; }
    const age = r.ageP50 == null ? 'no exchange time' : `age p50 ${ms(r.ageP50)}, p90 ${ms(r.ageP90)}, p99 ${ms(r.ageP99)}`;
    L.push(`  ${FEED_NAMES[f]}: ${r.events} updates (${r.trades} trades), ${r.messages ?? '?'} messages, ${age}${state}`);
  }
  if (relay) L.push(`Relay box (shared with the engine): CPU ${relay.cpuPct ?? '?'}% of a core, timer delay up to ${relay.loopLagMs ?? '?'} ms${relay.tapDropped ? `, ${relay.tapDropped} tap items dropped (slow reader)` : ''}.`);
  L.push('');
  if (hour) {
    L.push(`Cost (estimate): ${hour.perS.toFixed(1)} messages a second over the last ${hour.minutes} min = ~$${hour.usdMessages.toFixed(2)} a month in message billing,`);
    L.push(`  + ~$${AWAKE_USD_MONTH.toFixed(2)} a month for being awake (high end) = ~$${hour.usdTotal.toFixed(2)} a month. Design target: about $4.60.`);
  } else L.push('Cost: measuring (needs 2 minutes).');
  L.push(`Note: ages compare our clock with each exchange's; a few ms either way (unverified). Written ${hm(now)} UTC+1.`);
  return L.join('\n');
}
