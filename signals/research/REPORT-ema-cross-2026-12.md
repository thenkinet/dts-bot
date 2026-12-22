# EMA crossover: volume bars vs time bars, and Thierry's hybrid (PR #229, 19 to 21 Dec 2026)

Shadow research only: nothing here trades or reaches the engine. Code: `signals/research/ema-cross-study.js`.

## The idea tested

Thierry (19 Dec): fast EMA on **volume bars**, slow EMA on **time bars**, all other settings equal. Fast crosses above
slow = long, below = short (stop and reverse). Also asked: compare time-bar logic with volume-bar logic; volume bar
size = median volume of the last n time bars; Paradex Retail (zero fee); fills as IOC at the best bid or ask; 100 ms data.

| Family | Fast EMA | Slow EMA |
|---|---|---|
| H (Thierry's) | N volume bars | N time bars (same N) |
| H4 | N volume bars | 4N time bars |
| T | N time bars | 4N time bars |
| V | N volume bars | 4N volume bars |

N = 5, 10, 20, 50, 100. Time bar = 1 minute, only closed bars. Volume bar = median 1-minute volume of the last 60
minutes, refreshed every minute. One crossing = one IOC that reverses the position (one order).

## Two runs

| Run | Data | Step | Fill | Costs |
|---|---|---|---|---|
| A | 60 days, 1 Sep to 30 Oct 2026, Binance perp trades | 1 s | Binance last price 2 s after the signal | none in the numbers; 1.8 bp per side shown separately |
| B | 11 days, 7 to 17 Dec 2026, Binance perp trades + our Paradex Retail book recording | 100 ms | IOC at the Paradex Retail best ask (buy) / bid (sell) 0.5 s after the signal (300 ms speed bump + path) | spread paid in the numbers; fee 0; Retail limits (3/s, 30/min, 500/h, 2,000/day) enforced |

## Results

Run A, before any spread (bp a day; "t" = mean / standard error, |t| < 2 is noise):

| Version | Trades a day | Gross bp/day | Days up (of 60) | t | After 1.8 bp/side |
|---|---|---|---|---|---|
| H-5 (Thierry's) | 696 | −33 | 26 | −1.8 | −2,537 |
| H-20 (Thierry's) | 227 | −13 | 28 | −0.5 | −831 |
| H-100 (Thierry's) | 38 | −32 | 24 | −1.3 | −170 |
| H4-20 | 38 | −18 | 25 | −0.7 | −154 |
| T-20 (time only) | 24 | −41 | 25 | −1.5 | −127 |
| V-20 (volume only) | 40 | −49 | 23 | −2.1 | −194 |
| T-100 | 5 | −21 | 24 | −0.7 | −39 |
| V-100 | 8 | −33 | 23 | −1.3 | −63 |

All 20 versions lost before costs in Sep to Oct.

Run B, real Paradex Retail IOC (bp a day, spread included). Average spread paid at the fill: 4.6 bp (median book
spread 3.6 bp: crossings happen when the book is wider).

| Version | Trades a day | Net bp/day | Before spread (est.) | Days up (of 11) | Day-to-day spread (sd) |
|---|---|---|---|---|---|
| H-5 (Thierry's) | 728 | −3,374 | −2 | 0 | 682 |
| H-20 (Thierry's) | 243 | −1,088 | +36 | 0 | 433 |
| H-100 (Thierry's) | 40 | −205 | −22 | 4 | 513 |
| H4-50 | 12 | +79 | +134 | 6 | 392 |
| T-20 | 23 | −8 | +99 | 6 | 213 |
| T-50 | 8 | +57 | +93 | 7 | 220 |
| V-50 | 13 | +50 | +111 | 6 | 310 |
| T-100 | 4 | +44 | +62 | 6 | 262 |

No version came near the Retail order limits (0 orders held back).

## Verdict

| Question | Answer |
|---|---|
| Thierry's hybrid (same N) | ❌ Fails. The two EMAs follow the same price at the same length, so they sit on top of each other and cross hundreds of times a day. Before costs ≈ 0 or negative; after the Paradex spread it loses 200 to 3,400 bp a day |
| Time bars vs volume bars | No winner. Both lose in Sep to Oct; both are slightly positive at N = 50 to 100 in Dec. The sign changes between periods |
| Slow versions positive in Dec | Not proven: +40 to +80 bp a day against a day-to-day spread of 200 to 400 bp over 11 days (t ≈ 0.5). Sep to Oct showed the opposite sign |
| Cost of each crossing on Paradex Retail | ≈ 4.6 bp (the spread at the moment of the IOC). A strategy needs > 4.6 bp per trade before costs; the best here made ≈ 7 to 12 bp per trade in Dec and lost in Sep to Oct |
| Zero fee helps? | Yes but the spread replaces the fee: 3.6 to 4.6 bp per IOC on the Retail book, about the same as the Pro taker fee (4.5 bp) |

Consistent with the VPIN replay (PR #227): at one to a few minutes, BTC moves tend to revert, so trend-following
crossovers at this speed lose before costs most of the time.

## Caveats (unverified)

| Item | Why it matters |
|---|---|
| Run A used 1 s steps and a 2 s delay, Run B 100 ms and 0.5 s | Run A is gross only; Nov was not run (cost of compute). Can be added |
| IOC assumed always filled at the touch, any size | Fine for small size; the top level holds ~0.05 to 2 BTC |
| Paradex book = our own recording (`book-retail-top15`, receive time); gaps > 60 s fall back to the Binance price | A few minutes a day at most |
| 11 days in Run B | Far too short to call any slow version a winner |

## How it ran

Inside Cloudflare's API sandbox: Binance aggTrades from `dts-research-binance`, the Paradex Retail book from
`dts-archive` (`v1/venue=paradex/market=BTC-USD-PERP/dataset=book-retail-top15`), one warm-up day per batch (not
scored), 1 to 23 days per call (60 s and CPU limits); only small sums came back and were merged locally.

---

## Follow-up: traditional fast/slow pairs (Thierry, 22 Dec 2026; PR #230)

Fast EMA 5 or 15 bars, slow 10, 15 or 60 bars (fast < slow): pairs 5/10, 5/15, 5/60, 15/60. Each pair runs on 1-minute
bars only (T), volume bars only (V, same median sizing) and mixed (H: fast on volume bars, slow on 1-minute bars).
Same set-up as above: Run A = 61 days (1 Sep to 31 Oct), 1 s steps, 2 s delay, before spread; Run B = 11 days
(7 to 17 Dec), 100 ms, IOC at the Paradex Retail touch 0.5 s after the signal (average spread paid 4.5 bp).

| Pair | Bars | A: trades/day | A: gross bp/day | A: days up /61 | B: trades/day | B: net bp/day (IOC) | B: before spread (est.) | B: days up /11 |
|---|---|---|---|---|---|---|---|---|
| 5/10 | 1-min | 132 | −53 | 18 | 137 | −763 | −150 | 0 |
| 5/10 | volume | 208 | −18 | 30 | 200 | −1,233 | −336 | 0 |
| 5/10 | mixed | 331 | −51 | 18 | 326 | −1,676 | −216 | 0 |
| 5/15 | 1-min | 109 | −55 | 18 | 111 | −587 | −90 | 0 |
| 5/15 | volume | 172 | −22 | 29 | 166 | −1,068 | −325 | 0 |
| 5/15 | mixed | 200 | −54 | 22 | 201 | −1,070 | −170 | 0 |
| 5/60 | 1-min | 55 | −42 | 18 | 53 | −178 | +60 | 2 |
| 5/60 | volume | 88 | −26 | 27 | 83 | −505 | −135 | 0 |
| 5/60 | mixed | 68 | −36 | 24 | 65 | −260 | +30 | 1 |
| 15/60 | 1-min | 32 | −40 | 23 | 31 | −110 | +28 | 3 |
| 15/60 | volume | 52 | −34 | 26 | 47 | −299 | −86 | 3 |
| 15/60 | mixed | 50 | −28 | 26 | 50 | −187 | +36 | 3 |

| Finding | |
|---|---|
| Every pair loses | All 12 lose before costs over 61 days, and all 12 lose after the Paradex spread over 11 days (best: 15/60 on 1-min bars, −110 bp a day) |
| Fewer trades help but not enough | 15/60 trades ~30 to 50 times a day: the spread alone costs ~140 to 230 bp a day, more than any version made before costs |
| 1-min vs volume bars | Volume bars lose less before costs in Sep to Oct (−18 to −34 vs −40 to −55 bp a day) but trade ~1.5× more, so they lose more after the spread |
| Order limits | Never reached (0 held back) |

Same reading as before: at these speeds (minutes), BTC on Binance mean-reverts more often than it trends, so a
trend-following crossover pays the spread and loses the move.

### Same number of bars: volume bars sized on the mean (Thierry, 22 Dec 2026)

The median of one-minute volume sits well below the mean (volume is skewed), so median-sized volume bars come about
1.7 times as often as 1-minute bars. Sizing them on the mean of the last 60 one-minute volumes gives about the same count
(`sizing: 'mean'`).

| Clock | Bars per day, Sep to Oct | Bars per day, 7 to 17 Dec |
|---|---|---|
| 1-minute bars | 1,440 | 1,440 |
| Volume bars, median size (earlier runs) | 2,507 (1.74×) | not counted |
| Volume bars, mean size | 1,568 (1.09×) | 1,541 (1.07×) |

Same runs as above with volume bars on the mean clock (1-minute rows unchanged):

| Pair | Bars | A: trades/day | A: gross bp/day | A: days up /61 | B: trades/day | B: net bp/day (IOC) | B: days up /11 |
|---|---|---|---|---|---|---|---|
| 5/10 | 1-min | 132 | −53 | 18 | 137 | −763 | 0 |
| 5/10 | volume (mean) | 133 | −43 | 23 | 140 | −935 | 0 |
| 5/10 | mixed (mean) | 368 | −43 | 19 | 361 | −1,837 | 0 |
| 5/15 | 1-min | 109 | −55 | 18 | 111 | −587 | 0 |
| 5/15 | volume (mean) | 110 | −48 | 22 | 120 | −845 | 0 |
| 5/15 | mixed (mean) | 216 | −49 | 18 | 210 | −1,095 | 0 |
| 5/60 | 1-min | 55 | −42 | 18 | 53 | −178 | 2 |
| 5/60 | volume (mean) | 57 | −37 | 23 | 57 | −341 | 2 |
| 5/60 | mixed (mean) | 59 | −26 | 24 | 55 | −223 | 2 |
| 15/60 | 1-min | 32 | −40 | 23 | 31 | −110 | 3 |
| 15/60 | volume (mean) | 33 | −35 | 26 | 33 | −155 | 4 |
| 15/60 | mixed (mean) | 48 | −18 | 25 | 45 | −188 | 0 |

With equal bar counts, the volume and 1-minute versions trade about as often. Volume bars lose a little less before
costs in Sep to Oct (5 to 10 bp a day better), but they lose more in December with the real Paradex fills. Every
version still loses. The verdict stands: this does not trade on its own.
