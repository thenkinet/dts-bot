// market-view.test.mjs (PR #129): one market view for the live paper books and /replay.
//   1. Live is unchanged: the reference and the snapshot give the same numbers as the code before this PR.
//   2. The replay now follows the live rules: spot + the perp-spot gap when the perp stops, the 3 s Paradex limit,
//      the live reason texts; a quiet market (both Binance prices still) keeps quoting.
import assert from 'node:assert/strict';
import { Feed } from '../src/feed.js';
import { FEEDS } from '../src/health.js';
import { nextBasis, pickReference, marketSnapshot, replayGate, RecordedPrices, FROZEN_MS, BASIS_KEEP_MS } from '../src/market-view.js';
import { QuoteReplay, rowsToEvents } from '../src/replay-quotes.js';
import { SNAPSHOT_COLS } from '../src/feed.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const rng = (seed = 11) => { let x = seed; return () => ((x = (x * 16807) % 2147483647) / 2147483647); };

// The reference rule exactly as feed.js had it before PR #129 (copied here to compare against).
function oldReference(f, now) {
  const fresh = (x, k) => x && now - x.at <= FEEDS[k].staleMs;
  if (fresh(f.binancePerp, 'perp')) { const price = f.binancePerpUsd(); if (price > 0) return { src: 'perp', price }; }
  if (fresh(f.binance, 'spot')) {
    const spot = f.binanceUsd();
    if (!(spot > 0)) return null;
    if (f.basis && now - f.basis.at <= 3_600_000) return { src: 'spot', price: spot * (1 + f.basis.v), basisBps: f.basis.v * 10_000 };
    return { src: 'spot-raw', price: spot };
  }
  return null;
}
function oldBasis(prev, b, at) {
  if (!prev) return { v: b, at };
  const w = 1 - Math.exp(-Math.max(0, at - prev.at) / 60_000);
  return { v: prev.v + w * (b - prev.v), at };
}

t('live: the reference is the same number as before, through perp drops, spot drops and gaps (20,000 random steps)', () => {
  const f = new Feed({ market: 'BTC-USD-PERP' });
  const r = rng();
  let at = 1_000_000, px = 100_000, perpOn = true, spotOn = true, basisOld = null, checked = 0, bySrc = {};
  for (let i = 0; i < 20_000; i++) {
    at += Math.floor(r() * 400);
    px *= 1 + (r() - 0.5) * 1e-4;
    if (r() < 0.002) perpOn = !perpOn;
    if (r() < 0.001) spotOn = !spotOn;
    if (spotOn && r() < 0.6) f.onBinance({ kind: 'bbo', symbol: 'BTCUSDT', bid: px - 1, ask: px + 1, at, exchTs: at - 20 });
    if (perpOn && r() < 0.6) {
      const prevSpotAt = f.binance?.at;
      f.onBinance({ kind: 'perpBbo', symbol: 'BTCUSDT', bid: px * 0.9996 - 0.5, ask: px * 0.9996 + 0.5, at, exchTs: at - 20 });
      const p = f.binancePerpUsd(), sp = f.binanceUsd();
      if (p > 0 && sp > 0 && !(at - prevSpotAt > 1000)) basisOld = oldBasis(basisOld, p / sp - 1, at);
    }
    assert.deepEqual(f.basis ?? null, basisOld);
    const now = at + Math.floor(r() * 3000);
    const a = f.reference(now), b = oldReference(f, now);
    assert.deepEqual(a, b, `step ${i}`);
    bySrc[a?.src ?? 'none'] = (bySrc[a?.src ?? 'none'] || 0) + 1;
    checked++;
  }
  assert.ok(bySrc.perp && bySrc.spot && bySrc.none, `every case met: ${JSON.stringify(bySrc)}`);
  assert.equal(checked, 20_000);
});

t('live: the snapshot fields are the ones maker.js built before (spread, Retail mid, missing values null)', () => {
  assert.equal(marketSnapshot({ apiBid: 99_995, apiBid2: 99_990, apiAsk2: 0 }).apiBid2, 99_990);   // qmm: Paradex's 2nd level
  const ref = { src: 'perp', price: 100_000 };
  const m = marketSnapshot({ reference: ref, apiVamp: 100_001, apiBid: 99_995, apiAsk: 100_005, apiBidSz: 0.3, apiAskSz: 0, retailBid: 99_999.5, retailAsk: 100_000.5, retailVamp: 100_000.2 });
  assert.deepEqual(m, { reference: ref, apiVamp: 100_001, apiBid: 99_995, apiAsk: 100_005, apiBidSz: 0.3, apiAskSz: null, apiBid2: null, apiAsk2: null, apiSpreadBps: (10 / 100_000) * 10_000,
    retailBid: 99_999.5, retailAsk: 100_000.5, retailMid: 100_000, retailVamp: 100_000.2 });
  const none = marketSnapshot({ reference: null, apiBid: null, apiAsk: 100, retailBid: 0, retailAsk: undefined });
  assert.deepEqual(none, { reference: null, apiVamp: null, apiBid: null, apiAsk: 100, apiBidSz: null, apiAskSz: null, apiBid2: null, apiAsk2: null, apiSpreadBps: null, retailBid: null, retailAsk: null, retailMid: null, retailVamp: null });
});

t('the gate over recorded data uses the live limit (3 s) and the live reason texts', () => {
  const ref = { src: 'perp', price: 1 };
  assert.equal(replayGate({ t: 3_000, paradexAt: 0, reference: ref }).ok, true);
  const g = replayGate({ t: 3_001, paradexAt: 0, reference: null });
  assert.deepEqual(g.reasons, [`${FEEDS.paradex.label} stale`, 'no fresh reference price (Binance perp, Hyperliquid and Binance spot all stale)']);
  assert.equal(FEEDS.paradex.label, 'Paradex connection');
});

t('recorded prices: one still while the other moves = stopped; both still = a quiet market', () => {
  const b = new RecordedPrices();
  for (let at = 0; at <= 20_000; at += 100) b.update(100_000, 99_960 + (at % 1000 ? 0 : at / 1000), at);   // perp frozen, spot moving
  assert.equal(b.stopped('perp', 20_000), true);
  assert.equal(b.view('perp', 20_000).at, -Infinity);
  assert.equal(b.view('spot', 20_000).at, 20_000);
  const q = new RecordedPrices();
  for (let at = 0; at <= 20_000; at += 100) q.update(100_000, 99_960, at);   // both still
  assert.equal(q.stopped('perp', 20_000), false);
  assert.equal(pickReference({ perp: q.view('perp', 20_000), spot: q.view('spot', 20_000) }, 20_000).src, 'perp');
  assert.ok(FROZEN_MS >= 2 * FEEDS.perp.staleMs);
});

// Recorded minutes: Paradex around px, perp = px, spot = px - 40 (a -4 bp gap). The perp freezes from `stopAt`.
function recorded({ ms = 4 * 60_000, stopAt = Infinity }) {
  const I = Object.fromEntries(SNAPSHOT_COLS.map((c, i) => [c, i]));
  const rows = [];
  let frozen = null;
  for (let at = 0; at < ms; at += 100) {
    const px = 100_000 + 20 * Math.sin(at / 7_000);
    if (at >= stopAt && frozen == null) frozen = px;
    const r = SNAPSHOT_COLS.map(() => null);
    Object.assign(r, { [I.t]: at, [I.bid]: px - 3, [I.ask]: px + 3, [I.fair]: px, [I.perpUsd]: frozen ?? px, [I.binanceUsd]: px - 40,
      [I.retailBid]: px - 0.5, [I.retailAsk]: px + 0.5, [I.perpBuy]: 0, [I.perpSell]: 0 });
    rows.push(r);
  }
  return rowsToEvents({ cols: SNAPSHOT_COLS, rows });
}

t('replay: the perp stops -> spot + the perp-spot gap, as live (before PR #129: a frozen perp, then plain spot)', () => {
  const ev = recorded({ stopAt: 2 * 60_000 });
  assert.ok(ev.some((e) => e.kind === 'ref' && e.perp != null && e.spot != null), 'both prices carried in the events');
  const r = new QuoteReplay({ QUOTING: 'shadow' });
  r.feed(ev.filter((e) => e.at < 2 * 60_000));
  assert.equal(r.reference(r.clock).src, 'perp');
  r.feed(ev.filter((e) => e.at >= 2 * 60_000 && e.at < 2 * 60_000 + FROZEN_MS + 2_000));
  const at = r.clock, ref = r.reference(at), truth = 100_000 + 20 * Math.sin(at / 7_000);
  assert.equal(ref.src, 'spot');
  assert.ok(Math.abs(ref.price - truth) < 0.5, `spot + gap ${ref.price.toFixed(2)} vs the real perp ${truth.toFixed(2)}`);
  assert.ok(Math.abs(ref.basisBps - 4) < 0.1, `gap ${ref.basisBps} bp (perp 40 above spot)`);
  const res = r.feed(ev.filter((e) => e.at >= at)).result();
  assert.ok(res.refs.spot > 0 && res.refs.perp > 0);
  assert.ok(res.st.stats.quoting > 0, 'still quoting on spot + gap');
});

t('replay: a recording where nothing stops gives the same reference as before (perp all the way)', () => {
  const ev = recorded({});
  const res = new QuoteReplay({ QUOTING: 'shadow' }).feed(ev).result();
  assert.equal(res.refs.spot, 0);
  assert.equal(res.refs.perp, ev.filter((e) => e.kind === 'ref').length);
});

t('replay: older events with one price only (px, src) still work', () => {
  const ev = recorded({}).map((e) => (e.kind === 'ref' ? { at: e.at, kind: 'ref', px: e.perp, src: 'perp' } : e));
  const res = new QuoteReplay({ QUOTING: 'shadow' }).feed(ev).result();
  assert.ok(res.st.stats.quoting > 0);
  assert.equal(res.refs.spot, 0);
});

t('basis rule shared: nextBasis ignores a missing reading; a gap older than an hour is not used', () => {
  const b = nextBasis(null, 0.0004, 0);
  assert.equal(nextBasis(b, NaN, 10), b);
  assert.equal(pickReference({ spot: { price: 100, at: BASIS_KEEP_MS + 1 }, basis: b }, BASIS_KEEP_MS + 1).src, 'spot-raw');
  assert.equal(pickReference({ spot: { price: 100, at: BASIS_KEEP_MS }, basis: b }, BASIS_KEEP_MS).src, 'spot');
});

if (fails) { console.log(`${fails} market-view test(s) FAILED`); process.exit(1); }
