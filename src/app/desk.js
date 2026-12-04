// desk.js: AppDesk, the DTS app's own small store (PR #109). A Durable Object with no timer and no feed:
// it holds the passkeys' PUBLIC keys, one-time setup links and sign-in challenges. Later (Web Push, the
// alert inbox) it grows here. It is kept apart from Control (read before every order) and from the Engine
// (the trading thread), so the app can never slow trading down; with the planned desk Worker it moves there.
//
// Called by the Worker over Durable Object RPC. Every value may carry an expiry; expired values read as absent.
import { DurableObject } from 'cloudflare:workers';
import { memoryStore } from './store.js';

export class AppDesk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.s = memoryStore(ctx.storage);
  }
  get(key) { return this.s.get(key); }
  put(key, value, ttlMs) { return this.s.put(key, value, ttlMs); }
  take(key) { return this.s.take(key); }          // read and delete in one step: a one-time value can be used once
  del(key) { return this.s.del(key); }
  list(prefix) { return this.s.list(prefix); }
}
