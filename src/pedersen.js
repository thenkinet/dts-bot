// Fast Pedersen hash for order signing (same result as @scure/starknet's pedersen, about 4x faster).
// The library adds one curve point per bit of each input (about 250 point additions per input).
// Here the multiples of the four fixed Pedersen points are worked out once, 8 bits at a time, so
// each input needs only 32 additions (one per byte). The constants are StarkWare's public Pedersen
// points (https://docs.starkware.co/starkex/pedersen-hash-function.html).
// The tables take about 0.1 s of CPU to build, so they are built only where many orders are signed:
// the engine calls warmPedersen() when it creates its Paradex client. Until then (e.g. a one-off login
// from the Telegram front end) pedersen() simply uses the library's own function, same result.
import { ProjectivePoint, CURVE, pedersen as libPedersen } from '@scure/starknet';

const P = (x, y) => new ProjectivePoint(x, y, 1n);
const SHIFT = P(2089986280348253421170679821480865132823066470938446095505822317253594081284n, 1713931329540660377023406109199410414810705867260802078187082345529207694986n);
const P1 = P(996781205833008774514500082376783249102396023663454813447423147977397232763n, 1668503676786377725805489344771023921079126552019160156920634619255970485781n);
const P2 = P(2251563274489750535117886426533222435294046428347329203627021249169616184184n, 1798716007562728905295480679789526322175868328062420237419143593021674992973n);
const P3 = P(2138414695194151160943305727036575959195309218611738193261179310511854807447n, 113410276730064486255102093846540133784865286929052426931474106396135072156n);
const P4 = P(2379962749567351885752724891227938183011949129833673362440656643086021394946n, 776496453633298175483985398648758586525933812536653089401905292063708816422n);

const W = 8, WIN = 1 << W, MASK = BigInt(WIN - 1), LOW_BITS = 248, LOW_MASK = (1n << 248n) - 1n;

// rows[k][d] = d * 2^(8k) * base, for d = 1..255 (index 0 unused).
function table(base, bits) {
  const rows = [];
  let b = base;
  for (let k = 0; k < Math.ceil(bits / W); k++) {
    const row = [null, b];
    for (let d = 2; d < WIN; d++) row.push(row[d - 1].add(b));
    rows.push(row);
    for (let i = 0; i < W; i++) b = b.double();
  }
  return rows;
}

let T = null;
export function warmPedersen() {
  if (!T) T = { x: [table(P1, LOW_BITS), table(P2, 4)], y: [table(P3, LOW_BITS), table(P4, 4)] };
}

function addValue(point, v, [low, high]) {
  let lo = v & LOW_MASK;
  for (let k = 0; lo; k++, lo >>= 8n) {
    const d = Number(lo & MASK);
    if (d) point = point.add(low[k][d]);
  }
  const hi = Number(v >> 248n);
  if (hi) point = point.add(high[0][hi]);
  return point;
}

const arg = (a) => {
  const v = typeof a === 'bigint' ? a : BigInt(a);
  if (!(v >= 0n && v < CURVE.Fp.ORDER)) throw new Error(`PedersenArg should be 0 <= value < CURVE.P: ${v}`);
  return v;
};

// pedersen(x, y) as a BigInt: x of SHIFT + x_low*P1 + x_high*P2 + y_low*P3 + y_high*P4.
export function pedersen(x, y) {
  if (!T) return BigInt(libPedersen(x, y));
  return addValue(addValue(SHIFT, arg(x), T.x), arg(y), T.y).toAffine().x;
}

// Starknet's hash of a list: chain from 0 over the elements, then the length.
export const hashOnElements = (xs) => [...xs, BigInt(xs.length)].reduce((h, x) => pedersen(h, x), 0n);
