// parity.mjs: does the Rust engine see the same book and fair price as the JavaScript engine?
// Reads a recording made by the Rust engine (RECORD_FILE: every Paradex frame as it arrived), replays it
// through the JavaScript engine's own decoder and book (src/sbe.js, src/lob.js), and compares, message by
// message, with `dts-engine replay <file>`. Read-only: files in, a verdict out.
//
//   node engine-rs/parity.mjs <recording> <path to dts-engine binary>
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { decodeSbe } from '../src/sbe.js';
import { Lob } from '../src/lob.js';

export function jsReplay(bytes, { market = 'BTC-USD-PERP', depthUsd = 25_000 } = {}) {
  const lob = new Lob(market);
  const out = [];
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 12 <= bytes.length;) {
    const at = v.getFloat64(i, true), n = v.getUint32(i + 8, true);
    if (i + 12 + n > bytes.length) break;
    const frame = bytes.subarray(i + 12, i + 12 + n);
    i += 12 + n;
    let d = null;
    try { d = decodeSbe(frame); } catch { continue; }
    if (!d || d.family !== 'order_book' || d.data.market !== market) continue;
    lob.apply(d.data, at);
    const b = lob.best(), f = lob.vamp({ depthUsd });
    out.push({ seq: lob.seq, bid: b.bid, ask: b.ask, fair: f?.fair ?? null, bidVwap: f?.bidVwap ?? null, askVwap: f?.askVwap ?? null, filled: f?.filled ?? null });
  }
  return out;
}

// Compares the two lists. Prices must agree to 1e-6 USD (they are the same numbers computed the same way).
export function compare(js, rs) {
  const diffs = [];
  if (js.length !== rs.length) diffs.push(`message count: JavaScript ${js.length}, Rust ${rs.length}`);
  for (let i = 0; i < Math.min(js.length, rs.length); i++) {
    for (const k of ['seq', 'bid', 'ask', 'fair', 'bidVwap', 'askVwap', 'filled']) {
      const a = js[i][k], b = rs[i][k];
      const same = (a == null && b == null) || (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-6 : a === b);
      if (!same) diffs.push(`message ${i} ${k}: JavaScript ${a}, Rust ${b}`);
    }
    if (diffs.length > 20) break;
  }
  return diffs;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, bin] = process.argv.slice(2);
  const js = jsReplay(new Uint8Array(readFileSync(file)));
  const rs = execFileSync(bin, ['replay', file], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const diffs = compare(js, rs);
  const last = js.at(-1);
  console.log(`book messages: ${js.length}; last fair price JavaScript ${last?.fair?.toFixed(2)}, Rust ${rs.at(-1)?.fair?.toFixed(2)}`);
  if (!js.length) { console.log('FAIL  no book message in the recording'); process.exit(1); }
  if (diffs.length) { console.log(`FAIL  ${diffs.length} differences:\n  ${diffs.join('\n  ')}`); process.exit(1); }
  console.log('PASS  Rust and JavaScript agree on every book message (best bid/ask, VAMP fair price, both side averages)');
}
