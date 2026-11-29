// Paradex binary (SBE) decoding. Frames are built here by a small test-only encoder written from
// Paradex's schema (paradex_1_0.xml, schema 1:3), plus one frame typed out byte by byte.
import assert from 'node:assert/strict';
import { decodeSbe } from '../src/sbe.js';
import { paradexSocket } from '../src/paradex-ws.js';
import { Feed } from '../src/feed.js';
import { fakeFetch } from './fake-ws.mjs';

let fails = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack}`); } };
const NULL = -9223372036854775808n;

// ---- test-only encoder (little-endian, packed) ----
class W {
  constructor() { this.parts = []; }
  u8(x) { this.parts.push(Uint8Array.of(x)); return this; }
  u16(x) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, x, true); this.parts.push(b); return this; }
  i64(x) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(x), true); this.parts.push(b); return this; }
  dec(x, exp = 8) { return this.i64(x == null ? NULL : BigInt(Math.round(x * 10 ** exp))); }
  str(s) { const b = new TextEncoder().encode(s); this.u8(b.length); this.parts.push(b); return this; }
  bytes() { const n = this.parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of this.parts) { out.set(p, o); o += p.length; } return out; }
}
const header = (w, blockLength, templateId, version = 1) => w.u16(blockLength).u16(templateId).u16(1).u16(version);
const US = (ms) => BigInt(ms) * 1000n;

function bbo({ ts = 1_795_000_000_123, seq = 7, bid, bidSize, ask, askSize, market = 'BTC-USD-PERP' }) {
  const w = header(new W(), 48, 2);
  return w.i64(US(ts)).i64(seq).dec(bid).dec(bidSize).dec(ask).dec(askSize).str(market).bytes();
}
function trade({ ts = 1_795_000_000_200, created = 1_795_000_000_190, side = 1, price, size, idStr, version = 3 }) {
  const w = header(new W(), 50, 1, version);
  w.i64(US(ts)).i64(9).i64(123456789).u8(side).dec(price).dec(size).i64(US(created)).u8(1).str('BTC-USD-PERP');
  if (idStr) w.str(idStr);
  return w.bytes();
}
function book({ pkg = 0, bids = [], asks = [], ts = 1_795_000_000_300, retail = [null, null, null, null], api = [null, null, null, null] }) {
  const w = header(new W(), 89, 3);
  w.i64(US(ts)).i64(11).u8(pkg);
  for (const x of retail) w.dec(x);                      // interactive best bid, size, ask, size @17
  w.i64(NULL);                                           // relativeSpread @49
  for (const x of api) w.dec(x);                         // API best bid, size, ask, size @57
  w.u16(16).u16(bids.length); for (const [p, s] of bids) w.dec(p).dec(s);
  w.u16(16).u16(asks.length); for (const [p, s] of asks) w.dec(p).dec(s);
  return w.str('BTC-USD-PERP').bytes();
}
function summary({ mark, index, last, funding, precise, blockLength = 248 }) {
  const w = header(new W(), blockLength, 4, 3);
  w.i64(US(1_795_000_000_400)).i64(12).dec(mark).dec(index).dec(last).dec(1e6).dec(10).dec(funding).dec(mark - 1).dec(mark + 1).dec(2e9).dec(0.01);
  for (let i = 0; i < 13; i++) w.i64(NULL);              // markIv ... externalFairPrice: null (offsets 96..199)
  w.dec(0.5).dec(0.6);                                   // bidSize @200, askSize @208
  if (blockLength >= 240) w.i64(NULL).i64(NULL).dec(precise, 12);   // forwardRate, riskFreeRate, fundingRatePrecise
  if (blockLength >= 248) w.i64(NULL);                   // settlementTwapEstimate (1:3)
  return w.str('BTC-USD-PERP').bytes();
}

await t('A BBO frame typed out byte by byte (docs example: 42000.50 = mantissa 4200050000000)', () => {
  const hex = [
    '3000 0200 0100 0100',                                 // header: blockLength 48, template 2 (bbo), schema 1, version 1
    '00 40 1e 18 24 0a 06 00',                             // ts = 1700000000000000 µs
    '05 00 00 00 00 00 00 00',                             // seq 5
    '80 00 7d e6 d1 03 00 00',                             // bid 42000.50
    'a0 86 01 00 00 00 00 00',                             // bid size 0.001
    '00 00 00 00 00 00 00 80',                             // ask: null (INT64_MIN)
    '00 00 00 00 00 00 00 80',                             // ask size: null
    '0c', Buffer.from('BTC-USD-PERP').toString('hex'),     // market
  ].join('').replace(/\s+/g, '');
  const d = decodeSbe(Buffer.from(hex, 'hex'));
  assert.equal(d.family, 'bbo');
  assert.deepEqual(d.data, { market: 'BTC-USD-PERP', seq_no: 5, last_updated_at: 1_700_000_000_000, bid: 42000.5, bid_size: 0.001, ask: null, ask_size: null });
});

await t('Trades: price, size, side, ms time, and the full id string from version 2', () => {
  const d = decodeSbe(trade({ price: 97123.4, size: 0.0123, side: 2, idStr: '1234567890123456789012345678' }));
  assert.equal(d.family, 'trades');
  assert.equal(d.data.price, 97123.4); assert.equal(d.data.size, 0.0123); assert.equal(d.data.side, 'SELL');
  assert.equal(d.data.created_at, 1_795_000_000_190); assert.equal(d.data.trade_type, 'FILL');
  assert.equal(d.data.id, '1234567890123456789012345678');
  assert.equal(decodeSbe(trade({ price: 1, size: 1, version: 1 })).data.id, '123456789', 'version 1: the int64 id');
});

await t('Order book: snapshot levels; a delta with size 0 removes a level', () => {
  const s = decodeSbe(book({ bids: [[100, 1], [99.5, 2]], asks: [[100.5, 3]] }));
  assert.equal(s.family, 'order_book'); assert.equal(s.data.update_type, 's');
  assert.deepEqual(s.data.inserts, [{ side: 'BUY', price: 100, size: 1 }, { side: 'BUY', price: 99.5, size: 2 }, { side: 'SELL', price: 100.5, size: 3 }]);
  const d = decodeSbe(book({ pkg: 1, bids: [[100, 0]], asks: [] }));
  assert.equal(d.data.update_type, 'd'); assert.deepEqual(d.data.deletes, [{ side: 'BUY', price: 100, size: 0 }]);
});

await t('Order book: Paradex\'s own Retail (interactive) and API best prices are read', () => {
  const d = decodeSbe(book({ retail: [58491.7, 0.03, 58492.4, 3.27], api: [58384.6, 0.2, 58484.2, 0.1], bids: [[58384.6, 0.2]], asks: [[58484.2, 0.1]] }));
  assert.deepEqual(d.data.best_interactive, { bid: 58491.7, bid_size: 0.03, ask: 58492.4, ask_size: 3.27 });
  assert.deepEqual(d.data.best_api, { bid: 58384.6, bid_size: 0.2, ask: 58484.2, ask_size: 0.1 });
  assert.deepEqual(decodeSbe(book({})).data.best_api, { bid: null, bid_size: null, ask: null, ask_size: null });
});

await t('Market summary: mark, index, last, precise funding when present', () => {
  const d = decodeSbe(summary({ mark: 97000.12, index: 96990.5, last: 97001, funding: 0.0001, precise: 0.000012345678 }));
  assert.equal(d.family, 'markets_summary');
  assert.equal(d.data.symbol, 'BTC-USD-PERP'); assert.equal(d.data.mark_price, 97000.12); assert.equal(d.data.underlying_price, 96990.5);
  assert.equal(d.data.last_traded_price, 97001); assert.equal(d.data.funding_rate, 0.000012345678); assert.equal(d.data.ask_size, 0.6);
  const v0 = decodeSbe(summary({ mark: 1, index: 1, last: 1, funding: 0.0001, blockLength: 216 }));
  assert.equal(v0.data.funding_rate, 0.0001, 'older layout: the -8 rate');
});

await t('Skipped: heartbeats, other schemas, unknown templates. A cut frame is an error, not a crash', () => {
  assert.equal(decodeSbe(header(new W(), 16, 40).i64(0).i64(0).bytes()), null);
  assert.equal(decodeSbe(new W().u16(48).u16(2).u16(9).u16(1).bytes()), null);
  assert.equal(decodeSbe(header(new W(), 0, 99).bytes()), null);
  assert.throws(() => decodeSbe(bbo({ bid: 1, bidSize: 1, ask: 2, askSize: 1 }).subarray(0, 30)), /too short/);
});

await t('End to end: binary frames through the Paradex socket give the feed a book, best prices and a fair price', async () => {
  const f = fakeFetch(); const feed = new Feed({ market: 'BTC-USD-PERP', depthUsd: 50 });
  const s = paradexSocket({ market: 'BTC-USD-PERP', fetchFn: f, onData: (fam, d, at) => feed.onParadex(fam, d, at), now: () => 1_795_000_000_500 });
  await s.start();
  const ws = f.find('paradex');
  const send = (u8) => { for (const fn of ws.handlers.message) fn({ data: u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) }); };
  send(bbo({ bid: 97000, bidSize: 0.5, ask: 97001, askSize: 0.4 }));
  send(book({ bids: [[97000, 1]], asks: [[97001, 1]] }));
  send(trade({ price: 97000.5, size: 0.01 }));
  send(summary({ mark: 97000.3, index: 96999, last: 97000.5, funding: 0.0001, precise: 0.0001 }));
  send(Uint8Array.of(1, 2, 3));                          // garbage: counted, not fatal
  assert.deepEqual([feed.bbo.bid, feed.bbo.ask], [97000, 97001]);
  assert.equal(feed.fair().fair, 97000.5);
  assert.equal(feed.summary.mark, 97000.3);
  assert.equal(feed.trades.last().px, 97000.5);
  assert.equal(feed.status(1_795_000_000_500).ageMs.bbo, 377, 'arrival minus Paradex stamp, in ms');
  assert.equal(s.stats.sbeDecoded, 4); assert.equal(s.stats.sbeErrors, 1); assert.equal(s.stats.sbeVersion, 3);
});

if (fails) { console.log(`\n${fails} sbe test(s) FAILED`); process.exit(1); }
console.log('\nall sbe tests passed');
