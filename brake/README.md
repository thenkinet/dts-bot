# dts-brake

The emergency brake: it cancels our orders and closes our position without the engine and without the guard. It can never
open or grow anything. Design: [The guard and the emergency brake](https://claude.ai/artifact/3RyWcgKxXKjhftkcrdKDzr).

**Status: built and tested against a pretend Paradex only.** It has no key, so it reads nothing and sends nothing.

| Asked by | What it does |
| --- | --- |
| `cancel` (the guard, or "Yes, close" before Face ID) | Cancels every bid and ask. The position keeps its stop order |
| `close` (Close everything after Face ID, or the guard at 90% of a loss limit) | Cancels the quotes, closes the position, then cancels the stop. "Closed" after seeing the account empty twice, 3 s apart |
| `look` (once a minute, or the guard) | Reads position, orders, account value, deposits and withdrawals. Places a stop order for a position without a full one for 30 s, seen at least twice |
| `status` | What it saw last, the running job, its last lines |

| File | What |
| --- | --- |
| `src/gate.js` | The only things it can send: a cancel, a reduce-only closing order, a reduce-only stop |
| `src/rules.js` | What it does in each look, and when it is finished |
| `src/brake.js` | Its home: saves the job, goes on after a restart, never gives up |
| `src/index.js` | The door for our own Workers. No public address |
| `test/` | The pretend Paradex and the tests: `npm test` in this folder |

Good to know:
- "Close everything" covers every market of the account, whoever placed the orders.
- An order that survives our cancels for 3 s gets Paradex's "cancel all", which also takes the stops. The stop is then put back.
- While closing doesn't succeed, a position without a full stop for 3 s gets one.
- Checking Face ID is the caller's job. So is alerting: the guard reads `status`. The app's buttons and alerts aren't built yet.
- Once the guard has called, it has to go on calling: after 3 minutes without it, the brake cancels any quote it sees.
- It looks at the whole account. So once it has its key, no exam and no other program may trade on that account.
- Not verified on the real Paradex: that this key can cancel and close what the engine's key opened. The safety exam shows it.
