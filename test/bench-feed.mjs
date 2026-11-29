// bench-feed.mjs: how long the engine's own work takes per Paradex book message, measured here
// (Node), because a Cloudflare Worker's clock does not advance during pure computation, so it can't be
// timed in place. Per message: decode the binary frame, apply it to the book, compute the fair price
// (VAMP) and the spreads. Read-only arithmetic. Run: node test/bench-feed.mjs
import { decodeSbe } from '../src/sbe.js';
import { Feed } from '../src/feed.js';

const NULL = -9223372036854775808n;
// One BookEvent frame with 15 levels a side (schema 1, little-endian), as Paradex sends them.
function bookFrame(mid, levels = 15) {
  const parts = [];
  const u8 = (x) => parts.push(Uint8Array.of(x));
  const u16 = (x) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, x, true); parts.push(b); };
  const i64 = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(x), true); parts.push(b); };
  const dec = (x) => i64(BigInt(Math.round(x * 1e8)));
  u16(89); u16(3); u16(1); u16(1);
  i64(BigInt(Date.now()) * 1000n); i64(1); u8(0);
  for (let i = 0; i < 9; i++) i64(NULL);
  u16(16); u16(levels); for (let i = 0; i < levels; i++) { dec(mid - 5 - i * 10); dec(0.1 + i * 0.05); }
  u16(16); u16(levels); for (let i = 0; i < levels; i++) { dec(mid + 5 + i * 10); dec(0.1 + i * 0.05); }
  const m = new TextEncoder().encode('BTC-USD-PERP'); u8(m.length); parts.push(m);
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function bench({ n = 20_000 } = {}) {
  const feed = new Feed({ market: 'BTC-USD-PERP' });
  const frames = Array.from({ length: 64 }, (_, i) => bookFrame(58_000 + i));
  for (let i = 0; i < 2000; i++) feed.onParadex('order_book_retail', decodeSbe(frames[i % 64]).data, i);   // warm up
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < n; i++) {
    const d = decodeSbe(frames[i % 64]);
    feed.onParadex(i % 2 ? 'order_book' : 'order_book_retail', d.data, 10_000 + i);
  }
  const perMsgUs = Number(process.hrtime.bigint() - t0) / 1000 / n;
  return { n, perMsgUs };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = bench();
  console.log(`decode + book + fair price + spreads: ${r.perMsgUs.toFixed(1)} µs per book message (${r.n} messages, 15 levels a side)`);
}
