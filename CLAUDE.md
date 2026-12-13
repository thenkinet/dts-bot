# CLAUDE.md: dts-bot

## Project brief

DTS bot executes trading signals on Paradex (BTC perpetual) from a Cloudflare Worker and Durable Objects
(engine near Tokyo), written in JavaScript. Signals send numbers (q*, ω, κ); execution decides every order and
must run safely without any signal. The owner, Thierry, is a non-coder: explain results in plain words.

Rules that matter for any change:
- Keys only in Cloudflare secrets (and the owner's password manager); never in the code, never in a chat.
  The bot uses trade-only subkeys. Telegram ids never in this public repository.
- Claude reads and proposes; every change goes through a pull request. Claude never places, changes or
  cancels an order. Small risk limits (MAX_POSITION, MAX_DAILY_LOSS) stay in `wrangler.toml` until raised.
- Nothing may add latency on the trading path. Kill = cancel first, then close; reduce-only stops are kept.
- Every pull request sets `src/version.js` to its own number. Tests (`npm test`) must pass.
  Never commit `package-lock.json`. Do not add `[vars]` to `wrangler.toml` (Cloudflare's binding cap).

## Second opinion from Gemini

- **Before every commit, ask Thierry whether he wants a Gemini review** (`/gemini review`) of the changes.
  Ask once per commit; if he says yes, run it, show the ranked issues with Claude's agree/disagree, and fix
  only what he approves before committing. If he says no, commit.
- `/gemini relay <question>` (or `/gemini <question>`) passes his question to Gemini word for word.
- The Gemini server lives in `tools/gemini-mcp/` (registered in `.mcp.json`) and holds no key: the network
  secret adds it. It refuses `.dev.vars`, `.env` files, key files and anything outside the repository.
