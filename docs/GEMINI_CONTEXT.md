# GEMINI_CONTEXT.md: what a reviewer of dts-bot should know

Written 13 Dec 2026 (PR #208) from a full audit of the repository: Gemini (`gemini-4-neon`, medium thinking)
read every source and test file in five batches, Claude checked the findings against the code, and Claude
scanned the whole Git history (543 commits) for secrets. Use this file as the background for any
`/gemini review`: it says how the system is built, which rules are fixed, what was already found, and what
looks odd but is intentional. Update it when one of those changes.

## 1. What the project is

- DTS bot executes on **Paradex** (BTC-USD-PERP, a Starknet perp DEX hosted in AWS Tokyo) from **Cloudflare
  Workers + Durable Objects**, in plain JavaScript (ES modules, async/await; no framework, no TypeScript).
- Signals (q*, ω, κ, from the separate DTS Signals project) are numbers only; **execution decides every
  order** and must run safely with no signal at all (contract v2 defaults: q* 0, ω 0, κ 5).
- The owner, Thierry, is a non-coder and strategy lead. Results must be explained in plain words.
- Status today: **paper trading** (4 paper books + strategy slots) on live data; the real account is flat
  and paused. The live order manager (`src/live-oms.js`) is built and tested but switched off.

## 2. Architecture

| Piece | Where | Role |
|---|---|---|
| `dts-bot` Worker (`src/worker.js`) | edge | Front door: Telegram backup, `/setup`, health, the app `/m`, cron jobs, kill switch |
| Engine DO (`src/engine.js`) | Tokyo slot 3 (standby slot 5) | Feeds, fair price, paper books, Track A executor, risk guard, reconcile, recording |
| Control DO (`src/control.js`) | Tokyo slot 4 | The pause (halt) flag read before every order |
| CRO DO (`src/cro-do.js`, `src/cro.js`) | beside Control | Risk veto, tickets, guardian (`src/guardian.js`), restart guard, failover |
| `dts-desk` Worker (`desk/`) | edge | Off the trading path: Recorder (7-day copy), live hub, dashboard data, /replay /flow /export |
| `dts-probe` Worker + Container (`probe/`) | APAC | Binance perp relay (Cloudflare's own fetch gets HTTP 403 from Binance), probes |
| AppDesk DO (`src/app/`) | edge | The owner's PWA: passkey sign-in, Web Push alerts, commands |
| R2 `dts-archive` (`src/archive/`) | | Hourly long-term archive; `dts-research-binance` = research only, to delete before going live |

Data path (latency-critical): Paradex WebSocket (SBE binary, `src/sbe.js`, `src/paradex-ws.js`) and Binance
spot/perp → `src/feed.js` / `src/lob.js` (VAMP fair price, our own orders excluded) → `src/maker.js` +
`src/quoter.js` + `src/profile.js` (scaled-beta order profile) → paper OMS (`src/paper-oms.js`,
`src/paper-exchange.js`) or, later, `src/live-oms.js` → `src/paradex-client.js` + `src/paradex-sign.js`
(Starknet signing, fast Pedersen in `src/pedersen.js`).

Measured: place ~14 ms, cancel ~11 ms from Tokyo; Binance→engine ~10 ms; Paradex feed ~42 ms. Reaction
target below 100 ms. Paradex Retail orders have a ~315 ms speed bump (+300 ms minimum life), so fast quoting
uses Pro/RPI.

## 3. Fixed rules (a change that breaks one is a bug)

1. **Order safety.** Claude never places, changes or cancels an order. Only code paths the owner runs can
   send real orders: `/killall`, `/flatten`, `/check`, the latency, rules and fill tests (Face ID in the app),
   and Track A when webhooks are on (they are **off** until the Signal secret is rotated).
2. **Kill = cancel first, then close.** `/killall` cancels one by one and **keeps reduce-only stop / TP
   orders** (`src/disaster.js` `cancelKeepingStops`); cancel-all only as fallback, then the stop is re-placed.
   Every open position carries one reduce-only disaster stop. The guardian cancels plain LIMIT orders only.
3. **Limits** `MAX_POSITION` (0.002 BTC) and `MAX_DAILY_LOSS` ($10) stay in `wrangler.toml` until the owner
   raises them. The CRO can only reduce risk.
4. **Secrets** live only in Cloudflare secrets and the owner's password manager. Trade-only subkeys.
   Telegram ids never in this public repo. Never commit `.dev.vars`, `.env*`, keys, or `package-lock.json`.
5. **Latency.** Nothing may add work on the trading path (feed handlers, the 100 ms quoting tick).
   The engine froze 6 times in a week at ~100% CPU in our own code: O(n) work per message is a real risk.
6. **Cloudflare limits.** `dts-bot` is at the 128 text-binding cap: do not add `[vars]`, use code constants.
   Cost goal: under $20/month in total.
7. **Process.** Every PR sets `src/version.js` to its own number; `npm test` must pass; the "Workers Builds"
   preview checks on PRs always fail (normal), the builds on `main` must pass.

## 4. Looks odd, but is intentional (do not flag)

- `test/vectors.json` holds a Starknet **test** private key on a private test chain (`PRIVATE_SN_POTC_SEPOLIA`)
  with a hand-made account address. It exists so signing can be checked against the official SDK.
- `src/cpu-capture.js` holds the Cloudflare account id and a KV namespace id: identifiers, not secrets.
- Telegram is a silent emergency backup only (PR #197); the app `/m` is the main interface.
- Many modules say READ-ONLY or PAPER ONLY in their first line: they must stay that way.
- Comments are long and cite PR numbers on purpose: the owner reads the code through them.
- quantpylib (private) is copied in design only, never in code.

## 5. Secret scan of the Git history (13 Dec 2026)

Scanned every added line of all 543 commits on all branches for private-key blocks, 64-hex keys, Telegram bot
tokens, AWS/Google/GitHub/Slack tokens, JWTs, bearer tokens, `secret=`/`token=`/`key=` assignments, chat ids,
URLs carrying tokens, webhook URLs and high-entropy strings.

| Result | Detail |
|---|---|
| **No real secret found** | No API key, bot token, account key, JWT, chat id or Telegram id in any commit |
| `.dev.vars.example`, `.env.local.example` | Empty placeholders since the first commit |
| Test key | `test/vectors.json` only (see section 4); `test/gemini-mcp.test.mjs` writes a fake `-----BEGIN PRIVATE KEY-----` line to test refusals |
| Deleted files | Only `package-lock.json` was ever deleted |
| Not a Git issue | The Signal secret exposure noted in the project rules is **not** in the Git history; it must still be rotated before `/resume` |

## 6. Audit findings (13 Dec 2026), with Claude's check

"Verified" = Claude read the code and confirmed it. "Unverified" = plausible, not yet checked. Items 1 to 7 of
"Fix soon" were fixed in PR #209 (with tests); everything else is still open.

### Fix soon (affects the running system): 1 to 7 FIXED in PR #209

| # | Where | Issue | Claude |
|---|---|---|---|
| 1 | `src/worker.js` `/probe`, `/binance`, `/egress` | No admin token: anyone with the URL can make the Engine DO open sockets and fetches | Verified, agree |
| 2 | `probe/wrangler.toml` (`workers_dev = true`), `probe/src/index.js` | `dts-probe` is public with no auth: anyone can open relay sockets, wake paid containers, `/reroll`, `/race` | Verified, agree. PR #209: `workers_dev = false`, `preview_urls = false`; the bot still reaches it through the `PERP_RELAY` service binding |
| 3 | `probe/container/probe.mjs` ~l.223 | Relay clients have no `'error'` listener: one bad client can crash the container and the perp feed | Verified, agree |
| 4 | `src/race.js` `trim()` | `splice(0, i)` on an array of up to 100k samples, run on each Binance trade sample: O(n) work in a feed handler | Verified, partly (cost per call is small but it is hot-path work; a freeze suspect). PR #209: trims at most every 10 s |
| 5 | `src/engine.js` l.226 | The finished depth-size test (`DepthSizer`) still runs on every book update for 3 h after each restart | Verified, agree |
| 6 | `src/cro-do.js` l.108 | `guardedAt` is saved before `guard()` runs, so one transient Paradex error means no second try for the whole silence | Verified, agree (keep LIMIT-only cancels). PR #209: up to 3 tries per silence, then a CRITICAL alert |
| 7 | `README.md` l.27 | Tells the owner to put Telegram ids in `wrangler.toml` by PR, against rule 4; README also out of date | Verified, agree |
| 8 | `src/app/store.js`, `src/app/routes.js` | Expired login challenges never swept; `login/start` is unauthenticated, so storage can grow | Unverified |

### Before Track A or live trading is switched on

| # | Where | Issue | Claude |
|---|---|---|---|
| 9 | `src/executor.js` l.218 | A failed cancel throws out of the maker loop; the disaster stop is not re-synced until the next reconcile | Verified, agree |
| 10 | `src/live-oms.js` | Fills arriving before the REST ack, or after `CLOSED`, are dropped; partial IOC never calls `done()` | Unverified, off today |
| 11 | `src/runner.js`, `src/portfolio.js` | Cancel + replace on the same tick does not count cancelling orders against room (maker.js does) | Unverified, paper only |
| 12 | `src/paradex-ws.js` | Private channels subscribed before the `auth` reply | Unverified, check Paradex docs |
| 13 | `src/paradex-client.js` | Parallel `ensureLogin()` calls each log in | Unverified |
| 14 | `src/cro-do.js` restart guard | `'allow'` tickets returned before the restart pause is set; old engine reports can re-trigger it | Unverified |
| 15 | `src/commands.js` `/flatten` | Dust size 0 throws and stops the loop before other markets and the stop re-sync | Unverified |
| 16 | `src/check.js`, `src/fill-test.js`, `src/latency-test.js` | Test orders can be left open if a read-back throws; Retail replace does not wait for the speed bump | Unverified |

### Smaller items

Stood-down engine keeps its heartbeat and busy timer (`src/engine.js`); ~50 sequential storage lists each
minute in `saveMinute`; stale account equity reported to the CRO; lead-lag correlation run synchronously on
`/feed`; `unpkg.com` script without SRI; outbound `fetch` without timeouts in push/archive; `ref-skew.js`
hard-codes the tick; `source-paradex-book.js` holds an hour in memory; the desk "live" Recorder alarm never
stops; `/m/api/push/seen` has no session check. All unverified.

### Test suite

No test reaches the network. Gaps Gemini found (unverified): timeout / 5xx on place and cancel (never re-send
an order blindly), kill switch when `openOrders()` fails, stop replacement failing, partial fills in the
fill and latency tests, negative auth tests (`/signal`, `/h1/export`, wrong chat id, placeholder secrets),
an actual `MAX_DAILY_LOSS` breach, standby engine skipping `reconcile()`, negative signature checks.
Flaky-by-timing tests: `hyperliquid`, `binance-stream`, `egress`, `engine-feed`, `market-watch`, `region`.
`test/rules-test.test.mjs` never restores `setTimeout`.

## 7. How to review this repo well

- Rank by: wrong or unexpected orders > lost stops / kill switch > secrets and auth > hot-path CPU and latency
  > cost > tests > docs. Skip style.
- Ask "can this run on the trading path?" for every loop, `splice`, `sort`, `JSON` or storage call.
- Check that a READ-ONLY or PAPER ONLY module still cannot reach `paradex-client.js` order calls.
- Remember Durable Objects run one request at a time but interleave at every `await`.
