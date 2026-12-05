// live-hub.js (desk): the dashboard's live push, passed on to the pages (PR #128). Read-only.
//
// The engine used to hold one WebSocket per page watching the chart and send each of them 4 frames a second.
// Now it sends each frame once, to this hub (the Recorder class's "live" object, its own thread, next to the
// engine), and the hub sends it to every page. Pages connect here through the bot Worker (/app/ws, after its
// sign-in check); this object has no public address.
//
// If frames stop for STALE_MS while pages watch (the engine restarted after a deploy), the hub closes their sockets:
// the page reconnects within seconds, which asks the engine to start sending again.
//
// PR #130 (cost): the pages' sockets are held by Cloudflare (WebSocket Hibernation), not by this code, and the
// staleness check runs from the object's alarm (check(), every CHECK_MS while pages watch), not from a timer. So
// between two frames the object sleeps and Cloudflare bills no running time; before, a dashboard left open kept it
// awake (and billed) around the clock. The pages see exactly the same frames.
export const MAX_PER_BOOK = 4;      // as the engine (live-push.js PUSH_MAX_CLIENTS)
export const STALE_MS = 6000;
export const CHECK_MS = 5000;       // the alarm's check while pages watch (a quiet engine is noticed within ~11 s)

// Where the pages' sockets live. sockets.accept(ws, book, at) takes one in; list(book) gives the open ones (all
// books when book is left out); info(ws) gives { book, at } (at = when it connected); forget(ws) lets one go.
// memorySockets(): in this object's memory (tests). The Recorder passes Cloudflare's own (hibernationSockets).
export function memorySockets() {
  const info = new Map();
  return {
    accept(ws, book, at) { info.set(ws, { book, at }); },
    list(book) { return [...info.keys()].filter((ws) => book == null || info.get(ws).book === book); },
    info(ws) { return info.get(ws) || {}; },
    forget(ws) { info.delete(ws); },
  };
}

// Cloudflare's WebSocket Hibernation: the runtime keeps the sockets (tag = book) while the object sleeps.
export function hibernationSockets(ctx) {
  return {
    accept(ws, book, at) { ctx.acceptWebSocket(ws, [book]); ws.serializeAttachment({ book, at }); },
    list(book) { return book == null ? ctx.getWebSockets() : ctx.getWebSockets(book); },
    info(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } },
    forget() { /* a closed socket leaves getWebSockets() by itself */ },
  };
}

export class LiveHub {
  constructor({ now = () => Date.now(), sockets = memorySockets() } = {}) {
    Object.assign(this, { now, sockets });
    this.lastFrameAt = new Map();   // book -> last frame (in memory: after a sleep, the sockets' connect time counts)
  }

  count(book) { return this.sockets.list(book).length; }
  total() { return this.sockets.list().length; }

  add(book, ws) {
    const open = this.sockets.list(book);
    if (open.length >= MAX_PER_BOOK) {
      const old = open.reduce((a, b) => ((this.sockets.info(b).at ?? 0) < (this.sockets.info(a).at ?? 0) ? b : a));
      this.drop(book, old);
      try { old.close(1013, 'too many viewers'); } catch { /* already closed */ }
    }
    this.sockets.accept(ws, book, this.now());
    if (!ws.serializeAttachment) {   // a socket kept in memory: drop it when it goes (Cloudflare does it for its own)
      const bye = () => this.drop(book, ws);
      ws.addEventListener?.('close', bye);
      ws.addEventListener?.('error', bye);
    }
    this.lastFrameAt.set(book, this.now());   // the engine gets a few seconds to start
  }

  drop(book, ws) { this.sockets.forget(ws); }

  // One frame from the engine (a JSON text). Returns how many pages got it: 0 tells the engine to stop.
  frame(book, msg) {
    this.lastFrameAt.set(book, this.now());
    let n = 0;
    for (const ws of this.sockets.list(book)) {
      try { ws.send(msg); n++; } catch { this.drop(book, ws); }
    }
    return n;
  }

  // Close the pages of a book that got no frame for STALE_MS. Returns how many pages still watch.
  check() {
    const t = this.now();
    for (const ws of this.sockets.list()) {
      const { book, at = 0 } = this.sockets.info(ws);
      if (t - Math.max(this.lastFrameAt.get(book) || 0, at) > STALE_MS) {
        this.drop(book, ws);
        try { ws.close(1012, 'no live data: reconnect'); } catch { /* already closed */ }
      }
    }
    return this.total();
  }
}
