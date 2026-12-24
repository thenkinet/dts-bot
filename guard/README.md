# dts-guard

Says every second whether the engine may trade: Pause and Resume, loss limits and watchdog. It holds no key and sends no
order. When something has to be cancelled or closed, it asks the [brake](../brake/README.md).
Design: [The guard and the emergency brake](https://claude.ai/artifact/3RyWcgKxXKjhftkcrdKDzr).

**Status: built, and tested with a pretend engine, the real brake code and a pretend Paradex.** `GUARD_MODE = "paper"`: it
then never calls the brake. The Rust engine doesn't ask it yet.

| File | What |
| --- | --- |
| `src/limits.js` | The loss limits, locked: 3% a day and at most $10, 6% in total |
| `src/rules.js` | Everything it decides, without a clock or a network |
| `src/guard.js` | Its home: saves its memory, plans its alarms, calls the brake |
| `src/index.js` | The door for our own Workers. No public address |
| `test/` | A small world on a pretend clock: `npm test` in this folder |

## The engine's question, `ask`, every second

| Field | Meaning |
| --- | --- |
| `run` | A new name for each start of the engine |
| `n` | Counts the questions of this run: 1, 2, 3 |
| `mode` | `paper` or `live`; must be the guard's own |
| `market`, `position` | Position as text: `"-0.001"` |
| `exposureUsd` | Position in dollars |
| `quotes`, `strangers` | How many bids and asks are open; how many orders it doesn't know |
| `value`, `result` | Its own count, in dollars: account value, and result since its start. `null` if unknown |
| `halt` | `null`, or `{ n, why }` when it stopped itself; `n` goes up with each halt |
| `leaving` | `true` in its last question, after it cancelled its quotes |

## The answer

| Field | What the engine does with it |
| --- | --- |
| `ok`, `forMs` | It may trade for this long, **counted from the moment it sent the question**. On a no: pull the quotes at once |
| `n` | The question it answers. Older answers are ignored |
| `level` | `normal`, `smaller` (half size, wider), `closing` (only orders that shrink the position) or `stopped` |
| `lift` | It may lift its own halts up to this number |
| `flat` | Everything has to be closed. On paper the engine does that itself |
| `stops` | Account values at which the levels start; compared at every step |
| `why` | The reasons, in words |

Without an answer, the engine pulls its quotes after 10 s. Closing and stop orders never need a permission.

## Good to know

- Reasons for a pause: `you`, `restart`, `silence`, `halt`, `limit`, `difference`, `money`, `brake`. `brake` ends by itself, and `money` too once Paradex lists the transfer. The others wait for Resume.
- `money`: the account jumped and nothing explains it. `settle('moved')` or `settle('loss')` is Thierry's answer.
- Checking Face ID for Resume and `settle` is the caller's job. So is sending the alerts: they are in `status().events`. Neither is built yet.
- An engine on AWS needs a door with an address and a secret. That door isn't built yet.
- Not verified: the real list of transfers on Paradex, and the cost on Cloudflare.
