// A stand-in for Cloudflare's outbound WebSocket (fetch with Upgrade: websocket -> resp.webSocket).
export class FakeWs {
  constructor(url) { this.url = url; this.sent = []; this.handlers = {}; this.accepted = false; this.closed = null; }
  accept() { this.accepted = true; }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  send(x) { this.sent.push(JSON.parse(x)); }
  close(code) { this.closed = code; }
  emit(data) { for (const fn of this.handlers.message || []) fn({ data: typeof data === 'string' || data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
  drop(code = 1006) { for (const fn of this.handlers.close || []) fn({ code }); }
}

// fetchFn that opens a FakeWs for every URL and remembers them; refuse: { urlPart: status }.
export function fakeFetch({ refuse = {} } = {}) {
  const sockets = [], inits = [];
  const fn = async (url, init) => {
    inits.push({ url: String(url), headers: init?.headers || {} });
    for (const [part, status] of Object.entries(refuse)) if (String(url).includes(part)) return new Response('refused', { status });
    const ws = new FakeWs(String(url));
    sockets.push(ws);
    return { status: 101, webSocket: ws };
  };
  fn.sockets = sockets;
  fn.inits = inits;
  fn.find = (part) => sockets.findLast((s) => s.url.includes(part));
  fn.findFirst = (part) => sockets.find((s) => s.url.includes(part));
  return fn;
}
