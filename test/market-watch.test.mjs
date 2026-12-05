// Market watch: summaries, Binance fallback, timing and price lines, and the read-only wrapper.
import assert from 'node:assert/strict';
import { summarise, binanceBook, _resetBinance, timedClient, timingLine, priceLine, describeNow, pingParadex, binanceSymbol, tickDelays, summariseTicks, describeTicks, markGaps, markWatchStep, describeMark, shortReport, verdict, latencyReport, tickSource, delivery, moduleReport, moduleSplit, fromToolPayload, cloudName } from '../src/market-watch.js';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.message}`); } };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

await t('Binance symbol from the Paradex market, unless overridden', () => {
  assert.equal(binanceSymbol('BTC-USD-PERP'), 'BTCUSDT');
  assert.equal(binanceSymbol('ETH-USD-PERP', 'ETHUSDC'), 'ETHUSDC');
});

await t('Binance perp first; on HTTP 451 falls back to spot and stops asking perp', async () => {
  _resetBinance();
  const seen = [];
  const f = async (url) => { seen.push(url); return url.includes('fapi') ? json({ code: 0 }, 451) : json({ bidPrice: '100.00', askPrice: '100.02' }); };
  const a = await binanceBook('BTCUSDT', f);
  assert.equal(a.source, 'Binance spot'); assert.equal(a.bid, 100);
  seen.length = 0;
  await binanceBook('BTCUSDT', f);
  assert.ok(seen.every((u) => !u.includes('fapi')));
});

await t('All Binance sources failing: /spread says why', async () => {
  _resetBinance();
  const a = await binanceBook('BTCUSDT', async (url) => json({}, url.includes('fapi') ? 451 : 403));
  assert.equal(a, null);
  assert.match(describeNow({ pd: { bid: 1, ask: 2 }, bn: null }), /Binance perp: HTTP 451; Binance spot: HTTP 403; Binance spot \(api\): HTTP 403/);
});

await t('Binance perp used when it answers', async () => {
  _resetBinance();
  const a = await binanceBook('BTCUSDT', async () => json({ bidPrice: '59925.6', askPrice: '59925.7' }));
  assert.equal(a.source, 'Binance perp');
});

await t('Summary: gap in bp, spreads, skips incomplete samples', () => {
  const s = [
    { t: 1, pd: { bid: 99.9, ask: 100.1, ms: 50 }, bn: { bid: 100.09, ask: 100.11, source: 'Binance perp', ms: 20 } },
    { t: 2, pd: { bid: 99.9, ask: 100.1, ms: 70 }, bn: { bid: 99.89, ask: 99.91, source: 'Binance perp', ms: 30 } },
    { t: 3, pd: null, bn: { bid: 1, ask: 2, ms: 10 } },
  ];
  const m = summarise(s);
  assert.equal(m.n, 2);
  assert.ok(Math.abs(m.gapMean) < 0.05);                  // -10 bp and +10 bp average to 0
  assert.ok(Math.abs(m.gapMin + 9.99) < 0.05 && Math.abs(m.gapMax - 10.01) < 0.05);
  assert.ok(Math.abs(m.pdSpread - 20) < 0.01);
  assert.equal(m.pdMs, 60);
});

await t('Wrapper notes send, Paradex stamp, fill time and first book; passes everything through', async () => {
  const px = {
    secret: 'x',
    async bestPrices() { return { bid: '59880', ask: '59890' }; },
    async placeOrder(o) { return { id: 'o1', created_at: 1000, echo: o.size }; },
    async getOrder() { return { status: 'CLOSED', last_updated_at: 1300 }; },
    async positions() { return []; },
  };
  const marks = {};
  const w = timedClient(px, marks);
  await w.bestPrices('BTC'); await w.bestPrices('BTC');
  const r = await w.placeOrder({ size: '0.1' });
  await w.getOrder('o1');
  assert.equal(r.echo, '0.1'); assert.equal(w.secret, 'x');
  assert.deepEqual(await w.positions(), []);
  assert.equal(marks.stamped, 1000); assert.equal(marks.closed, 1300); assert.equal(marks.book.bid, '59880');
  assert.ok(marks.sent > 0 && marks.ack >= marks.sent);
});

await t('Timing line walks TV -> Cloudflare -> engine -> order -> Paradex -> filled', () => {
  const tv = Date.parse('2026-11-24T09:57:45Z');
  const line = timingLine({ tvAt: tv, edgeAt: tv + 1400, edgeColo: 'MXP' }, { start: tv + 1425, sent: tv + 1635, stamped: tv + 1695, closed: tv + 2000, ack: tv + 1700 });
  assert.equal(line, 'Timing: TV 09:57:45 -> Cloudflare (MXP) +1.4 s -> engine +25 ms -> order sent +210 ms -> Paradex stamped +60 ms -> filled +305 ms. Total 2.0 s.');
});

await t('Price line compares the Paradex book and fill with the TradingView price', () => {
  const line = priceLine({ price: 60000 }, { book: { bid: '59940', ask: '59950' } }, [{ price: '59950' }]);
  assert.equal(line, 'Prices: TradingView 60000 | Paradex 59940/59950 (mid -9.2 bp vs TradingView) | filled 59950 (-8.3 bp vs TradingView).');
  assert.equal(priceLine({}, {}, []), '');
});

await t('Now line and Paradex ping', async () => {
  assert.match(describeNow({ pd: { bid: 59882.2, ask: 59892 }, bn: { bid: 59925.6, ask: 59925.7, source: 'Binance perp' } }), /Paradex is -6\.4 bp/);
  let n = 0;
  const p = await pingParadex('https://x', { n: 3, fetchFn: async () => { n++; return json({ server_time: String(Date.now()) }); } });
  assert.equal(p.n, 3); assert.equal(n, 3); assert.ok(Math.abs(p.clockOffset) < 50);
});

await t('Paradex clock offset comes from the fastest try; a slow try (waiting on the way back) does not skew it', async () => {
  // Paradex is 1000 ms ahead. Try 1 waits 120 ms after Paradex stamps (on the way back), so its midpoint
  // guess is ~60 ms off; try 2 answers at once.
  let i = 0;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const fetchFn = async () => { const stamp = Date.now() + 1000; if (i++ === 0) await wait(120); return json({ server_time: String(stamp) }); };
  const p = await pingParadex('https://x', { n: 2, fetchFn });
  assert.ok(Math.abs(p.clockOffset - 1000) < 15, `best-try offset ${p.clockOffset}`);
  assert.ok(p.clockOffsetErr < 15);
  assert.ok(p.clockOffsetRange[0] < 960 && p.clockOffsetRange[1] > 985, JSON.stringify(p.clockOffsetRange));
});

await t('Tick delays: bar close -> TradingView -> Cloudflare -> engine', () => {
  const barOpen = Date.parse('2026-11-24T12:00:00Z');
  const d = tickDelays({ barOpen, interval: '1', tvAt: barOpen + 61_000, edgeAt: barOpen + 61_700, engineAt: barOpen + 61_850 });
  assert.equal(d.closeAt, barOpen + 60_000);
  assert.equal(d.binanceToTv, 1000); assert.equal(d.tvToCloudflare, 700); assert.equal(d.cloudflareToEngine, 150);
  assert.equal(tickDelays({ barOpen: NaN, interval: '1', tvAt: 5, edgeAt: 10, engineAt: 12 }).binanceToTv, null);
});

await t('Tick summary: gap vs Binance close, typical and slowest delays', () => {
  const ticks = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => ({ t: i, price: 100, pd: { bid: 99.9, ask: 99.92, ms: 40 },
    delays: { binanceToTv: i * 100, tvToCloudflare: 500, cloudflareToEngine: 150 } }));
  const m = summariseTicks(ticks);
  assert.equal(m.n, 10); assert.ok(Math.abs(m.gapMean + 9) < 0.01);
  assert.equal(m.binanceToTv.med, 550); assert.equal(m.binanceToTv.p90, 1000);
  const txt = describeTicks('Last hour', m);
  assert.match(txt, /Gap: Paradex -9\.0 bp vs Binance/);
  assert.match(txt, /Binance bar close -> TradingView fires: 550 ms typical, 1\.0 s slowest 10%/);
  assert.match(describeTicks('Last hour', summariseTicks([])), /no TradingView ticks yet/);
});

await t('Mark gaps and the liquidity summary', () => {
  const g = markGaps({ pd: { bid: 99.9, ask: 100.1 }, mark: 100.05, last: 100.15, index: 100 });
  assert.ok(Math.abs(g.mid + 5) < 0.01 && Math.abs(g.last - 10) < 0.01 && Math.abs(g.spread - 20) < 0.01 && Math.abs(g.index - 5) < 0.01);
  assert.equal(markGaps({ pd: { bid: 1, ask: 2 } }).mid, null);
  const txt = describeMark('Liquidity, last hour', [{ pd: { bid: 99.9, ask: 100.1 }, mark: 100 }, { pd: { bid: 100.5, ask: 100.7 }, mark: 100 }], 50);
  assert.match(txt, /2 minutes/); assert.match(txt, /60\.0 bp worst/); assert.match(txt, /1 minute\(s\) beyond the 50 bp guard/);
  assert.match(describeMark('x', [], 50), /no mark price samples/);
});

await t('Price line with the execution report: Paradex mid and mark lead, TradingView for information', () => {
  const line = priceLine({ price: 60050 }, {}, [{ price: '59950' }], { ref: '59945', bidAtStart: '59940', askAtStart: '59950', markAtStart: '59942', markGapBps: 0.5 });
  assert.equal(line, 'Prices: Paradex 59940/59950, mid 59945.0 (mark 59942.0, +0.5 bp) | filled 59950 (+0.8 bp vs mid) | TradingView (Binance USDT) 60050, -17.5 bp.');
});

await t('Short report: verdict, signed bp vs mark, p50 / p99 / max, guard, status', () => {
  // 100 minutes: mid vs mark from -1 to +3 bp, one bad minute at -40 bp below the mark.
  const samples = Array.from({ length: 100 }, (_, i) => {
    const gap = i === 50 ? -40 : (i % 5) - 1;                 // bp
    const mark = 60000, m = mark * (1 + gap / 10_000);
    return { t: i, mark, pd: { bid: m - 5, ask: m + 5, ms: 40 + (i % 10) } };
  });
  const now = { mark: 60000, pd: { bid: 60013, ask: 60023, ms: 41 } };   // mid 60018 = +3.0 bp
  const txt = shortReport({ now, samples, guard: 50, label: '24h', status: 'Flat · bot paused', at: Date.parse('2026-11-25T11:42:00Z') });
  const lines = txt.split('\n');
  assert.equal(lines[0], '✅ OK to trade · 11:42 UTC');
  assert.equal(lines[1], 'Now 60,018.0 · +3.0 bp');
  assert.equal(lines[2], 'Spread now 1.7 bp');
  assert.match(txt, /vs mark\s+\+1\.0\s+\+3\.0\s+-40\.0/);    // the worst minute keeps its minus sign
  assert.match(txt, /spread\s+1\.7\s+1\.7\s+1\.7/);
  assert.match(txt, /speed ms\s+44\s+49\s+49/);
  assert.match(txt, /Guard 50 bp hit 0\/100 min/);
  assert.equal(lines.at(-1), 'Flat · bot paused');
  assert.ok(lines.every((l) => [...l].length <= 27), 'fits a phone');
});

await t('Verdict: OK, thin past half the guard, blocked past the guard or without a mark', () => {
  assert.equal(verdict(3, 50).icon, '✅');
  assert.equal(verdict(-30, 50).icon, '⚠️');
  assert.equal(verdict(51, 50).icon, '⛔');
  assert.equal(verdict(null, 50).icon, '⛔');
  assert.match(shortReport({ now: { pd: { bid: 1, ask: 2 } }, samples: [], guard: 50, label: '24h' }), /No mark price: blocked[\s\S]*24h: no samples yet/);
});

await t('Latency: end-to-end per tool without its clock; split only when the tool sends a firing time', () => {
  const barOpen = Date.parse('2026-11-26T10:00:00Z'), close = barOpen + 60_000;
  const d = tickDelays({ barOpen, interval: '1', tvAt: NaN, edgeAt: close + 900, engineAt: close + 970 });
  assert.equal(d.endToEnd, 900); assert.equal(d.binanceToTv, null); assert.equal(d.tvToCloudflare, null);
  const tv = Array.from({ length: 100 }, (_, i) => ({ t: i, pd: { ms: 40 }, delays: { binanceToTv: 300 + i, tvToCloudflare: 1700 + i, cloudflareToEngine: 70 } }));  // old ticks: no src, no endToEnd
  const tp = Array.from({ length: 100 }, (_, i) => ({ t: i, src: 'takeprofit', pd: { ms: 40 }, delays: { endToEnd: 900 + i, cloudflareToEngine: 72 } }));
  assert.equal(tickSource(tv[0]), 'tradingview');
  const txt = latencyReport({ ticks: [...tv, ...tp], samples: [{ pd: { ms: 41 } }, { pd: { ms: 43 } }], label: '24h', at: Date.parse('2026-11-26T12:40:00Z') });
  assert.match(txt, /^⏱ Latency 24h · 12:40 UTC/);
  // total = close -> door + door -> Seoul + the Paradex round trip, until the bot hears back (TP: 949 + 72 + 40)
  assert.match(txt, /Close → order ack \(ms\)\n\s+p50\s+p99\s+max\nTP\s+1061\s+1110\s+1111\nTV\s+2208\s+2306\s+2308/);
  assert.match(txt, /TV adds up \(p50 ms\)\n trigger\s+349\n\+ delivery\s+1749\n\+ door → Seoul\s+70\n\+ Seoul ↔ Paradex\s+40\n= about\s+2208/);
  assert.match(txt, /TP adds up \(p50 ms\)\n close → door\s+949\n/);
  assert.match(txt, /TV detail[\s\S]*trigger\s+349/);
  assert.match(txt, /TP detail\s+p50\s+p99\s+max\nto door\s+949\s+998\s+999/);
  assert.match(txt, /minutes: TP 100 · TV 100/);
  assert.doesNotMatch(txt, /TP split/);   // no split for a tool without its own clock
  assert.match(txt, /Clock ✓ fastest 1700 ms/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
  assert.match(latencyReport({ ticks: [], samples: [], label: '24h' }), /No charting-tool ticks yet/);
});

await t('Whole plumbing: dry-run checks and order ack add up; real orders get their own table', () => {
  const c0 = Date.parse('2026-11-27T07:00:00Z');
  const ks = Array.from({ length: 100 }, (_, i) => ({ t: c0 + i * 60_000, pd: { ms: 40 }, dry: { checks: 200 + i, ack: 45, via: 'rest' },
    delays: { closeAt: c0 + i * 60_000, binanceToTv: 330, tvToCloudflare: 870 + i, cloudflareToEngine: 70 } }));
  ks.push({ t: c0 + 100 * 60_000, pd: { ms: 40 }, dry: { stopped: 'best price beyond cap' }, delays: { closeAt: c0 + 100 * 60_000, binanceToTv: 330, tvToCloudflare: 900, cloudflareToEngine: 70 } });
  const orders = [{ edgeAt: 0, receivedAt: 72, start: 90, sent: 330, ack: 380 }];
  const txt = latencyReport({ ticks: ks, samples: [{ pd: { ms: 40 } }], orders, label: '24h', at: c0 + 100 * 60_000 + 30_000 });
  // per minute: 330 + (870+i) + 70 + (200+i) + 45 = 1515 + 2i -> p50 (i = 49) 1613
  assert.match(txt, /Close → order ack \(ms\)\n\s+p50\s+p99\s+max\nTV\s+1613\s+1711\s+1713/);
  assert.match(txt, /TV adds up \(p50 ms\)\n trigger\s+330\n\+ delivery\s+919\n\+ door → Seoul\s+70\n\+ checks\s+249\n\+ order ack\s+45\n= about\s+1613\n\(via REST · 100\/101 min\)/);
  assert.match(txt, /checks\s+249\s+298\s+299\norder ack\s+45\s+45\s+45/);
  assert.match(txt, /\(dry run stopped early: 1\)/);
  assert.match(txt, /Real orders: 1\n\s+p50\s+p99\s+max\n→ Seoul\s+72[\s\S]*queue\s+18[\s\S]*checks\s+240[\s\S]*order ack\s+50/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
});

await t('Checks by step: each step in order, a repeated step numbered, the rest as "other"', () => {
  const c0 = Date.parse('2026-11-27T09:00:00Z');
  const steps = [['market', 44], ['position', 45], ['book', 43], ['mark', 46], ['book', 44], ['pause', 290], ['account', 47]];
  const ks = Array.from({ length: 10 }, (_, i) => ({ t: c0 + i * 60_000, pd: { ms: 40 }, dry: { checks: 570, ack: 43, via: 'rest', steps },
    delays: { closeAt: c0 + i * 60_000, binanceToTv: 330, tvToCloudflare: 880, cloudflareToEngine: 70 } }));
  ks.push({ t: c0 + 10 * 60_000, pd: { ms: 40 }, dry: { checks: 300, ack: 40, via: 'rest' }, delays: { closeAt: c0 + 10 * 60_000, binanceToTv: 330, tvToCloudflare: 880, cloudflareToEngine: 70 } });
  const txt = latencyReport({ ticks: ks, samples: [], label: '24h', at: c0 + 10 * 60_000 + 30_000 });
  assert.match(txt, /Checks by step \(10\)\n\s+p50\s+p99\s+max\nmarket\s+44[^\n]*\nposition\s+45[^\n]*\nbook\s+43[^\n]*\nmark\s+46[^\n]*\nbook 2\s+44[^\n]*\npause\s+290[^\n]*\naccount\s+47[^\n]*\nother\s+11\s/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
});

await t('By module: processing and delivery per module, adding up to the headline', () => {
  const c0 = Date.parse('2026-11-27T09:00:00Z');
  const steps = [['market', 44], ['position', 45], ['book', 38], ['mark', 46], ['book', 44], ['pause', 290], ['account', 47]];
  const tick = (i) => ({ t: c0 + i * 60_000, pd: { ms: 40 }, dry: { checks: 565, ack: 43, via: 'rest', steps },
    delays: { closeAt: c0 + i * 60_000, binanceToTv: 327, tvToCloudflare: 884, cloudflareToEngine: 70 } });
  // Paradex: 7 round trips (6 reads + ack) = 307 ms; the fastest (38) x 7 = 266 delivery, 41 processing.
  // Cloudflare: pause 290 + other (565 - 554 = 11) = 301 processing, 70 delivery.
  const m = moduleSplit(tick(0), 38);
  assert.deepEqual(m, { cfProc: 301, cfDel: 70, pxProc: 41, pxDel: 266 });
  const ks = Array.from({ length: 31 }, (_, i) => tick(i));
  ks.push({ t: c0 + 30 * 60_000, src: 'takeprofit', pd: { ms: 40 }, delays: { closeAt: c0 + 30 * 60_000, endToEnd: 950, cloudflareToEngine: 72 } });
  const txt = moduleReport({ ticks: ks, tg: [{ inMs: 820, sendMs: 140 }], label: '24h', at: c0 + 30 * 60_000 + 30_000 });
  assert.match(txt, /Close → order ack \(s\)\nTool\s+p50\s+p99\s+up\nTP\s+…\s+100%\nTV\s+1\.89\s+1\.89\s+100%/);   // 327 + 884 + 70 + 301 + 41 + 266
  assert.match(txt, /Module ms\s+proc\s+deliv\nTP\*\s+-\s+-\nTV\*\s+327\s+884\nCF\s+301\s+70\nParadex\s+41\s+266/);
  assert.match(txt, /TG ms: in ~820 · out 140/);
  assert.match(txt, /Paradex\s+41\s+266\n= TV\s+669\s+1220\n\* incl\. Binance feed/);   // proc 327+301+41, deliv 884+70+266
  assert.match(txt, /31 min · \/latency full$/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
});

await t('Same minutes everywhere, and a race on the bar closes both tools delivered', () => {
  const c0 = Date.parse('2026-11-27T10:00:00Z');
  const steps = [['market', 40], ['position', 40], ['book', 40], ['mark', 40], ['book', 40], ['pause', 250], ['account', 40]];
  const dry = { checks: 500, ack: 40, via: 'rest', steps };
  // TradingView: 1000 minutes of old data without a dry run (fast nights), then 10 slow minutes with it.
  const old = Array.from({ length: 1000 }, (_, i) => ({ t: c0 - (1000 - i) * 60_000, pd: { ms: 40 }, delays: { closeAt: c0 - (1000 - i) * 60_000, binanceToTv: 300, tvToCloudflare: 900, cloudflareToEngine: 70 } }));
  const tv = Array.from({ length: 10 }, (_, i) => ({ t: c0 + i * 60_000, pd: { ms: 40 }, dry, delays: { closeAt: c0 + i * 60_000, binanceToTv: 300, tvToCloudflare: 1700, cloudflareToEngine: 70 } }));
  // TakeProfit: the same 10 bar closes, 1500 ms to the door, except one minute at 2100.
  const tp = Array.from({ length: 10 }, (_, i) => ({ t: c0 + i * 60_000 + 1, src: 'takeprofit', pd: { ms: 40 }, dry, delays: { closeAt: c0 + i * 60_000, endToEnd: i === 3 ? 2100 : 1500, cloudflareToEngine: 70 } }));
  const txt = moduleReport({ ticks: [...old, ...tv, ...tp], label: '24h', at: c0 + 10 * 60_000 + 30_000 });
  assert.match(txt, /TV\*\s+300\s+1700/);           // the same 10 minutes as the headline, not the 1000 old ones
  assert.match(txt, /TP\*\s+-\s+1500/);
  assert.match(txt, /Race vs TV · same bars\nlead ms: \+ faster, - slower\nTool\s+won\s+lead\nTP\s+9\/10\s+\+500\n/);
  assert.match(txt, /\n20 min · /);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
});

await t('OpenMarket payload translated into a tick; anything else left alone', () => {
  const om = { type: 'alert.fired', alertId: 'x', name: 'BTCUSDT price level', symbol: 'BTCUSDT', exchange: 'BINANCE_FUTURES', interval: '1m',
    message: 'Price is above 1 (at 61748.2)', note: '', value: 61748.2, barTs: 1795779780000, firedAt: '2026-11-27T11:44:00.624Z', source: 'rule', kind: 'price' };
  assert.deepEqual(fromToolPayload(om), { src: 'openmarket', bar: 1795779780000, ts: '2026-11-27T11:44:00.624Z', tf: '1', price: 61748.2 });
  const d = tickDelays({ barOpen: 1795779780000, interval: '1', tvAt: Date.parse(om.firedAt), edgeAt: Date.parse('2026-11-27T11:44:01.100Z'), engineAt: Date.parse('2026-11-27T11:44:01.170Z') });
  assert.equal(d.binanceToTv, 624); assert.equal(d.tvToCloudflare, 476);      // bar 11:43 closes 11:44:00.000, fired .624, arrived 1.100
  assert.equal(fromToolPayload({ secret: 's', src: 'tradingview', bar: '1', price: '1' }), null);
  assert.equal(fromToolPayload(null), null);
});

await t('Sent from: cloud provider and city of each tool, from its latest webhook', () => {
  assert.equal(cloudName('Amazon.com, Inc.'), 'AWS'); assert.equal(cloudName('Google LLC'), 'GCP'); assert.equal(cloudName('Hetzner Online GmbH'), 'HTZ'); assert.equal(cloudName(undefined), null);
  const c0 = Date.parse('2026-11-27T12:00:00Z');
  const steps = [['market', 40], ['pause', 250]];
  const tick = (src, from) => ({ t: c0, src, dry: { checks: 300, ack: 40, steps }, from, delays: { closeAt: c0, endToEnd: 1000, cloudflareToEngine: 70 } });
  const txt = moduleReport({ ticks: [tick('openmarket', { org: 'Amazon.com, Inc.', city: 'Singapore', country: 'SG', colo: 'SIN' }),
    tick('mmt', { org: 'Hetzner Online GmbH', city: 'Falkenstein/Vogtland Region', country: 'DE' }),
    tick('tradingview', { org: 'Amazon.com, Inc.', city: 'Ashburn', country: 'US', colo: 'IAD' }), tick('takeprofit', undefined)], label: '24h', at: c0 + 30_000 });
  assert.match(txt, /From\nMMT HTZ Falkenstein\/Vogt DE\nOM  AWS Singapore SG\nTV  AWS Ashburn US\n/);   // a long city is cut, the country kept
  assert.doesNotMatch(txt, /TP  AWS/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
});

await t('Webhooks: missed bar closes counted per tool, rejected or lost alike', () => {
  const c0 = Date.parse('2026-11-26T10:00:00Z');
  const lost = new Set([5, 6, 40]);
  const ks = Array.from({ length: 100 }, (_, i) => i).filter((i) => !lost.has(i))
    .map((i) => ({ t: c0 + i * 60_000 + 2000, delays: { closeAt: c0 + i * 60_000, binanceToTv: 300, tvToCloudflare: 1700 } }));
  const at = c0 + 99 * 60_000 + 25_000;                       // the last bar is due
  const d = delivery(ks, at);
  assert.equal(d.due, 100); assert.equal(d.got, 97); assert.deepEqual(d.missed.map((c) => (c - c0) / 60_000), [5, 6, 40]);
  assert.equal(delivery(ks, c0 + 99 * 60_000 + 5000).due, 99);   // the bar that just closed is not due yet
  const txt = latencyReport({ ticks: ks, samples: [], label: '24h', at });
  assert.match(txt, /\nTV\s+97\/100\s+97\.0%/);
  assert.match(txt, /TV lost 3 · last 10:40/);
  assert.doesNotMatch(txt, /TV off/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
  assert.match(latencyReport({ ticks: ks.slice(0, 1), samples: [], label: '24h', at: c0 + 25_000 }), /TV\s+1\/1\s+100\.0%/);
});

await t('Webhooks: 5 or more missing minutes in a row = alert off, kept out of the uptime', () => {
  const c0 = Date.parse('2026-11-26T13:00:00Z');
  const gone = (i) => (i >= 12 && i <= 27) || i === 40 || i === 41;      // a 16-minute pause and 2 lost
  const ks = Array.from({ length: 60 }, (_, i) => i).filter((i) => !gone(i))
    .map((i) => ({ t: c0 + i * 60_000, delays: { closeAt: c0 + i * 60_000, binanceToTv: 300, tvToCloudflare: 1700 } }));
  const at = c0 + 59 * 60_000 + 25_000;
  const d = delivery(ks, at);
  assert.equal(d.due, 44); assert.equal(d.got, 42); assert.equal(d.missed.length, 2); assert.equal(d.off.length, 1); assert.equal(d.offNow, false);
  const txt = latencyReport({ ticks: ks, samples: [], label: '24h', at });
  assert.match(txt, /\nTV\s+42\/44\s+95\.4%/);
  assert.match(txt, /TV lost 2 · last 13:41/);
  assert.match(txt, /TV off 16m · 13:12-13:27/);
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
  // the alert stopped 10 minutes ago and is still off: say so
  const now = latencyReport({ ticks: ks.slice(0, -10), samples: [], label: '24h', at });
  assert.match(now, /TV off since 13:50 ⚠️/);
});

await t('Tests and timer alerts are kept out; the total row follows TradingView, else the tool with most minutes', () => {
  const c0 = Date.parse('2026-11-27T14:00:00Z');
  const dry = { checks: 300, ack: 40, via: 'rest', steps: [['market', 40], ['pause', 250]] };
  const k = (src, i, d) => ({ t: c0 + i * 60_000, src, dry, delays: { closeAt: c0 + i * 60_000, cloudflareToEngine: 70, ...d } });
  // MMT: 3 real closes, a timer alert (fired 13 s BEFORE the close it names), a send test off the minute
  const mmt = [0, 1, 2].map((i) => k('mmt', i, { binanceToTv: 300, tvToCloudflare: 900 }));
  mmt.push(k('mmt', 3, { binanceToTv: -13_000, tvToCloudflare: 900 }));
  mmt.push({ ...k('mmt', 4, { binanceToTv: 300, tvToCloudflare: 900 }), delays: { closeAt: c0 + 4 * 60_000 + 25_000, binanceToTv: 300, tvToCloudflare: 900, cloudflareToEngine: 70 } });
  mmt.push(k('mmt', 5, { binanceToTv: 45_000, tvToCloudflare: 900 }));            // fired 45 s late: not a bar-close alert
  const om = [0, 1].map((i) => k('openmarket', i, { binanceToTv: 600, tvToCloudflare: 700 }));
  const txt = moduleReport({ ticks: [...mmt, ...om], label: '24h', at: c0 + 2 * 60_000 + 30_000 });
  assert.match(txt, /\nMMT\s+[\d.]+\s+[\d.]+\s+100%\n/);
  assert.match(txt, /Race vs MMT · same bars\nlead ms: \+ faster, - slower\nTool\s+won\s+lead\nOM\s+0\/2\s+-100\n/);   // no TV: the tool with most minutes
  assert.match(txt, /= MMT\s/);
  assert.match(txt, /\n5 min · /);                                                // 3 MMT + 2 OM, the 3 fakes left out
  assert.ok(txt.split('\n').every((l) => [...l].length <= 27), 'fits a phone');
  const tv = [0, 1].map((i) => k('tradingview', i, { binanceToTv: 300, tvToCloudflare: 1300 }));
  assert.match(moduleReport({ ticks: [...mmt, ...tv], label: '24h', at: c0 + 2 * 60_000 + 30_000 }), /= TV\s/);   // TV even with fewer minutes
});

await t('An alert that is off right now is flagged under the headline', () => {
  const c0 = Date.parse('2026-11-27T14:00:00Z');
  const dry = { checks: 300, ack: 40, via: 'rest', steps: [['market', 40], ['pause', 250]] };
  const ks = Array.from({ length: 5 }, (_, i) => ({ t: c0 + i * 60_000, src: 'openmarket', dry, delays: { closeAt: c0 + i * 60_000, binanceToTv: 600, tvToCloudflare: 700, cloudflareToEngine: 70 } }));
  const txt = moduleReport({ ticks: ks, label: '24h', at: c0 + 20 * 60_000 + 30_000 });
  assert.match(txt, /\nOM\s+[\d.]+\s+[\d.]+\s+100%\n⚠️ OM off since 14:05\n/);
});

await t('PR #142: liquidity alerts only while live; paused = log only', () => {
  // Run a sequence of minutes through the step, keeping the state the engine keeps.
  const run = (mins) => {
    let alerted = false, quiet = false; const out = [];
    for (const [wide, paused] of mins) {
      const r = markWatchStep({ wide, alerted, quiet, paused });
      if (r.alerted !== undefined) alerted = r.alerted;
      if (r.quiet !== undefined) quiet = r.quiet;
      out.push(r.send ? `send:${r.send}` : r.log ? `log:${r.log}` : '-');
    }
    return out.join(' ');
  };
  // Live: unchanged (one alert wide, one back).
  assert.equal(run([[false, false], [true, false], [true, false], [false, false], [false, false]]), '- send:wide - send:back -');
  // Paused: never sent, one log line each way.
  assert.equal(run([[true, true], [true, true], [false, true], [false, true]]), 'log:wide - log:normal -');
  // Paused while wide, then resumed while still wide: the alert goes out at the first live minute.
  assert.equal(run([[true, true], [true, false], [true, false], [false, false]]), 'log:wide send:wide - send:back');
  // Alert open, then paused: the "back to normal" goes to the log only; nothing left open.
  assert.equal(run([[true, false], [true, true], [false, true], [false, false]]), 'send:wide - log:normal -');
  // Paused, gap closes after resume: nothing to send (no alert was sent), the quiet note is cleared.
  assert.equal(run([[true, true], [false, false], [true, false]]), 'log:wide - send:wide');
});

if (fails) { console.log(`\n${fails} FAILED`); process.exit(1); } else console.log('\nall market-watch tests passed');
