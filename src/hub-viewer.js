// hub-viewer.js: the desk Worker's live hub seen as ONE viewer of the engine's live push (PR #128). Read-only.
//
// LivePush (live-push.js) sends each frame to its viewers with send(msg). This viewer forwards it to the hub
// (desk/src/recorder.js, the "live" object) over a Durable Object call, never waiting for it: the push timer goes on.
// The hub answers how many pages watch; at 0 (or after 3 failed calls in a row) this viewer leaves the push, which
// then stops its timer when no one else watches. At most MAX_PENDING calls in flight: beyond, a frame is skipped
// (the page also asks for data every second, so nothing stays missing).
export const MAX_PENDING = 8;

export class HubViewer {
  constructor({ send, drop, log = (e) => console.log(JSON.stringify(e)) }) {
    Object.assign(this, { sendFn: send, dropFn: drop, log });
    this.pending = 0; this.fails = 0; this.sent = 0; this.skipped = 0; this.gone = false;
  }

  send(msg) {
    if (this.gone) return;
    if (this.pending >= MAX_PENDING) { this.skipped++; return; }
    this.pending++;
    Promise.resolve()
      .then(() => this.sendFn(msg))
      .then((viewers) => { this.fails = 0; this.sent++; if (viewers === 0) this.leave('nobody watches'); })
      .catch((e) => { if (++this.fails >= 3) this.leave(`hub not answering: ${String(e?.message || e).slice(0, 120)}`); })
      .finally(() => { this.pending--; });
  }

  leave(why) {
    if (this.gone) return;
    this.gone = true;
    this.log({ event: 'live.hub_left', why, sent: this.sent, skipped: this.skipped });
    try { this.dropFn(this); } catch { /* the push goes on for other viewers */ }
  }

  close() { this.leave('closed'); }   // LivePush closes the oldest viewer when there are too many
}
