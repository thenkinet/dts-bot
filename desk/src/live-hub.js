// live-hub.js (desk): the dashboard's live push, passed on to the pages (PR #128). Read-only.
//
// The engine used to hold one WebSocket per page watching the chart and send each of them 4 frames a second.
// Now it sends each frame once, to this hub (the Recorder class's "live" object, its own thread, next to the
// engine), and the hub sends it to every page. Pages connect here through the bot Worker (/app/ws, after its
// sign-in check); this object has no public address.
//
// If frames stop for STALE_MS while pages watch (the engine restarted after a deploy), the hub closes their sockets:
// the page reconnects within seconds, which asks the engine to start sending again.
export const MAX_PER_BOOK = 4;      // as the engine (live-push.js PUSH_MAX_CLIENTS)
export const STALE_MS = 6000;
export const CHECK_MS = 2000;

export class LiveHub {
  constructor({ now = () => Date.now(), every = (f, ms) => setInterval(f, ms), stopEvery = (id) => clearInterval(id) } = {}) {
    Object.assign(this, { now, every, stopEvery });
    this.books = new Map();   // book -> Set of sockets
    this.lastFrameAt = new Map();
    this.timer = null;
  }

  count(book) { return this.books.get(book)?.size || 0; }
  total() { let n = 0; for (const s of this.books.values()) n += s.size; return n; }

  add(book, ws) {
    let set = this.books.get(book);
    if (!set) this.books.set(book, (set = new Set()));
    if (set.size >= MAX_PER_BOOK) { const old = set.values().next().value; this.drop(book, old); try { old.close(1013, 'too many viewers'); } catch { /* already closed */ } }
    set.add(ws);
    const bye = () => this.drop(book, ws);
    ws.addEventListener?.('close', bye);
    ws.addEventListener?.('error', bye);
    this.lastFrameAt.set(book, this.now());   // the engine gets a few seconds to start
    if (!this.timer) this.timer = this.every(() => this.check(), CHECK_MS);
  }

  drop(book, ws) {
    this.books.get(book)?.delete(ws);
    if (!this.total() && this.timer != null) { this.stopEvery(this.timer); this.timer = null; }
  }

  // One frame from the engine (a JSON text). Returns how many pages got it: 0 tells the engine to stop.
  frame(book, msg) {
    const set = this.books.get(book);
    this.lastFrameAt.set(book, this.now());
    if (!set || !set.size) return 0;
    for (const ws of [...set]) { try { ws.send(msg); } catch { this.drop(book, ws); } }
    return set.size;
  }

  check() {
    const t = this.now();
    for (const [book, set] of this.books) {
      if (set.size && t - (this.lastFrameAt.get(book) || 0) > STALE_MS) {
        for (const ws of [...set]) { this.drop(book, ws); try { ws.close(1012, 'no live data: reconnect'); } catch { /* already closed */ } }
      }
    }
  }
}
