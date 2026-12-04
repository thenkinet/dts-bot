# dts-desk

The second Worker of the DTS bot: everything **off the trading path** (design: `architecture/dts-worker-split-and-module-review.pdf` in the project files). It never trades and holds no Paradex key.

| Step | What lives here |
|---|---|
| PR #121 | `Recorder`: a 7-day copy of the engine's recording, same keys |
| next | the engine sends each saved minute here too |
| then | dashboard, /replay, /flow, /export and the archive read from here |

Deployed by its own Workers Builds project (root directory `desk`), like `probe/` (dts-probe).
