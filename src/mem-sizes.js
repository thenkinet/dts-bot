// mem-sizes.js (PR #217): which of the engine's in-memory stores are big, by count of items. Read-only.
//
// Why: the engine is reset by Cloudflare every 2-4 h, most likely at the 128 MB memory limit (15-16 Dec: ~1 min
// of very slow answers, then the whole isolate wiped, no error). Workers give no memory figure, so every
// STORE_EVERY_MS the engine counts the items of its biggest arrays, maps and sets (and the bytes of its big binary
// buffers) and writes the top ones to the black box. The store that keeps growing until a restart is the cause.
// A budget of visited objects keeps one count to a few milliseconds; it never runs on a market message.

export const STORE_EVERY_MS = 10 * 60_000;
export const MIN_ITEMS = 1000;       // smaller stores are not listed
export const TOP = 12;               // how many are kept in the black-box row
export const BUDGET = 20_000;        // objects visited at most per count
export const MAX_DEPTH = 8;
export const MAX_MS = 5;           // Gemini review: a count stops after 5 ms whatever it has seen
export const SMALL = 32;           // Gemini review: collections this small are looked at whole (the paper books, sockets)

// root: the engine. Returns { top: [[path, items, kind]], bufMB, visited, ms, cut }: top = the biggest lists, maps, sets,
// objects used as dictionaries (keys) and long texts (characters); bufMB = all big binary buffers together (fixed size, so kept apart); cut = the
// budget or the time limit ran out first.
export function storeSizes(root, { budget = BUDGET, maxDepth = MAX_DEPTH, minItems = MIN_ITEMS, top = TOP, maxMs = MAX_MS, small = SMALL, now = () => Date.now() } = {}) {
  const t0 = now(), seen = new WeakSet(), found = [];
  let visited = 0, cut = false, buf = 0;
  // Big collections: a few items only (the first, a middle one and the last: stores hold items of one shape).
  const sample = (n) => (n <= small ? Array.from({ length: n }, (_, i) => i) : [...new Set([0, n >> 1, n - 1])]);
  const over = () => { if (cut) return true; if (visited >= budget || (visited % 64 === 0 && now() - t0 >= maxMs)) cut = true; return cut; };
  const visit = (o, path, d) => {
    if (typeof o === 'string') { if (o.length >= minItems * 100) found.push([path, o.length, 'text']); return; }
    if (!o || typeof o !== 'object' || d > maxDepth || seen.has(o) || over()) return;
    seen.add(o); visited++;
    if (ArrayBuffer.isView(o) || o instanceof ArrayBuffer) { if (o.byteLength >= minItems * 64) buf += o.byteLength; return; }
    if (Array.isArray(o)) {
      if (o.length >= minItems) found.push([path, o.length, 'list']);
      for (const i of sample(o.length)) { if (cut) return; visit(o[i], `${path}[]`, d + 1); }
      return;
    }
    if (o instanceof Map || o instanceof Set) {
      if (o.size >= minItems) found.push([path, o.size, o instanceof Map ? 'map' : 'set']);
      let i = 0; const n = o.size <= small ? o.size : 3;
      for (const v of o.values()) { if (cut || i++ >= n) break; visit(v, `${path}{}`, d + 1); }
      return;
    }
    try { if (typeof o.then === 'function' || (typeof WebSocket !== 'undefined' && o instanceof WebSocket) || o instanceof Response || o instanceof Request) return; } catch { return; }
    let keys; try { keys = Object.keys(o); } catch { return; }
    if (keys.length >= minItems) found.push([path, keys.length, 'keys']);   // an object used as a dictionary
    const pick = keys.length <= 200 ? keys : sample(keys.length).map((i) => keys[i]);
    for (const k of pick) {
      if (cut) return;
      if (k === 'env' || k === 'ctx') continue;
      let v; try { v = o[k]; } catch { continue; }
      visit(v, path ? `${path}.${k}` : k, d + 1);
    }
  };
  visit(root, '', 0);
  found.sort((a, b) => b[1] - a[1]);
  return { top: found.slice(0, top), bufMB: Math.round(buf / 104857.6) / 10, visited, ms: now() - t0, cut };
}
