// Paradex request/order signing for Cloudflare Workers.
// Implements StarkNet typed-data hashing (legacy "StarkNetDomain" revision)
// on top of @scure/starknet only, so the Worker bundle stays small.
// Message layouts follow Paradex's public API documentation.
// Speed (PR #56): Pedersen hashing uses the table-based pedersen.js, and the parts of each message that
// never change (type names, the Paradex domain, our account) are hashed once and reused. An order
// signature went from about 27 ms to about 4 ms (node test/bench-sign.mjs). Same bytes signed:
// test/test.mjs checks every hash against the Python oracle and Paradex's official SDK.
import { pedersen } from './pedersen.js';
export { warmPedersen } from './pedersen.js';
import { keccak, sign, verify, getStarkKey, getPublicKey, Signature } from '@scure/starknet';

const enc = new TextEncoder();

// Felt encoding: decimal or 0x-hex strings become numbers, other text is a
// Cairo short string (ASCII bytes, max 31 chars), empty string is 0.
export function toFelt(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  if (v === '') return 0n;
  if (/^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v);
  if (/^[0-9]+$/.test(v)) return BigInt(v);
  if (v.length > 31) throw new Error(`short string too long: ${v}`);
  let n = 0n;
  for (const b of enc.encode(v)) n = (n << 8n) | BigInt(b);
  return n;
}

// Small cache for values that depend only on constants (type strings, chain id, account).
const memo = new Map();
const cached = (key, f) => { let v = memo.get(key); if (v === undefined) { v = f(); memo.set(key, v); } return v; };

const typeHash = (name, fields) => cached(`type:${name}`, () =>
  keccak(enc.encode(`${name}(${fields.map((f) => `${f}:felt`).join(',')})`)));

// hashOnElements([typeHash, ...values]), with the first step pedersen(0, typeHash) done once per type.
const structHash = (name, fields, values) => {
  let h = cached(`type0:${name}`, () => pedersen(0n, typeHash(name, fields)));
  for (const f of fields) h = pedersen(h, toFelt(values[f]));
  return pedersen(h, BigInt(fields.length + 1));
};

const DOMAIN_FIELDS = ['name', 'chainId', 'version'];
const REQUEST_FIELDS = ['method', 'path', 'body', 'timestamp', 'expiration'];
const ORDER_FIELDS = ['timestamp', 'market', 'side', 'orderType', 'size', 'price'];
const MODIFY_FIELDS = [...ORDER_FIELDS, 'id'];   // PR #196: a modify signs "ModifyOrder", the order fields + the order id

// chainIdStr is the StarkNet chain id string from Paradex's /system/config.
// = hashOnElements(['StarkNet Message', domain hash, account, struct hash]); the first three steps
// depend only on the chain id and the account, so they are computed once and reused.
export function messageHash(chainIdStr, account, primaryType, fields, message) {
  const prefix = cached(`msg:${chainIdStr}:${account}`, () => {
    const domain = { name: 'Paradex', chainId: toFelt(chainIdStr), version: '1' };
    let h = pedersen(0n, toFelt('StarkNet Message'));
    h = pedersen(h, structHash('StarkNetDomain', DOMAIN_FIELDS, domain));
    return pedersen(h, toFelt(account));
  });
  return pedersen(pedersen(prefix, structHash(primaryType, fields, message)), 4n);
}

// Exact decimal -> integer scaled by 1e8 (Paradex quantum), no floating point.
export function quantize8(dec) {
  const s = String(dec);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`bad decimal: ${s}`);
  const [i, f = ''] = s.split('.');
  if (f.length > 8) throw new Error(`more than 8 decimals: ${s}`);
  return (BigInt(i + f.padEnd(8, '0'))).toString();
}

export function authHash(chainIdStr, account, timestamp, expiration) {
  return messageHash(chainIdStr, account, 'Request', REQUEST_FIELDS, {
    method: 'POST', path: '/v1/auth', body: '', timestamp, expiration,
  });
}

// Order types that carry a limit price; every other type (MARKET, STOP_MARKET, ...) signs a price of 0,
// as the official SDK does (paradex_py.common.order.Order.is_limit_type).
export const LIMIT_TYPES = ['LIMIT', 'STOP_LIMIT', 'TAKE_PROFIT_LIMIT', 'STOP_LOSS_LIMIT'];

// order: { timestamp(ms), market, side: 'BUY'|'SELL', orderType: 'LIMIT'|'MARKET'|'STOP_MARKET'|..., size, price }
export function orderHash(chainIdStr, account, o) {
  return messageHash(chainIdStr, account, 'Order', ORDER_FIELDS, {
    timestamp: String(o.timestamp),
    market: o.market,
    side: o.side === 'BUY' ? '1' : '2',
    orderType: o.orderType,
    size: quantize8(o.size),
    price: LIMIT_TYPES.includes(o.orderType) ? quantize8(o.price) : '0',
  });
}

// PR #196: PUT /orders/{id} is signed as "ModifyOrder" (official SDK: build_modify_order_message), not "Order":
// the same fields plus the order's id. Signing it as a new order is refused ("verification failed on Curve", 9 Dec).
export function modifyOrderHash(chainIdStr, account, o) {
  return messageHash(chainIdStr, account, 'ModifyOrder', MODIFY_FIELDS, {
    timestamp: String(o.timestamp),
    market: o.market,
    side: o.side === 'BUY' ? '1' : '2',
    orderType: o.orderType,
    size: quantize8(o.size),
    price: LIMIT_TYPES.includes(o.orderType) ? quantize8(o.price) : '0',
    id: String(o.id),
  });
}

const hex = (n) => '0x' + n.toString(16);

// Returns the signature in Paradex's header/body format: '["0x<r>","0x<s>"]'.
export function signHash(hash, privateKeyHex) {
  const sig = sign(hex(hash), privateKeyHex);
  return { r: sig.r, s: sig.s, wire: JSON.stringify([hex(sig.r), hex(sig.s)]) };
}

// fullPublicKey: uncompressed key bytes/hex, e.g. from fullPublicKeyOf(privateKey).
export function verifyHash(hash, r, s, fullPublicKey) {
  return verify(new Signature(BigInt(r), BigInt(s)), hex(hash), fullPublicKey);
}

export const fullPublicKeyOf = (privateKeyHex) => getPublicKey(privateKeyHex, false);

export const publicKeyOf = (privateKeyHex) => getStarkKey(privateKeyHex);
