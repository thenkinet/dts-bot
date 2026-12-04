// cbor.js: the small part of CBOR (RFC 8949) a passkey's registration answer uses (PR #109).
// Unsigned and negative integers, byte strings, text, arrays and maps; nothing else is needed, so anything
// else is refused. decode(bytes) -> { value, end }.

export function decode(bytes, start = 0) {
  let i = start;
  const need = (n) => { if (i + n > bytes.length) throw new Error('cbor: truncated'); };
  const uint = (info) => {
    if (info < 24) return info;
    const n = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (!n) throw new Error('cbor: unsupported length');
    need(n);
    let v = 0;
    for (let k = 0; k < n; k++) v = v * 256 + bytes[i + k];
    i += n;
    if (!Number.isSafeInteger(v)) throw new Error('cbor: integer too large');
    return v;
  };
  const item = (depth) => {
    if (depth > 16) throw new Error('cbor: too deep');
    need(1);
    const b = bytes[i++], major = b >> 5, info = b & 31;
    switch (major) {
      case 0: return uint(info);
      case 1: return -1 - uint(info);
      case 2: { const n = uint(info); need(n); const v = bytes.slice(i, i + n); i += n; return v; }
      case 3: { const n = uint(info); need(n); const v = new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(i, i + n)); i += n; return v; }
      case 4: { const n = uint(info); const a = []; for (let k = 0; k < n; k++) a.push(item(depth + 1)); return a; }
      case 5: { const n = uint(info); const m = new Map(); for (let k = 0; k < n; k++) { const key = item(depth + 1); m.set(key, item(depth + 1)); } return m; }
      default: throw new Error(`cbor: unsupported type ${major}`);
    }
  };
  const value = item(0);
  return { value, end: i };
}
