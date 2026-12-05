// socket.js: one outbound WebSocket that keeps itself connected (Cloudflare Workers style: a
// WebSocket upgrade through fetch, so a refusal shows its HTTP status). Every message is stamped
// with our clock, in ms, the moment it arrives. Read-only plumbing: it sends only what it is given
// (subscriptions), never an order.
//
// Cloudflare refuses fetch and setTimeout called as a method of another object ("Illegal
// invocation"), so the defaults are small wrappers, never the bare functions stored on `this`.

// url can be a list: when the server refuses the handshake (HTTP 4xx), the next address is tried.
// What each address answered (status and the first words of its reply) is kept in stats.tried,
// so /feed can show why a connection is refused.
//
// PR #59 (robustness): watch(now), called often (every 100 ms by recorder.js), drops a connection
// that has gone silent for silentMs (open, but no message: a half-dead link the server never closes),
// and gives up on a handshake still unanswered after connectTimeoutMs. Both then reconnect as after
// any drop. Events from an old connection are ignored once it has been replaced.
const USER_AGENT = 'dts-bot (Cloudflare Workers)';
export const QUIET_MS = 5_000;   // PR #153: an open connection silent this long is one black-box line (blackbox.js)

export class Socket {
  constructor({ name, url, headers = {}, onOpen, onText, onBinary, fetchFn = (u, i) => fetch(u, i), now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), maxBackoffMs = 30_000, silentMs = null, connectTimeoutMs = 15_000 }) {
    Object.assign(this, { name, urls: [].concat(url), headers, onOpen, onText, onBinary, fetchFn, now, setTimer, maxBackoffMs, silentMs, connectTimeoutMs });
    this.urlIdx = 0;
    this.ws = null; this.state = 'idle'; this.stopped = false;
    this.attempt = 0; this.startedAt = null;   // which connection attempt is current, and when it began
    this.stats = { connects: 0, drops: 0, messages: 0, binary: 0, lastAt: null, lastError: null, connectedAt: null, connectMs: null, url: this.urls[0], tried: {} };
    this.backoff = 1000;
    // PR #153 (black box): report(kind, detail), set by the owner, hears drops, failed connects, reconnects and long
    // quiet spells (blackbox.js). Called after the message is handled, so it never delays one. Null = nothing.
    this.report = null;
    this.downAt = null; this.tries = 0;
  }

  get url() { return this.urls[this.urlIdx]; }

  async start() {
    if (this.stopped || this.state === 'connecting' || this.state === 'open') return;
    this.state = 'connecting';
    const t0 = this.now(), url = this.url, attempt = ++this.attempt;
    if (this.downAt != null) this.tries++;   // PR #153: connect attempts since the drop
    this.startedAt = t0;
    this.stats.url = url;
    let resp;
    try { resp = await this.fetchFn(url, { headers: { 'User-Agent': USER_AGENT, ...this.headers, Upgrade: 'websocket' } }); }
    catch (e) { return attempt === this.attempt ? this.fail(String(e.message || e).slice(0, 120)) : undefined; }
    const ws = resp.webSocket;
    // This attempt was given up (connect timeout) or the socket stopped while waiting: drop the late answer.
    if (attempt !== this.attempt || this.state !== 'connecting') {
      if (ws) { try { ws.accept(); ws.close(1000, 'late'); } catch { /* already closed */ } }
      return;
    }
    if (!ws) {
      let body = '';
      try { body = (await resp.text()).replace(/\s+/g, ' ').trim().slice(0, 100); } catch { /* the status is enough */ }
      if (attempt !== this.attempt) return;   // given up while reading the refusal
      const why = `HTTP ${resp.status}${body ? `: ${body}` : ''}`;
      this.stats.tried[url] = why;
      // A refusal of this address (4xx): next time, try the next one in the list, if there is one.
      if (resp.status >= 400 && resp.status < 500 && this.urls.length > 1) this.urlIdx = (this.urlIdx + 1) % this.urls.length;
      return this.fail(why);
    }
    ws.accept();
    this.stats.tried[url] = 'connected';
    this.ws = ws; this.state = 'open'; this.heard = false;
    Object.assign(this.stats, { connects: this.stats.connects + 1, connectedAt: this.now(), connectMs: this.now() - t0, lastError: null });
    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;   // an old connection, already replaced
      const at = this.now();
      // The pause between retries goes back to 1 s only once data flows, so a server that accepts and
      // then closes at once is not hammered every second.
      if (!this.heard) { this.heard = true; this.backoff = 1000; }
      // PR #61: the longest quiet gap between two messages on one connection, and how many passed 1/3/15 s,
      // so /feed shows whether a feed is just quiet or really drops out.
      const prev = this.stats.lastAt;
      let quietMs = 0;
      if (prev != null && prev >= this.stats.connectedAt) {
        const gap = at - prev, g = (this.stats.gaps ||= { over1s: 0, over3s: 0, over15s: 0, maxMs: 0 });
        if (gap > g.maxMs) g.maxMs = gap;
        if (gap > 1000) g.over1s++;
        if (gap > 3000) g.over3s++;
        if (gap > 15000) g.over15s++;
        if (gap >= QUIET_MS) quietMs = gap;
      }
      const first = this.stats.messages === 0 || (prev ?? 0) < this.stats.connectedAt;
      this.stats.messages++; this.stats.lastAt = at;
      if (typeof ev.data === 'string') this.onText?.(ev.data, at);
      else { this.stats.binary++; this.onBinary?.(ev.data, at); }
      // PR #153: after the message is handled (black box). The first message after a drop = back; a long silence = quiet.
      if (this.report && (quietMs || (first && this.downAt != null))) {
        try {
          if (first && this.downAt != null) { this.report('reconnect', { downMs: at - this.downAt, tries: this.tries }); this.downAt = null; this.tries = 0; }
          else if (quietMs) this.report('quiet', { gapMs: quietMs });
        } catch { /* the black box never breaks the feed */ }
      }
    });
    ws.addEventListener('close', (ev) => { if (this.ws === ws) { this.closeInfo = { code: ev.code || null, reason: String(ev.reason || '').slice(0, 80) }; this.fail(`closed ${ev.code || ''}`.trim()); } });
    ws.addEventListener('error', () => { if (this.ws === ws) this.fail('error'); });
    try { await this.onOpen?.(this); } catch (e) { this.fail(`on open: ${String(e.message || e).slice(0, 100)}`); }
  }

  send(obj) { if (this.state === 'open') this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }

  // Called often: drops a silent connection, or a handshake that never answers, so it reconnects.
  // Returns the reason when it acted, else null.
  watch(now = this.now()) {
    if (this.state === 'open' && this.silentMs) {
      const last = Math.max(this.stats.lastAt ?? 0, this.stats.connectedAt ?? 0);
      if (now - last > this.silentMs) { const why = `silent ${Math.round((now - last) / 1000)} s`; this.fail(why); return why; }
    }
    if (this.state === 'connecting' && this.connectTimeoutMs && this.startedAt != null && now - this.startedAt > this.connectTimeoutMs) {
      this.attempt++;   // the late answer, if any, is closed when it comes
      const why = `no handshake answer in ${Math.round(this.connectTimeoutMs / 1000)} s`;
      this.fail(why); return why;
    }
    return null;
  }

  // Any failure: note it, drop the socket, try again after a growing pause (1 s, 2 s, 4 s ... 30 s).
  fail(why) {
    if (this.state === 'retrying' || this.state === 'stopped') return;
    const wasOpen = this.state === 'open', at = this.now();
    if (wasOpen) { this.stats.drops++; this.stats.lastDrop = why; }
    this.stats.lastError = why;
    const close = this.closeInfo; this.closeInfo = null;
    try { this.ws?.close(1000, 'reconnect'); } catch { /* already closed */ }
    this.ws = null;
    if (this.stopped) { this.state = 'stopped'; return; }
    this.state = 'retrying';
    const wait = this.backoff;
    this.backoff = Math.min(this.maxBackoffMs, this.backoff * 2);
    // PR #153 (black box): a drop of an open connection, or a connect that failed.
    if (this.report) {
      try {
        if (wasOpen) {
          if (this.downAt == null) { this.downAt = at; this.tries = 0; }
          this.report('drop', { why, code: close?.code ?? null, reason: close?.reason || null, upMs: this.stats.connectedAt != null ? at - this.stats.connectedAt : null,
            lastMsgAgoMs: this.stats.lastAt != null ? at - this.stats.lastAt : null });
        } else {
          if (this.downAt == null) { this.downAt = at; this.tries = 0; }
          this.report('retry', { why, waitMs: wait });
        }
      } catch { /* the black box never breaks the feed */ }
    }
    this.setTimer(() => { this.state = 'idle'; this.start(); }, wait);
  }

  stop() {
    this.stopped = true; this.state = 'stopped';
    try { this.ws?.close(1000, 'stop'); } catch { /* already closed */ }
    this.ws = null;
  }
}
