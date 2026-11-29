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
const USER_AGENT = 'dts-bot (Cloudflare Workers)';

export class Socket {
  constructor({ name, url, headers = {}, onOpen, onText, onBinary, fetchFn = (u, i) => fetch(u, i), now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), maxBackoffMs = 30_000 }) {
    Object.assign(this, { name, urls: [].concat(url), headers, onOpen, onText, onBinary, fetchFn, now, setTimer, maxBackoffMs });
    this.urlIdx = 0;
    this.ws = null; this.state = 'idle'; this.stopped = false;
    this.stats = { connects: 0, messages: 0, binary: 0, lastAt: null, lastError: null, connectedAt: null, connectMs: null, url: this.urls[0], tried: {} };
    this.backoff = 1000;
  }

  get url() { return this.urls[this.urlIdx]; }

  async start() {
    if (this.stopped || this.state === 'connecting' || this.state === 'open') return;
    this.state = 'connecting';
    const t0 = this.now(), url = this.url;
    this.stats.url = url;
    let resp;
    try { resp = await this.fetchFn(url, { headers: { 'User-Agent': USER_AGENT, ...this.headers, Upgrade: 'websocket' } }); }
    catch (e) { return this.fail(String(e.message || e).slice(0, 120)); }
    const ws = resp.webSocket;
    if (!ws) {
      let body = '';
      try { body = (await resp.text()).replace(/\s+/g, ' ').trim().slice(0, 100); } catch { /* the status is enough */ }
      const why = `HTTP ${resp.status}${body ? `: ${body}` : ''}`;
      this.stats.tried[url] = why;
      // A refusal of this address (4xx): next time, try the next one in the list, if there is one.
      if (resp.status >= 400 && resp.status < 500 && this.urls.length > 1) this.urlIdx = (this.urlIdx + 1) % this.urls.length;
      return this.fail(why);
    }
    ws.accept();
    this.stats.tried[url] = 'connected';
    this.ws = ws; this.state = 'open'; this.backoff = 1000;
    Object.assign(this.stats, { connects: this.stats.connects + 1, connectedAt: this.now(), connectMs: this.now() - t0, lastError: null });
    ws.addEventListener('message', (ev) => {
      const at = this.now();
      this.stats.messages++; this.stats.lastAt = at;
      if (typeof ev.data === 'string') this.onText?.(ev.data, at);
      else { this.stats.binary++; this.onBinary?.(ev.data, at); }
    });
    ws.addEventListener('close', (ev) => this.fail(`closed ${ev.code || ''}`.trim()));
    ws.addEventListener('error', () => this.fail('error'));
    try { await this.onOpen?.(this); } catch (e) { this.fail(`on open: ${String(e.message || e).slice(0, 100)}`); }
  }

  send(obj) { if (this.state === 'open') this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }

  // Any failure: note it, drop the socket, try again after a growing pause (1 s, 2 s, 4 s ... 30 s).
  fail(why) {
    if (this.state === 'retrying' || this.state === 'stopped') return;
    this.stats.lastError = why;
    try { this.ws?.close(1000, 'reconnect'); } catch { /* already closed */ }
    this.ws = null;
    if (this.stopped) { this.state = 'stopped'; return; }
    this.state = 'retrying';
    const wait = this.backoff;
    this.backoff = Math.min(this.maxBackoffMs, this.backoff * 2);
    this.setTimer(() => { this.state = 'idle'; this.start(); }, wait);
  }

  stop() {
    this.stopped = true; this.state = 'stopped';
    try { this.ws?.close(1000, 'stop'); } catch { /* already closed */ }
    this.ws = null;
  }
}
