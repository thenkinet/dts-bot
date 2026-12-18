// parity.test.mjs: the Rust engine and the JavaScript engine must agree on the book and the fair price.
// Builds a made-up recording (2,000 random book snapshots and changes, plus BBO and trade frames), replays it
// through both engines and compares every book message. The live version of this check (real Paradex frames)
// runs on GitHub's servers in .github/workflows/engine-rs.yml.
//   node engine-rs/parity.test.mjs <path to dts-engine binary>
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { jsReplay, compare } from './parity.mjs';

const bin = process.argv[2] || new URL('./target/release/dts-engine', import.meta.url).pathname;
const NULL = -9223372036854775808n;
const parts = [];
const u8 = (x) => parts.push(Uint8Array.of(x));
const u16 = (x) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, x, true); parts.push(b); };
const i64 = (x) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(x), true); parts.push(b); };
const dec = (x) => i64(x == null ? NULL : BigInt(Math.round(x * 1e8)));
const str = (s) => { const b = new TextEncoder().encode(s); u8(b.length); parts.push(b); };
const take = () => { const n = parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } parts.length = 0; return out; };

function book(seq, snapshot, bids, asks) {
  u16(89); u16(3); u16(1); u16(1);
  i64(BigInt(1_795_000_000_000 + seq) * 1000n); i64(seq); u8(snapshot ? 0 : 1);
  for (let i = 0; i < 4; i++) dec(null);
  i64(NULL);
  for (let i = 0; i < 4; i++) dec(null);
  u16(16); u16(bids.length); for (const [p, s] of bids) { dec(p); dec(s); }
  u16(16); u16(asks.length); for (const [p, s] of asks) { dec(p); dec(s); }
  str('BTC-USD-PERP');
  return take();
}
function bbo(seq) {
  u16(48); u16(2); u16(1); u16(1); i64(1_795_000_000_000_000n); i64(seq); dec(97000); dec(0.1); dec(97000.1); dec(0.2); str('BTC-USD-PERP');
  return take();
}

// A seeded random walk, so every run builds the same recording.
let seed = 42;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
const tick = 0.1;
const frames = [];
let mid = 97_000;
for (let seq = 1; seq <= 2000; seq++) {
  mid += (rnd() - 0.5) * 2;
  const lvl = (k, side) => [Math.round((mid + side * (0.05 + k * tick * (1 + Math.floor(rnd() * 3)))) / tick) * tick, Math.round(rnd() * 2e6) / 1e6 + (k === 10 ? 5 : 0)];
  if (seq % 50 === 1) frames.push(book(seq, true, [...Array(15).keys()].map((k) => lvl(k, -1)), [...Array(15).keys()].map((k) => lvl(k, 1))));
  else frames.push(book(seq, false, [lvl(Math.floor(rnd() * 15), -1), [Math.round((mid - 3) / tick) * tick, rnd() < 0.5 ? 0 : 0.3]], [lvl(Math.floor(rnd() * 15), 1)]));
  if (seq % 7 === 0) frames.push(bbo(seq));
}
const rec = [];
let at = 1_795_000_000_000.5;
for (const f of frames) {
  const h = new Uint8Array(12); const v = new DataView(h.buffer);
  v.setFloat64(0, (at += 3.25), true); v.setUint32(8, f.length, true);
  rec.push(h, f);
}
const file = join(mkdtempSync(join(tmpdir(), 'parity-')), 'rec.bin');
writeFileSync(file, Buffer.concat(rec));

const js = jsReplay(new Uint8Array(readFileSync(file)));
const rs = execFileSync(bin, ['replay', file], { encoding: 'utf8' }).trim().split('\n').map((l) => JSON.parse(l));
const diffs = compare(js, rs);
const filled = js.filter((x) => x.filled).length;
if (js.length !== 2000 || diffs.length || filled < 100) {
  console.log(`FAIL  parity: ${js.length} book messages, ${filled} with full depth, ${diffs.length} differences\n  ${diffs.slice(0, 10).join('\n  ')}`);
  process.exit(1);
}
console.log(`PASS  parity: Rust = JavaScript on ${js.length} book messages (${filled} with full 25k depth), last fair ${js.at(-1).fair.toFixed(4)}`);
