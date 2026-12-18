# engine-rs: the portable Rust engine (read-only, first step)

One program that runs unchanged on a Cloudflare Container and on a small AWS Tokyo server: the
"hands" of the new architecture (Cloudflare = app, alerts, archive; portable Rust engines; the client
chooses where to run them).

**Today it only reads.** It has no key, no login and no code that can place, change or cancel an order.

| Module | Job | Same as in the JavaScript engine |
|---|---|---|
| `src/sbe.rs` | reads Paradex's binary messages | `src/sbe.js` |
| `src/lob.rs` | keeps the order book, takes our own orders out (none yet) | `src/lob.js` |
| `src/fair.rs` | VAMP fair price (depth-weighted mid, 25k USD a side) | `vampOf()` in `src/lob.js` |
| `src/trades.rs` | trades as they print, repeats dropped | `src/trades.js` |
| `src/feed.rs` | the live Paradex connection (reconnects after 15 s of silence) | `src/paradex-ws.js` |
| `src/engine.rs` | the short "strategy file" that calls the others | `src/feed.js` |
| `src/main.rs` | wiring, status page, heartbeat, location | - |

Status page: `GET /status` (port 8080) as JSON: best bid/ask, fair price, trades, how old each message is
when it arrives (our clock minus Paradex's stamp), time spent per message (microseconds), timer delays
(a frozen host shows there), memory, restarts (`bootId`) and where it runs (Cloudflare's `colo`).

Checks (`.github/workflows/engine-rs.yml`, on every change, on x86 and ARM): Rust tests; Rust vs JavaScript
on 2,000 made-up book messages (`parity.test.mjs`); 2 minutes of live Paradex; Rust vs JavaScript on every
recorded live book message (`parity.mjs`); the container image builds and runs.

Design follows quantpylib's module split (feed, book, trades, fair price, one short strategy file); none of
its code is used.
