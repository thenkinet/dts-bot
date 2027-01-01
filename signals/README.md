# dts-signals

The signals room of the DTS bot (design: `architecture/dts-signals-inside-our-system.pdf` in the project files).
Signals are computed here from our own data, beside the engine, never inside it. It never trades and holds no Paradex key.

| Step | What |
|---|---|
| PR #210 (step 1) | Listening only: Binance perp (relay tap, 250 ms bundles), Binance spot, Hyperliquid, Paradex. Measures messages, delays, CPU and cost. Sends nothing. |
| PR #211 | Placed in Tokyo (NRT) like the engine: the first of `room~1..6` that lands there, chosen once (`lookups/signals/slot.json`); the first room (Osaka) is retired. |
| PR #227 (step 2, part 1) | Signal maths in `signals/lib/` (volume bars, directional VPIN, percentiles, markouts) and a replay study in `signals/research/` with its first report. Not wired into the room yet. |
| PR #229 | Research: EMA crossovers on volume bars vs time bars (Thierry's hybrid), Paradex Retail IOC replay. Report `research/REPORT-ema-cross-2026-12.md`. Verdict: fails |
| PR #230 | Research: classic fast/slow EMA pairs (5/10, 5/15, 5/60, 15/60) on 1-min, volume and mixed bars; Sep–Oct + Dec Paradex Retail IOC replay. Section added to `research/REPORT-ema-cross-2026-12.md`. Verdict: fails |
| step 2, part 2 | First signal in shadow inside the room |
| step 3 | The engine reads contract v2 from here, paper slots only |

Folders: `src/` = the room shell (DTS Execution). `lib/` and `strategies/` (from step 2) = signal maths and rules (DTS Signals).
**Paused since PR #242** (Thierry, 1 January 2027), until real signals are ready: it only listened, and being awake day and night used most of Cloudflare's free running time. To start it again: `ROOM = "on"` in `signals/wrangler.toml`.
Status while it runs: `lookups/signals/latest.txt` in the `dts-archive` bucket, every minute. While paused, that file keeps its last text.
Deployed by its own Workers Builds project (root directory `signals`).
