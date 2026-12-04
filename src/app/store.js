// store.js: the key/value rules AppDesk follows (PR #109), on any storage with get/put/delete/list
// (a Durable Object's storage, or a Map-backed fake in tests).
export function memoryStore(storage, now = () => Date.now()) {
  const live = (rec) => (rec && (rec.exp == null || rec.exp > now()) ? rec.v : undefined);
  return {
    async get(key) {
      const rec = await storage.get(key);
      const v = live(rec);
      if (rec && v === undefined) await storage.delete(key);
      return v ?? null;
    },
    async put(key, v, ttlMs) { await storage.put(key, { v, exp: ttlMs ? now() + ttlMs : null }); return true; },
    async take(key) {
      const rec = await storage.get(key);
      if (rec) await storage.delete(key);
      return live(rec) ?? null;
    },
    async del(key) { await storage.delete(key); return true; },
    async list(prefix) {
      const out = [];
      for (const [k, rec] of await storage.list({ prefix })) { const v = live(rec); if (v !== undefined) out.push([k, v]); }
      return out;
    },
  };
}
