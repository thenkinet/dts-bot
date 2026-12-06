# DTS bot: technical reference

Written for the starter kit v4; the bot adds /setup, the Telegram /start link and /check from Telegram (see the main README). Setting up through the Deploy to Cloudflare button replaces sections 3 and 4 below.

The first code of the DTS execution engine: Paradex signing in JavaScript, a
small Paradex client, a testnet check, and a staging Cloudflare Worker with a
Durable Object, a Telegram kill switch and an alert relay.

## What is already proven, and what is not

| Status | Item |
|---|---|
| Proven | Login and order message hashes are identical to those built by Paradex's official SDK, paradex-py (`npm test`, `test/sdk_oracle.py`), and signatures verify both ways against a Python reference |
| Proven | The Worker bundles: about 136 KB, 39 KB compressed (`npx wrangler deploy --dry-run`) |
| Proven | The testnet check's logic runs end to end against a simulated Paradex API |
| Proven | The Track A executor (taker and maker methods, flips, caps, fallbacks, empty book) against a simulated exchange **that delays every order and cancel by 300 ms, as Paradex Retail does**: `npm run test:executor`. The same delay test run against v3 reproduces review point D1 (3 orders, position 0.02 for a 0.01 target); v4 sends one order |
| Proven | An order whose POST fails with 5xx or a timeout is looked up by client id before any re-send: `npm run test:client` (mocked network) |
| **Not yet proven** | The Engine's guard, daily-loss halt, in-flight recovery and capped `/flatten` on the real testnet: these run only inside Cloudflare. Quant 2's acceptance tests, section 7 |
| Proven | The real testnet's public replies match the field names the client reads (`starknet_chain_id`, `price_tick_size`, `order_size_increment`, `min_notional`, `bid`, `ask`), checked on 3 Nov 2026. Its chain ids are `PRIVATE_SN_PARACLEAR_TESTNET` and `PRIVATE_SN_PARACLEAR_MAINNET` |
| Proven | A signed Retail login reached the real testnet and was answered on substance (`NOT_ONBOARDED` for a made-up account), so the request format is understood |
| **Not yet proven** | That the real testnet accepts our login and orders for a real account. That is `npm run check` |

## Layout

```
src/paradex-sign.js     signing: login and order hashes, signatures in Paradex's format
src/paradex-client.js   REST client: config, login, markets, best prices, orders, cancels
src/check.js            the testnet check, shared by the script and the Worker
src/latency-test.js     /latencytest: place, rest, cancel with real tiny orders, every leg timed (run only by Thierry)
src/executor.js         Track A: one signal -> orders (taker or maker method), flips split into reduce-only + open
src/worker.js           the Worker's front door: routes (/health, /setup, /probe, /check, /alert, /signal, /telegram, /app...) (PR #118)
src/engine.js           the Engine Durable Object: feeds, paper books, Track A executor, risk guard, reconcile (PR #118)
src/engine-routes.js    PR #149: the Engine's HTTP routes, one function each (moved word for word from Engine.fetch(), which now only looks the path up)
src/control.js          the Control Durable Object: the pause flag read before every order (PR #118)
src/commands.js         the bot's commands (Telegram and the DTS app), /killall, /flatten (PR #118)
src/telegram.js         sending to the owner's Telegram chat (PR #118)
src/common.js           small shared helpers: secrets, engine and pause-flag names, versions, Paradex clients (PR #118)
src/probes.js           read-only reachability checks (PR #118)
src/books.js            the live paper books in one table (PR #118)
src/busy.js             the "engine busy" gauge in /feed (PR #117)
src/recorder.js         H1: the read-only recorder, wires the feed modules below and saves rows (was strategy.js; never trades)
src/reports/feed.js     the /feed and /placeprobe text (PR #118)
src/paradex-ws.js       Paradex WebSocket (JSON-RPC): best bid/ask, book, trades, market summary; own orders and fills with a login
src/binance-ws.js       Binance spot WebSocket (public): BTCUSDT best bid/ask and trades (1 USD = 1 USDT = 1 USDC: no conversion, PR #64)
src/socket.js           one outbound WebSocket that reconnects by itself; every message stamped to the ms on arrival
src/feed.js             the market in memory: book, best prices, mark, Binance, our orders; fair price; price series
src/lob.js              order book and the fair price (VAMP), our own orders left out
src/trades.js           Paradex trades, every one, saved per minute
src/sbe.js              Paradex's binary format (SBE): best bid/ask, book, trades, market summary -> plain objects
src/oms.js              our orders and fills as Paradex reports them (read-only: no order method at all)
src/leadlag.js          who leads, by cross-correlation on a 5 ms grid
src/maker.js            step 2: quoting on the contract's defaults, the one file to read (SHADOW ONLY: paper orders)
src/quoter.js           step 2's rules as pure functions: contract and CRO veto, centre, widths, lean, ladder, diff
src/profile.js          the scaled-beta order profile: Beta CDF, lots per level (Jerome, Palmer & Savani 2022)
src/paper-oms.js        a pretend order book for shadow mode and replays: paper fills from real trades, no network
src/market-spec.js      PR #147: the one rounding rule for paper orders (bid down, ask up, size down to the step) from Paradex's market settings, read hourly
src/indicators.js       PR #148: shared indicators for every strategy slot (ctx.ind): 1-min closes of the Binance reference, EMA/SMA, move, volatility, Paradex trade flow and imbalance; saved once a minute, read back after a restart
src/replay-depth.js     PR #150: /replay on every recorded change of Paradex's book (h1d:/h1dr:, top 15): best, 2nd level, VAMP by the live formula; the 100 ms rows elsewhere
src/live-oms.js         PR #151: the LIVE order manager, same interface as the paper book; SWITCHED OFF (not used by the engine; unarmed it sends nothing)
src/strategies/maker-slot.js  PR #152: the market maker as a slot family (mk-pro, mk-rpi, mk-nohang, mk-rpinohang); REPLAY ONLY (/replay SLOT_MK_PRO=on), same fills/PnL as the paper books; runner event hooks onReference/onTrade/onFill
src/slot-view.js        PR #157: a strategy slot seen by the dashboard like a paper book (Chart/Stats switch, second row); rows under h1qs:<slot>: / h1ms:<slot>:
src/order-budget.js     Paradex profile rules for paper accounts: order limits, fees and (PR #144) delays; Retail orders wait ~315 ms, cancels ~11 ms
src/replay-quotes.js    step 2 replayed over recorded data (the engine's /replay, and test/quote-replay.mjs)
src/market-view.js      PR #129: what the quoting sees of the market (Binance reference, snapshot, gate), one set of rules for the live paper books and /replay
src/data-jobs.js        /export and /replay from Telegram: hours, windows, gzip CSV files
src/data-run.js         PR #125: the heavy part of /replay, /flow, /export and Downloads, shared by the engine and dts-desk
src/desk-link.js        PR #123: the engine hands each saved minute to dts-desk (PR #125: gap flag, idle)
src/archive/desk-read.js PR #125: the archive reads hours from dts-desk when it holds them, else from the engine
src/desk-read-dash.js   PR #128: the dashboard reads long windows in dts-desk (engine gives only the live minute and the panel)
src/hub-viewer.js       PR #128: the desk live hub as one viewer of the engine's live push
desk/src/live-hub.js    PR #128: the live hub (Recorder "live" object): one frame in, every page out
src/flow.js             Binance perp order flow: Retail trend follower, maker flow alarm and RPI maker on paper (/flow, PR #67, #69)
test/quote-replay.mjs   step 2 over a session (synthetic, or /h1/export CSVs): npm run quote-replay [rows.csv trades.csv] [KEY=VALUE]
test/replay.mjs         a session replayed through the H1 modules, no network (npm run replay [file.jsonl])
test/executor.test.mjs  executor tests against a simulated exchange with Retail's 300 ms delay (test/fake-paradex.mjs)
test/client.test.mjs    client tests with a mocked network (order recovery by client id)
scripts/testnet-check.mjs   the check from your machine
test/                   cross-check against the Python oracle (vectors, oracle.py, oracle_out.json)
```

## 1. Install and test

```bash
npm install
npm test            # expect: All required checks passed, All client checks passed, All executor checks passed
```

`npm test` FAILS if `test/sdk_out.json` (hashes built by Paradex's official SDK) is missing. Regenerate both
oracle files yourself rather than trusting the ones shipped:
`pip install paradex-py starknet-py starknet-crypto-py`, then
`python3 test/sdk_oracle.py test/vectors.json > test/sdk_out.json` and `python3 test/oracle.py test/vectors.json > test/oracle_out.json`.

## 2. Testnet check from your machine

Create `.env.local` (never committed; see `.env.local.example`):

```
PARADEX_ENV=testnet
PARADEX_ACCOUNT=0x...           # main testnet account address
PARADEX_PRIVATE_KEY=0x...       # the trade-only subkey's private key
MARKET=BTC-USD-PERP
```

```bash
npm run check
```

Use an account created in Paradex's testnet web app: that onboards it. A login answered with
`NOT_ONBOARDED` means the account has never been onboarded.

It reads the chain id, logs in, reads the market's tick and size step, places one
tiny post-only bid 10% below the best bid (it cannot fill), reads it back, cancels it
and reads it back again. It stops at the first failure and prints Paradex's reply.

Login follows the official SDK exactly: it signs a `Request` for `/v1/auth` and posts it to
`/auth/{public key of the signing key}`, which works the same for a main key and a subkey.
If step 2 still fails, send the full output for review.

## 0. First, before anything else: can Cloudflare reach Paradex?

Deploy the Worker with no secrets at all and open `/probe`. It shows Cloudflare's outgoing
IP and location, and the HTTP status of Paradex's public endpoints on testnet and production.
Anything other than 200 (for example 403) means Paradex blocks Cloudflare's addresses, and the
hosting plan must change before more work is done.

## 3. Staging Worker

```bash
npx wrangler login
npx wrangler secret put PARADEX_ACCOUNT        # and the other secrets listed in wrangler.toml
npx wrangler deploy
npx wrangler tail                              # live logs in another terminal
curl https://<worker>.workers.dev/health
curl https://<worker>.workers.dev/hello        # the counter goes up on each call
curl -H "x-admin-token: <ADMIN_TOKEN>" https://<worker>.workers.dev/check
```

## 4. Telegram

1. In BotFather: `/revoke` the old token if it was ever shared, or `/newbot` for a new bot.
2. Send any message to the bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates`
   and read `message.chat.id`. That is `TELEGRAM_CHAT_ID`.
3. Register the webhook (one time):
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<worker>.workers.dev/telegram&secret_token=<TELEGRAM_WEBHOOK_SECRET>`
4. In the chat: `/status`, then the kill-switch drill with a test order resting on the testnet:
   - `/killall` sets a persistent HALT flag, cancels all orders, then re-reads the open orders up to
     three times and reports whether any remain. Positions are not touched.
   - `/flatten` (only while halted) closes each open position with a reduce-only IOC **limit** order at most
     `FLATTEN_CAP_BPS` (default 1%) beyond the touch, then re-reads the positions and reports what is left.
     Never a market order. Test it on the testnet before relying on it.
   - `/resume` clears the HALT flag. The Engine reads the flag before **every** order.
   - Where they run: the engine and the HALT flag (the Control object) both use the `ENGINE_REGION` location
     hint (`apac-ne`, Northeast Asia, near Paradex in AWS Tokyo), so the check before each order is short.
     `/feed` shows where each one runs and how long the check takes. Changing `ENGINE_REGION` creates a new
     engine and a new HALT flag; the new flag **starts paused**, so nothing trades until `/resume`. The old
     engine drops its trading state, keeps its saved H1 rows for `H1_KEEP_DAYS` (read them with
     `/h1/export?region=<old region>`), then clears itself. Change it only when flat.
   - A hint lands each new object in one of a few data centres (for `apac-ne`: Tokyo, Osaka or Seoul).
     `/placeprobe` (Telegram, read-only) tries 4 slots per hint and shows where each landed; `ENGINE_SLOT` and
     `CONTROL_SLOT` adopt one. Old engine data: `/h1/export?region=<old>&slot=<old slot, if any>`.
   - `/latencytest` explains the real-order latency test; `/latencytest go [n]` runs it (5 cycles by default, at
     most 10). Each cycle: one post-only BUY at the minimum size, 10% below the best bid so it cannot fill; timed
     from sending to Paradex's REST answer, to our orders feed seeing it, to it resting (OPEN); then cancelled and
     timed to the REST answer and to our feed seeing it CLOSED. One order at a time; anything not seen closed is
     cancelled again and read back at the end; the result is posted in Telegram. Refused unless
     `LATENCY_TEST = "on"`, the keys are set, no signal is running and no test is running. It runs even while
     the bot is paused: the pause still blocks signals and every other order. Any halt request sent after it
     starts (`/killall`, the daily-loss stop) stops it before the next order. Only the owner runs it; Claude never does.
   - `/latencytest retail` explains, `/latencytest retail go [n]` runs the same test with a **Retail** login token
     (`/auth?token_usage=interactive`; Paradex classes each order by its token): 0 fees, a 300 ms speed bump on
     every order (docs say cancels too; measured 2026-11-30: cancels have none), limits 3/s, 30/min, 300/h, 1,000/day (over them the account switches to Pro behaviour).
     PR #71: the answer also lists the headers of Paradex's replies per call kind (values only for limit-like
     names), since Paradex documents no way to read Retail rate-limit usage. 3 cycles by default, at most 5; each cycle adds one IOC BUY at the same far price (cannot fill, expires), 0.5 s
     between actions and 3 s between cycles (3 orders a cycle). On the Retail subaccount when the optional secrets
     `PARADEX_RETAIL_ACCOUNT` and `PARADEX_RETAIL_PRIVATE_KEY` (its trade-only subkey) are set, else on the main
     account. Our orders feed follows the main account only, so on the subaccount each order is read back over
     REST every 20 ms. PR #68.
   - `PARADEX_KILL_PRIVATE_KEY`: a second trade-only subkey used only by the kill switch, so it still works if
     the engine's key is revoked. **Required on prod**: the Engine refuses to trade there without it.
5. Commands are accepted only from `TELEGRAM_CHAT_ID` **and** from a sender listed in `TELEGRAM_USER_IDS`
   (comma-separated; read `message.from.id` in `getUpdates`). Someone added to the chat cannot command the bot.

## 5. A TradingView or MMT test alert

All incoming alerts (`/alert`, `/tick`, `/signal`) are refused with HTTP 503 unless `WEBHOOKS = "on"` in
`wrangler.toml`. It is `"off"` since 2026-11-29: turn it on only after setting a new `SIGNAL_SECRET` (and
`TICK_SECRET`) and recreating the alerts with it.

Webhook URL: `https://<worker>.workers.dev/alert`. Message:

```json
{"secret": "<ALERT_SECRET>", "ts": "{{timenow}}", "source": "tradingview", "price": {{close}}}
```

Numeric placeholders such as `{{close}}` go **without** quotes, or the JSON breaks.
TradingView and MMT cannot set custom headers, which is why the secret rides in the body.
`ts` is required (seconds, milliseconds or an ISO time; for MMT use the event's unix time) and the
alert is refused if it is more than 30 seconds old or if `ALERT_SECRET` is not set. Secrets are
compared in constant time.

## 6. Track A: executing directional signals

`POST /signal` with:

```json
{"secret": "<SIGNAL_SECRET>", "ts": "{{timenow}}", "id": "ema14-{{ticker}}-{{time}}", "side": "long", "price": {{close}}}
```

- `side` is `long`, `short` or `flat`; the position size comes from `ORDER_SIZE` (or an optional `size`, refused
  above `MAX_POSITION`).
- `id` must be unique per signal (1 to 48 letters, digits, `.`, `_`, `:` or `-`). The same id twice does
  nothing, so a repeated alert is harmless. Strip characters outside that set from `{{time}}`, or build the
  id in the script that sends the alert.
- `price` is the reference for the slippage cap; without it, the mid price at arrival is used.

The Worker hands the signal to the market's Engine (a Durable Object), which executes in its alarm, one
signal at a time. If several arrive while one runs, only the latest is executed.

Safety rules of the Engine (Quant 2's review of v3):
- **Final state before the next decision.** Retail delays every order and cancel by 300 ms. The executor waits
  until an order is `CLOSED` before deciding anything else, and sizes the next order from the position at
  Paradex as well as from the fills. An order whose state stays unknown for 5 s stops the leg.
- **Guard before every order:** the HALT flag, then the daily loss. `MAX_DAILY_LOSS` is the drop in
  `account_value` since the day's first reading (00:00 UTC); reaching it sets HALT and alerts once. It is also
  checked every minute with no signal. A deposit or withdrawal moves the number too: halt before moving funds.
- **`MAX_POSITION`** caps the target and is re-checked before every opening order.
  The Engine refuses to trade if `MAX_POSITION` or `MAX_DAILY_LOSS` is missing.
- **No lost signal.** A signal moves from the queue to an in-flight marker in one write. If it cannot start
  (for example the HALT read fails) it is put back and retried up to 3 times, with a Telegram message. If an
  execution is cut off (deploy, eviction), the next alarm resumes it once under new client ids, unless a newer
  signal is waiting.
- **No blind re-send.** After a 5xx or a timeout on an order, the client asks Paradex for the order by client id
  before sending it again.
- Idempotency keys (`seen:`) are pruned after 7 days; the Paradex client and its login token live in the
  Engine's memory.

| Variable (`wrangler.toml`) | Meaning |
|---|---|
| `EXEC_MODE` | `taker` (first): IOC at the cap. Orders are Pro (`PARADEX_INTERACTIVE = "false"`): no 300 ms speed bump, Pro fees; `"true"` = Retail token: zero fees, RPI liquidity, 300 ms bump and tight rate limits. `maker`: post-only at the touch, re-posted, then IOC fallback |
| `ORDER_SIZE` | Position size per signal |
| `MAX_SLIPPAGE_BPS` | Cap around the reference price: no buy above, no sell below |
| `TAKER_ATTEMPTS` | IOC attempts per leg |
| `MAKER_WINDOW_MS`, `MAKER_REPOSTS` | Patience of the maker method, and how many re-posts it gets |
| `MAX_POSITION` | Hard cap on the absolute position (required) |
| `MAX_DAILY_LOSS` | Account-value drop in USD since 00:00 UTC that halts the engine (required) |
| `FLATTEN_CAP_BPS` | `/flatten` price cap beyond the touch, in basis points (default 100) |

A flip (long to short) is two legs: a reduce-only close, then the opening order. Every order's client id
is built from the signal id. Each execution reports to Telegram:
- fills, with their method and slippage in basis points;
- the position before and after;
- any gap, and why it remains (for example "best price beyond cap" or "no sellers in the book").

Every minute, the Engine compares the position at Paradex with the last target and alerts once per gap.
`GET /engine` (header `x-admin-token`) shows the last report, the target and the queue. `/status` in
Telegram summarises them.

**The testnet book is thin.** On 3 Nov 2026, BTC-USD-PERP showed no sellers at all. Taker tests may simply
not fill, which the executor reports rather than chasing. Pick a market with both sides present for stage A1.

## H1: the read-only live feed (`/feed`)

With `H1_FEED = "on"` the engine keeps WebSockets open to Paradex and Binance spot (it never trades).

| Data | Resolution | Where |
|---|---|---|
| Every message | stamped to the ms on arrival | memory, about 10 minutes |
| Snapshot: best bid/ask, fair, mark, Binance USD, last trade, API and Retail spreads (bp), Retail best bid/ask and Retail VAMP, Binance perp USD (`perpUsd`, PR #60) | every `SNAPSHOT_MS` (100 ms) | storage, `h1s:<minute>`, `H1_KEEP_DAYS` (7 days) |
| Retail book (`order_book.{market}.interactive@15@100ms`, with RPI orders), on a second connection: Paradex allows one book feed per market per connection, and leaves its own best-price fields blank on the plain snapshot feed | every 100 ms | memory; shown in `/feed`, never used for the fair price |
| API (Pro) and Retail spreads in bp, from the top of each book | 1 sample/s | memory, 24 h: p50/p99/max over 1 h and 24 h in `/feed` |
| REST check: both books read once over REST (`/orderbook/{market}` and `/interactive`) when `/feed` is asked | on demand | not saved |
| Paradex trades | every trade | storage, `h1t:<minute>`, `H1_KEEP_DAYS` (7 days) |

Fair price = VAMP: the volume-weighted price of the first `VAMP_DEPTH_USD` ($25,000) on each side,
averaged, after taking our own resting orders out of the book. Lead-lag correlates price changes on a
5 ms grid over the last 10 minutes; both feeds use the engine's clock, so no clock difference enters it.
`/feed` in Telegram, or `GET /feed` (header `x-admin-token`, `?json=1` for numbers). Saved rows as CSV for offline
analysis: `GET /h1/export?hours=2` (header `x-admin-token`; at most 2 h per call, `&to=<ms>` to page back, `&trades=1`
for trades). Each `/tick` also
records the fair price and Binance spot at that moment (`h1` field), next to the tool's Binance close.

Limits: Paradex's book channel is sent at most every 50 ms, so the fair price moves on a 50 ms grid; the
best bid/ask channel is sent on every change and is the one used for timing. Paradex sends public
channels only in its binary format (SBE, schema 1; a plain JSON connection is refused with 40301), so
`src/sbe.js` decodes them into the JSON shape; private channels (our orders, fills) stay JSON.

## Feed health and Paradex releases (PR #59, PR #61)

`src/health.js` decides whether the engine may quote; `src/paradex-state.js` follows Paradex's own state.

| Feed | Stale after | Counts as alive | Role |
|---|---|---|---|
| Paradex (main connection) | 3 s | any message once a book has arrived; the market summary (~1/s) is the heartbeat, so a still book is valid | quoting stops without it |
| Binance perp (relay) | 2 s | best bid/ask | reference; spot + last gap stands in |
| Binance spot | 2 s | best bid/ask | reference |
| Paradex Retail connection | 5 s | any message; it subscribes to the market summary as a heartbeat | alert only |

Connections silent past `silentMs` (Paradex 15 s, relay 10 s, spot 15/30/60 s) or with no handshake answer
in 15 s are reopened. Each connection's longest quiet gap and the gaps over 1/3/15 s show in `/feed`.
Telegram: one message after 10 s stale, one after 30 s back; 5 min in the release window.

Paradex releases every weekday around 04:30 UTC. `GET /v1/system/state` (public) answers `ok`,
`maintenance`, `cancel_only` or `post_only`; it is read every 5 s, every 1 s from 04:15 to 05:00 UTC
(Mon-Fri) and during a release. While it is not `ok`, and for 60 s after `ok` returns: no quotes (resting
ones pulled), no new order (the guard refuses), signals wait in the queue (dropped after 20 min),
`/latencytest` refuses, the minute check leaves the disaster stop alone (put back after, if Paradex
removed it), and the stale-feed alarms stay quiet. Telegram: one message when it starts, one when it has
settled, with each state's duration. A failed read keeps the last state.

## Step 2: quoting on the contract's defaults, in shadow (`/quotes`, PR #60)

With `QUOTING = "shadow"` the engine works out, every 100 ms, the quotes it would rest on Paradex, and keeps
them on a paper order book (`src/paper-oms.js`). Nothing is sent to Paradex: the step-2 files import no
Paradex client, signer or `fetch` (a test checks it). Anything but `"shadow"` turns it off.

| Piece | What it does | Settings |
|---|---|---|
| Gate | quotes only while the Paradex connection and a Binance reference are fresh and Paradex's state is `ok` and settled (`health.js`, `paradex-state.js`); else pulls everything | PR #59/#61 limits |
| Centre | Binance reference (perp, or spot + last gap) × (1 + Paradex premium, smoothed ~1 min; premium from the Retail mid, else API VAMP) | `QUOTE_FAIR` (`reference`, `api-vamp`, `retail-vamp`) |
| Parameters | ω, κ, q* from a valid signal, else the defaults 0, 5, 0; clamped; the CRO veto can only reduce risk | contract v1 |
| Width | nearest level = max(floor, vol × expected 1 s move, ¼ × API spread); ladder `QUOTE_DEPTH_BPS` deeper | `QUOTE_MIN_HALF_BPS`, `QUOTE_VOL_MULT`, `QUOTE_SPREAD_MULT`, `QUOTE_DEPTH_BPS` |
| Fill-rate adaptation (PR #73) | on the defaults only: f = clamp(√(our ladder fills per hour over `QUOTE_FILL_WINDOW_MIN` / `QUOTE_FILL_TARGET_PER_H`), 0.5, 2), smoothed over `QUOTE_FILL_TAU_S`, first 10 min ×1. `QUOTE_ADAPT` = `kappa` (default): κ × 1/f² (few fills → κ up, volume bunched near the centre); `width`: nearest distance × f; `both` | `QUOTE_FILL_*`, `QUOTE_ADAPT` |
| Inventory (PR #73) | x = position / MAX_POSITION. Adding side: (1 + `QUOTE_INV_WIDEN`·abs(x)) × further, κ ÷ (1 + `QUOTE_INV_KAPPA`·abs(x)). Reducing side: (1 − `QUOTE_INV_TIGHTEN`·abs(x)) × as far, κ × (1 + `QUOTE_INV_KAPPA`·abs(x)). κ always 1..50; width never below `QUOTE_ABS_MIN_HALF_BPS` nor inside the 1 s move | `QUOTE_INV_*` |
| Re-quote pace (PR #73) | an order younger than `QUOTE_MIN_REST_S` stays while within `QUOTE_REQUOTE_MAX_BPS` of its target (3× when further out) and not nearer than the floor; fast cancel still pulls it | `QUOTE_MIN_REST_S`, `QUOTE_REQUOTE_MAX_BPS`, `QUOTE_REQUOTE_TOL_BPS` |
| Lean | ω + `QUOTE_INV_GAIN` × (q* − position / MAX_POSITION), clamped to ±1; +1 = bid peak at the nearest level, ask peak farthest; with no lean both peaks sit at `QUOTE_MODE_BASE` (PR #73: 0 = nearest level) | `QUOTE_INV_GAIN`, `QUOTE_MODE_BASE` |
| Profile | Beta(a, b) with a = m(κ−2)+1, b = (1−m)(κ−2)+1 over `QUOTE_LEVELS` prices; lots of `QUOTE_LOT` by largest remainder | `QUOTE_LEVELS`, `QUOTE_LOT` |
| Limits | per side ≤ min(`QUOTE_SIDE_MAX`, MAX_POSITION ∓ position) − exits − orders still being cancelled: every quote filling still leaves abs(position) ≤ MAX_POSITION | `MAX_POSITION` |
| Requote | a resting order within `QUOTE_REQUOTE_TOL_BPS` of its target keeps its queue place | `QUOTE_REQUOTE_TOL_BPS` |
| Fast cancel | on every Binance price: a move of `QUOTE_FAST_CANCEL_BPS` within `QUOTE_FAST_WINDOW_MS` pulls the side in the way for `QUOTE_COOLDOWN_MS` | those three, `QUOTE_HANG_FAST_CANCEL` |
| Martingale (PR #74, adds risk) | when a position has waited `QUOTE_MARTI_AFTER_S` and the price is `QUOTE_MARTI_STEP_BPS` (× level) against its average entry, an order of `QUOTE_MARTI_MULT` × the position (PR #75; whole lots) on the adding side (ladder orders there are cancelled to make room); when it fills, one exit for the whole position at the new average + `QUOTE_MARTI_EDGE_BPS`. At most `QUOTE_MARTI_LEVELS` (≤ 2) per position, never past MAX_POSITION (with 2 lots: only from 1 lot), pulled by fast cancel and every gate | `QUOTE_MARTI_*` |
| κ cap and ageing exits (PR #76) | fill rate and inventory push κ up to `QUOTE_KAPPA_ADAPT_MAX` only (a signal's κ is not cut). An exit larger than the position shrinks; an exit moves from the paired quote to its entry − `QUOTE_HANG_LOSS_BPS` over `QUOTE_HANG_DECAY_S`, always passive; a replacement waits until the old exit's cancel has landed | `QUOTE_KAPPA_ADAPT_MAX`, `QUOTE_HANG_DECAY_S`, `QUOTE_HANG_LOSS_BPS` |
| Average exit (PR #76, Thierry) | `QUOTE_EXIT_MODE` = `average`: one exit for the whole position at the average entry + `QUOTE_EXIT_BPS`, redone each time the position changes, ageing toward breakeven since that change (`QUOTE_HANG_DECAY_S`, `QUOTE_HANG_LOSS_BPS`); `per-fill` = one exit per fill at the paired quote (before) | `QUOTE_EXIT_MODE`, `QUOTE_EXIT_BPS` |
| No loss on closing (PR #79, Thierry) | `QUOTE_NO_LOSS_CLOSE` on: exits age to breakeven and stop there; ladder orders that reduce the position never sit past the average entry. Martingale: only when the open position's drawdown reaches `QUOTE_MARTI_STEP_BPS` or it has been open `QUOTE_MARTI_TIME_S` with the price against the entry; one try per `QUOTE_MARTI_AFTER_S`, never while a fast cancel holds that side | `QUOTE_NO_LOSS_CLOSE`, `QUOTE_MARTI_TIME_S` |
| Not flat for long (PR #84, Thierry) | On defaults, once the position has been flat for `QUOTE_FLAT_AFTER_S` (5 min), over `QUOTE_FLAT_RAMP_S` (10 min) the width goes to `QUOTE_FLAT_MULT` (0.6x), the floor to `QUOTE_FLAT_MIN_HALF_BPS` (1 bp, never inside the 1 s move) and the κ cap to `QUOTE_FLAT_KAPPA_MAX` (20). A fill that opens a position resets it. More pick-off risk: compare the /replay rows 'no flat rule' and 'flat, floor 1.5' | `QUOTE_FLAT_*` |
| Adaptive rest (PR #88, Thierry) | `QUOTE_REST_ADAPT` on (off by default): the fill-rate factor that moves κ and width also sets the minimum rest. On target `QUOTE_MIN_REST_S` (30 s); fewer fills, longer, up to `QUOTE_REST_MAX_S` (60 s); more fills, much shorter, down to `QUOTE_REST_MIN_S` (2 s). Defaults only; Pro only (too many orders for Retail). /replay rows: rest 45 s, rest 60 s, adaptive rest | `QUOTE_REST_*` |
| Book cross (PR #92, Thierry) | Paper fills also when the Pro best ask reaches a resting paper bid (or the best bid a paper ask): full size, at our price, as a maker (our order was there first), Pro maker fee `QUOTE_MAKER_FEE_BPS`. An order crossed from the moment it went live is left alone (post-only would refuse it). On by default; /replay row 'trades only' is the old model | `QUOTE_BOOK_CROSS` |
| Last resort (PR #93, Thierry) | A loss is accepted only after the martingale: `QUOTE_LAST_RESORT_S` (30 min) after it was first tried or found no room at MAX_POSITION, if the position is still open, the exit walks down from breakeven by `QUOTE_LAST_RESORT_BPS_PER_MIN` (0.5 bp/min, in 0.5 bp steps), no cap, stopping only at the current price (passive); the closing ladder walks with it. /replay rows 'no last resort', 'last resort fast', 'max pos x2/x5' (wider limit, same resting volume) and a Stuck check line | `QUOTE_LAST_RESORT_*` |
| No hanging exit (PR #95, Thierry) | `QUOTE_EXIT_MODE` none: no exit order at all; positions close only through the skewed ladder. The martingale still averages; the last resort walks the closing ladder's no-loss limit (no exit to walk). /replay row 'no hanging exit'; the Stuck check adds average hold | `QUOTE_EXIT_MODE` |
| ATR p80 range (PR #97, Thierry) | `QUOTE_RANGE_MODE` on (off by default; /replay row 'ATR p80 range'): on defaults, the ladder depth is the p80 of the Binance (reference) price range, high - low in bp, over back-to-back windows of one rest period (the rest in force: 30 s, or adaptive), rolling `QUOTE_RANGE_HOURS` (24) in memory, used once 30 min of data exist. κ is capped at `QUOTE_RANGE_KAPPA` (2.5: lots 3/2/2/2/1 instead of 6/3/1/0/0) so the outer levels carry volume. Footer 'Ladder spread' | `QUOTE_RANGE_*` |
| Centre and RPI rows (PR #98, Thierry) | /replay rows 'range p90', 'range p95' (`QUOTE_RANGE_PCT`), 'range 1 h window' (`QUOTE_RANGE_HOURS` 1), 'centre RPI mid' (`QUOTE_FAIR` retail-mid: the Retail book's mid as the centre instead of Binance x premium) and 'RPI from width'. The RPI ladder now starts at the Retail touch (`QUOTE_RPI_FROM_TOUCH` on): its nearest bid at the Retail best bid, ask at the best ask, pushed out on the adding side in the same ratio as the inventory skew; 'off' = from the width, as PR #94. Pro is unchanged (inside the spread) | `QUOTE_FAIR`, `QUOTE_RANGE_*`, `QUOTE_RPI_FROM_TOUCH` |
| Tracking (PR #75) | orders placed / fully filled / cancelled for a new cycle / for toxic flow (fast cancel, flow alarm) / for a closed gate; each position's time from entry to flat and whether an exit closed it; average lots per level on each side vs the beta profile when flat. In /quotes, /replay and the dashboard side panel, which also shows width, κ and skew now, MAX_POSITION and the martingale state | |
| Exits (hanging orders) | after a fill, a reduce-only exit where the paired quote was (2 × half past the fill); the ladder leaves it alone; dropped after `QUOTE_HANG_MAX_S`, beyond `QUOTE_HANG_MAX_BPS`, or when larger than the position | `QUOTE_HANG_*` |

Paper fills: an order rests 14 ms after it is sent and a cancel lands 11 ms after (Tokyo, /latencytest); a
recorded taker sell at or below our bid fills it (taker buy at or above our ask), up to the trade's size, at our
price, with the Pro maker fee. This assumes our quote would have been the best price; it ignores how others
would have reacted. A rough guide, not a forecast.

Replays: `npm run quote-replay` runs a synthetic 30-minute session; `npm run quote-replay rows.csv trades.csv`
replays rows saved by `/h1/export` (and `/h1/export?trades=1`). From this PR the saved rows carry `perpUsd`
(older rows fall back to Binance spot). The replay reads `wrangler.toml`'s settings; `KEY=VALUE` overrides one.
PR #129: the replay builds the market by the live rules (src/market-view.js): the reference is the perp while it
moves, else spot plus the smoothed perp-spot gap (a recorded perp that stays still for 5 s while spot moves counts
as stopped), quoting stops after 3 s without Paradex, and the "why not quoting" texts are the live ones.

## The recorded data from Telegram, no Terminal (`/replay`, `/export`, PR #62)

| Command | What comes back | Limits |
|---|---|---|
| `/replay [hours]` (default 12 h) | step 2 replayed over the engine's own saved rows and trades, 5 settings side by side (today's, fast cancel off, nearest 2 bp, nearest 6 bp, no exits), as one table | only while the bot is paused; at most 12 h; about 10 s of computing for 12 h (measured offline, `node test/bench-replay.mjs`); read 10 minutes at a time (~11 MB) |
| `/export [hours]` (default 2 h) | two gzip CSV files in the chat: the 100 ms rows and the Paradex trades, same columns as `/h1/export` | at most 12 h; Telegram takes files up to 50 MB |

Both are read-only, answer only the linked chat, and run one at a time in the background.

## Binance order-flow study (`/flow`, PR #67)

Each 100 ms row now also saves `perpBuy` and `perpSell`: Binance perp market buys and sells (BTC) since the row
before. Order flow (OF) = buys − sells over a window. `/flow [hours]` (paused only, at most 12 h, ~11 s for 12 h
offline) replays the saved hours through two paper studies, in one message. Settings: `FLOW_BARS`, `FLOW_BAR_S`,
`FLOW_BAR_BTC` (0 = auto), `FLOW_LOOKBACK_BARS`, `FLOW_DELAY_MS`, `FLOW_IOC_SLIP_BPS`, `FLOW_TREND_BTC`.

| Study | Rule | Compared settings |
|---|---|---|
| A. Retail trend follower | once per bar (1-minute bars, or volume bars each holding the median 1-minute Binance perp volume of the last hour), the bar's OF vs the OF of the last 60 bars: long when above p75 and up to p90, exit a long above p90 or below p50; short side mirrored (p25, p10, p50). IOC on the Retail book, filled at the Retail best price `FLOW_DELAY_MS` (320) after the signal if within `FLOW_IOC_SLIP_BPS` (3) of the signal price; Retail fees 0; Retail limits 3/s, 30/min, 300/h, 1,000/day obeyed | 1-min bars; volume bars; each without the speed bump (20 ms); 1-min bars vs the last 30 bars |
| B. Pro maker flow alarm | OF over 1 s above its p99 of the last 10 min (one value a second) pulls our asks; below p1 pulls our bids; same cooldown as a fast cancel (`Maker.onFlowAlarm`, replay only via `QUOTE_FLOW_CANCEL`) | today; + alarm p99; + alarm p99.9; alarm only (fast cancel off); RPI maker; RPI strict fills; RPI + alarm p99 (PR #69) |

Rows saved before PR #67 carry no flow, so the study needs a few hours of new recording. Unverified: Retail
fills at the Retail best price for our size. The bump measured by `/latencytest retail` is ~315-360 ms.

**RPI maker (PR #69, paper, replay only).** RPI orders are post-only orders from the Pro account
(`instruction="RPI"`) that rest only in the Retail book and match only Retail takers. In the replay
(`QUOTE_VENUE=rpi`) the same quoting is clamped post-only against the Retail best bid/ask and widened from the
Retail spread, and only trades that Paradex marks RPI (SBE `trade_type` 5) can fill it. `QUOTE_RPI_FILL=strict`
needs a trade through our price, since RPI orders are last in line at their price. Fee: the Pro maker 0.5 bp
(the RPI fee is unverified). To make this possible, trade rows (`h1t:`) gain a 6th column `rpi` (1 = RPI trade).
Trades saved before PR #69 have no mark and never fill the RPI rows. The live shadow maker is unchanged.

## Trade dashboard: a Telegram Mini App (`/dashboard`, PR #63)

Read-only. In the bot chat, `/dashboard` (or `/start`) sets a **Dashboard** button next to the message box and
sends a button that opens the page. Nothing to set up in BotFather; it works in a private chat with the bot.

| Piece | What it does |
|---|---|
| Page (`GET /app`, `src/dashboard-page.js`) | Lightweight Charts 4.2.0 (pinned, unpkg): Paradex best bid/ask, fair (VAMP), Binance perp; paper quotes (nearest paper bid/ask) as a dashed band; paper fills as ▲ buy / ▼ sell / ● exit. Live 15 min and 1 h refresh every 3 s; 6 h, 24 h, 7 days and ◀ ▶ page through the recorded days. Times in the phone's time zone. No button that trades. |
| Sign-in (`GET /app/data`) | the page sends Telegram's signed launch data (`initData`); the Worker checks its HMAC with the bot token (Telegram's documented check), its age (< 24 h) and that the user is in `TELEGRAM_USER_IDS` (a secret). Anything else: 403, and the engine is not asked. No token for the user to handle. |
| Data (`engine /chart`, `src/dashboard.js`) | ≤ 2 h: the saved 100 ms rows (and the minute not saved yet), one point per second or two. Longer: one summary row per minute (`h1m:`). At most ~4,000 points and 1,000 fills per answer. |
| Recording (new) | once a second the nearest paper bid/ask, paper position and PnL, and every paper fill (`h1q:`, per minute); a summary row per minute (`h1m:`). Kept `H1_KEEP_DAYS` like the rest. Minutes saved before this PR get their summary in the background (20 minutes of history per engine minute, so 7 days take about 8 h). |
| Side panel | bot paused or not, paper position, paper PnL after fees, paper fills, quoting now or why not, ω/κ/q* in use, Paradex best, each feed's health, Paradex state. |

PR #64: 1 USD = 1 USDT = 1 USDC everywhere (Thierry's rule: consistent figures over precise ones). Binance prices
are used as they are, so the perp line equals TradingView's BTCUSDT.P, and the engine's reference price, /feed,
/quotes and the replays use the same numbers. Rows saved before PR #64 were converted (about 10 bp lower).

PR #65: timeframes 1m, 15m, 1h, 4h, 1D (TradingView style), all times UTC+1. Fair price (VAMP) as candles, built from the
one-row-per-minute summaries (`h1m:`, plus the minute not saved yet; a minute's open = the previous close); Paradex
best bid/ask, Binance perp and paper quotes at each bar's close; paper fills grouped per bar. Bars start on the hour
and at midnight UTC+1. Windows: 1m = 12 h, the others 7 days (1D: at most 8 candles, since 7 days are kept).
The live view refreshes the last bar every 3 s.

Paper position and PnL count from the engine's last start (a deploy restarts them). Real fills will be drawn in
the same view once a real order manager exists.

## 7. Acceptance tests on the testnet (Quant 2)

Before any signal runs on the testnet, and again before A2 (real money):
1. `/signal` with a size above `MAX_POSITION`: refused (HTTP 400).
2. `/killall`, then a signal: refused, "HALTED". `/resume`.
3. A taker signal on a market with both sides present: Telegram shows ONE order per fill, position = target.
4. Set `MAX_DAILY_LOSS` to 0.01, deploy, send a signal: HALT on the first order's guard. Restore the value.
5. A maker signal, then `npx wrangler deploy` while it rests: the next alarm says "interrupted ... resuming".
6. Open a small position, `/killall`, `/flatten`: "Positions left: none".
7. A command from a Telegram account not in `TELEGRAM_USER_IDS`: ignored.

## Rules

- No key in code, commits, logs or chats. Keys live in a password manager and as Worker secrets.
- `main` changes only through a reviewed pull request.
- The check refuses to run against production.
- Exits must round sizes DOWN (`floorToStep`) and asks round prices UP (`ceilToTick`).
- Network calls time out after 5 s; only safe calls are retried (GET, DELETE, or an order with a
  client id), and only on HTTP 429, 5xx or a timeout. Login tokens refresh every 3 minutes and once on 401.
