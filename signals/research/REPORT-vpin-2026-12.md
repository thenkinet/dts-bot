# Volume bars + directional VPIN on the archive: first replay (PR #227, 19 Dec 2026)

Shadow research only: nothing here trades or reaches the engine.

## Set-up

| Item | Value |
|---|---|
| Data | Binance BTCUSDT perp aggregated trades, research bucket `dts-research-binance` (research licence only) |
| Days scored | 17: 28 Nov to 17 Dec 2026 (4 and 5 Dec are missing from the archive), 49.9 M trades |
| Warm-up | 1 day before each batch (not scored), so T has 24 h of history |
| Bar size | previous day's volume / 1,440 (≈ 1 bar a minute; ≈ 1,900 a day on average as volume rose) |
| Slow VPIN | 1 bucket = 1 volume bar, n = 50, T percentile over the last 1,440 bars |
| Fast VPIN | 1 bucket = 1/10 bar (≈ 6 s), n = 30, percentile over the last 1,440 buckets (≈ 2.4 h) |
| Markout reference | Binance perp last trade price (the research files hold no mid; bounce ≈ 0.02 bp) |
| Fees | Virtual taker trades pay 4.5 bp (Pro). Maker markouts are shown before fees |
| Settings | White paper defaults, nothing tuned |

## Results against the white paper gates

| # | Test | Gate | Result | Verdict |
|---|---|---|---|---|
| 0 | Volume bars vs 1-min bars | Fatter tails and autocorrelation lower | Excess kurtosis 0.7 vs 26.1; lag-1 autocorrelation 0.01 vs 0.01 | Pass on tails, tie on autocorrelation |
| 1 | Maker markouts, top vs bottom decile of slow T, 1 min | Top ≥ 1 bp worse | −1.12 vs −0.75 bp: 0.37 bp worse. Fast T: no pattern | Fail (holds only on the very busy 3 Dec: 2.6 bp) |
| 4 | T vs plain volume speed | T predicts bad fills better | Fastest-volume decile is the *best* (−0.41 bp); T is a little better than volume | Weak pass |
| 2 | Maker fills against D vs with D (T ≥ p90), 1 min | Against clearly worse | Against −0.83, with −1.43 bp | Fail, reversed |
| 3 | Virtual taker trade in D's direction (T ≥ p90, \|C\| ≥ 0.7) | Positive after fees at 1 s and 1 min | 743 trades: 1 s −3.3 bp (gross +1.2), 1 min −12.6 bp (gross −8.1 ± 1.7) | Fail |
| 3b | Same without the C filter | | 4,142 trades: 1 min −4.8 bp (gross −0.3) | Fail |

## What it says

| Finding | Meaning for the market maker |
|---|---|
| After a strong one-sided push (T high, C near ±1) the price keeps going for about 1 s, then gives back ≈ 8 bp within the minute | The push overshoots and reverts. Following D loses; the mirror (fading it) was positive gross on 12 of the 13 days that had signals |
| Maker fills against the push did better than fills with it | Same story from the maker side: leaning against a consistent push looked right, not leaning with it |
| T alone barely separates good and bad maker fills, except on extreme days | T is not yet a κ input on its own; maybe a "very busy day" switch |
| Volume bars have far thinner tails than 1-min bars | Keep volume bars as the clock for every later study |

## Unverified, and next

| Caveat | Why it matters |
|---|---|
| Virtual signals cluster in episodes (3 Dec alone gave 318 of 743) | The ± error is optimistic; the real sample is smaller |
| The fade idea was found on this sample | It must be tested on unseen days before it counts (the archive holds Jan to Oct 2026) |
| Reference is the last trade, not the mid | Small effect on BTC, but a mid-based check on our own recorded bid/ask (since 9 Dec) is cleaner |

Proposed next test: "fade the push" (ω against D when T ≥ p90 and |C| ≥ 0.7) on Sep to Oct 2026, untouched so far, with the same gates.

How it ran: `signals/research/vpin-study.js` (the same code as `signals/lib/`), streamed day by day from R2 inside Cloudflare's
API sandbox, 3 days per batch; the sums were merged afterwards.
