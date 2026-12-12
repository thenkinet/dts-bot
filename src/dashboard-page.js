// dashboard-page.js: the trade dashboard page (PR #63; timeframes and UTC+1 in PR #65; paper orders, the Tuning
// screen and a 1 s refresh in PR #66; tidied in PR #77), a Telegram Mini App served at /app. READ-ONLY.
// The page holds no data and no secret: it asks /app/data with Telegram's signed launch data, which only the
// owner's Telegram account can produce. It has no button that trades.
// PR #78: Thierry is colour-blind: never red and green together. Blue = buy / up / good, red = sell / down / bad;
// other series in gold and purple.
// PR #94: a switch between the two paper books, "Pro only" and "Pro + RPI" (RPI orders in the Retail book too):
// every tab, live push included, shows the book picked. PR #100: a third, "No hanging exit" (Pro only, no exit order).
// PR #107: a fourth, "Pro + RPI, no hanging exit".
// Scripts: Telegram's own Mini App script, and Lightweight Charts 4.2.0 (pinned) from unpkg.
// PR #109: the same page is the DTS app's home (home-screen icon, passkey sign-in at /m). Opened from the icon
// (standalone), Telegram's script is not loaded and /app/data is asked with the app's sign-in cookie instead.
import { SLOT_VIEWS } from './dashboard.js';

// PR #157: the strategy slots' buttons (qmm first: Thierry's), hidden until the engine says the slot runs.
const SLOT_ORDER = ['qmm', ...SLOT_VIEWS.filter((id) => id !== 'qmm')];
const SLOT_BUTTONS = SLOT_ORDER.map((id) => `<button data-book="${id}" class="hidden">${id}</button>`).join('');
const SLOT_LIST = JSON.stringify(SLOT_ORDER);
export const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>DTS dashboard</title>
<link rel="manifest" href="/m/manifest.webmanifest">
<link rel="apple-touch-icon" href="/m/icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="DTS">
<script>
// PR #109: Telegram's script only outside the home-screen app (in Telegram, as before).
if (!(window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true)) document.write('<script src="https://telegram.org/js/telegram-web-app.js"><\/script>');
</script>
<script src="https://unpkg.com/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js"></script>
<style>
:root{color-scheme:light;--bg:#ffffff;--card:#f5f5f4;--text:#191919;--muted:#666666;--grid:#ececec;--line:#d6d6d6;
  --book:#9a9a9a;--fair:#1f6fd1;--perp:#b07d00;--paper:#7b3fd6;--buy:#1f6fd1;--sell:#d63a3a;--ok:#1f6fd1;--bad:#d63a3a;
  --s1:#1f6fd1;--s2:#b07d00;--s3:#7b3fd6;--fast:#b07d00}
:root[data-theme="dark"]{color-scheme:dark;--bg:#191919;--card:#242424;--text:#efefef;--muted:#9c9c9c;--grid:#2b2b2b;--line:#3a3a3a;
  --book:#7d7d7d;--fair:#4a95f0;--perp:#d9a520;--paper:#a77bf3;--buy:#4a95f0;--sell:#ef6464;--ok:#4a95f0;--bad:#ef6464;
  --s1:#4a95f0;--s2:#d9a520;--s3:#a77bf3;--fast:#d9a520}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:10px 16px 24px}
.bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:8px}
.bar button{font:inherit;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
.bar button.on{background:var(--text);color:var(--bg);border-color:var(--text)}
.bar button:disabled{opacity:.4}
.bar .sp{flex:1}
.when{color:var(--muted);font-size:12px}
#same{margin-left:auto;border-style:dashed}
#same.on{border-style:solid}
#bookNote:empty{display:none}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:var(--muted);margin:2px 0 6px}
.legend span{display:inline-flex;align-items:center;gap:5px}
.sw{display:inline-block;width:16px;height:0;border-top:2px solid}
.sw.dash{border-top-style:dashed}
#chart{height:58vh;min-height:300px;position:relative}
#hover{position:absolute;left:8px;top:6px;z-index:3;font-size:12px;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:4px 8px;pointer-events:none;display:none;max-width:calc(100% - 70px)}
.ok{color:var(--ok)}.bad{color:var(--bad)}
.tabs{display:flex;gap:6px;margin-bottom:8px}
.tabs button{font:inherit;font-weight:600;padding:6px 11px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
.tabs button.on{background:var(--text);color:var(--bg);border-color:var(--text)}
.tabs a{font-weight:600;padding:6px 11px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);text-decoration:none}
#ov,#mov,#pov{position:absolute;left:0;top:0;z-index:2;pointer-events:none}
.hidden{display:none!important}
h3{font-size:14px;margin:14px 0 4px}
.sub{color:var(--muted);font-size:12px;margin:0 0 4px}
.small{height:220px;position:relative}
.hist{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.hist svg{width:100%;height:150px;display:block}
.hist .cap{font-size:12px;color:var(--muted)}
svg.curve{width:100%;height:260px;display:block;margin-bottom:6px}
.fqhead{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13px;margin:2px 0 6px}
.fqhead b{font-size:16px;font-variant-numeric:tabular-nums}
#fqChart{height:260px}
@media (max-width:560px){#curveTbl{font-size:11px}#curveTbl th,#curveTbl td{padding:4px 2px}}
table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:4px 6px;text-align:right;border-bottom:1px solid var(--grid);white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{color:var(--muted);font-weight:500}
.tblwrap{overflow-x:auto;background:var(--card);border-radius:10px;padding:4px 6px}
#top .kpis{display:grid;grid-template-columns:repeat(6,1fr);gap:6px;margin:6px 0}
.kpi{background:var(--card);border-radius:10px;padding:6px 8px;min-width:0}
.kpi .k{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kpi .v{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.kpi .v small{font-size:12px;font-weight:600;color:var(--muted)}
@media (max-width:560px){#top .kpis{grid-template-columns:repeat(3,1fr)}}
.status{font-size:12px;color:var(--muted);margin:2px 0 8px}
.big{height:52vh;min-height:280px;position:relative}
.mid{height:20vh;min-height:130px;position:relative}
.empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px;z-index:3;pointer-events:none}
.empty:empty{display:none}
#mnote.flat{inset:auto;left:8px;top:6px;justify-content:flex-start;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:2px 8px;font-weight:600;color:var(--text)}
table.kv td:last-child{text-align:right;font-weight:600;white-space:normal}
.help p{font-size:13px;line-height:1.5;margin:4px 0 10px}
#msg{padding:24px 0;text-align:center;color:var(--muted)}
#msg:empty{display:none}
</style>
</head><body>
<div class="wrap">
  <div class="tabs" id="tabs"><button data-tab="chart" class="on">Chart</button><button data-tab="mon">Monitor</button><button data-tab="tune">Stats</button><a id="toM" href="/m#cmd" style="display:none">Commands</a><button data-tab="help">Help</button></div>
  <div class="bar" id="books"><button data-book="pro" class="on">Pro only</button><button data-book="rpi">Pro + RPI</button><button data-book="nohang">No hanging exit</button><button data-book="rpinohang">Pro + RPI, no hanging exit</button><button id="same" class="on" title="Cut every book to start when the youngest one started">Same start</button></div>
  <div class="bar hidden" id="slotBar">${SLOT_BUTTONS}</div>
  <div class="when" id="bookNote"></div>
  <div id="top">
    <div class="bar" id="tfs">
      <button data-tf="100ms">100ms</button><button data-tf="1s">1s</button><button data-tf="1m" class="on">1m</button><button data-tf="15m">15m</button><button data-tf="1h">1H</button>
      <span class="sp"></span>
      <button id="back" title="Earlier">◀</button><button id="fwd" title="Later">▶</button>
    </div>
    <div class="when"><span id="when"></span> <span id="push"></span> <span id="status"></span></div>
    <div class="kpis" id="kpis"></div>
  </div>
  <div id="chartView">
    <div class="legend">
      <span><i class="sw" style="border-color:var(--buy);border-top-width:4px"></i><i class="sw" style="border-color:var(--sell);border-top-width:4px;margin-left:-4px"></i>fair price</span>
      <span><i class="sw" style="border-color:var(--perp)"></i>Binance perp</span>
      <span><i class="sw dash" style="border-color:var(--paper)"></i>paper quotes</span>
      <span style="color:var(--buy)">▲ buy</span><span style="color:var(--sell)">▼ sell</span><span>● exit</span>
      <span id="odetail"><span style="color:var(--fast)">× fast cancel</span></span><span id="onote"></span>
    </div>
    <div id="chart"><canvas id="ov"></canvas><div id="hover"></div></div>
  </div>
  <div id="monView" class="hidden">
    <div id="monPrice" class="big"><canvas id="mov"></canvas></div>
    <div id="monPos" class="mid"><canvas id="pov"></canvas><div class="empty" id="mnote"></div></div>
    <div class="legend">
      <span><i class="sw" style="border-color:var(--buy);border-top-width:4px"></i><i class="sw" style="border-color:var(--sell);border-top-width:4px;margin-left:-4px"></i>last price</span>
      <span><i class="sw" style="border-color:var(--buy)"></i>bid</span><span><i class="sw" style="border-color:var(--sell)"></i>ask</span>
      <span><i class="sw dash" style="border-color:var(--text)"></i>entry</span>
      <span><i class="sw" style="border-color:var(--buy);border-top-width:3px"></i>exit of a long</span><span><i class="sw" style="border-color:var(--sell);border-top-width:3px"></i>exit of a short</span>
      <span><b style="color:var(--sell)">×</b><b style="color:var(--buy)">×</b> exit hit</span>
      <span><b style="color:var(--buy)">•</b><b style="color:var(--sell)">•</b> paper orders (1m)</span>
      <span><b style="color:var(--buy);font-size:17px;line-height:1">●</b><b style="color:var(--sell);font-size:17px;line-height:1">●</b> resting now (live)</span>
      <span>below: distance to the exit, % (<b style="color:var(--buy)">long +</b> · <b style="color:var(--sell)">short −</b> · flat = 0)</span>
      <span><i class="sw" style="border-color:var(--buy);border-top-style:dashed"></i><i class="sw" style="border-color:var(--sell);border-top-style:dashed;margin-left:-4px"></i>martingale: drawdown trigger (level) and 30 min timer (vertical)</span>
    </div>
  </div>
  <div id="tuneView" class="hidden">
    <h3>Risk</h3>
    <div class="tblwrap"><table id="risk" class="kv"></table></div>
    <h3>PnL, $</h3>
    <div class="legend">
      <span><i class="sw" style="border-color:var(--text);border-top-width:3px"></i>total</span>
      <span><i class="sw" style="border-color:var(--s1)"></i>spread</span>
      <span><i class="sw" style="border-color:var(--s2)"></i>inventory</span>
      <span><i class="sw" style="border-color:var(--s3)"></i>fees</span>
    </div>
    <div class="small" id="pnlChart"></div>
    <h3>Fill quality over time, bp</h3>
    <div class="fqhead" id="fqhead"></div>
    <p class="sub" id="fqcap"></p>
    <div class="small" id="fqChart"><div class="empty" id="fqnote"></div></div>
    <h3>Position, BTC</h3>
    <div class="small" id="posChart"></div>
    <h3>Fill quality, bp: the markout curve</h3>
    <div class="legend">
      <span><i class="sw" style="border-color:var(--text);border-top-width:3px"></i>all fills</span>
      <span><i class="sw" style="border-color:var(--buy)"></i>buys</span>
      <span><i class="sw dash" style="border-color:var(--sell)"></i>sells</span>
    </div>
    <svg id="curve" class="curve"></svg>
    <div class="tblwrap"><table id="curveTbl"></table></div>
    <div class="hist"><div><div class="cap" id="h1cap"></div><svg id="h1"></svg></div><div><div class="cap" id="h10cap"></div><svg id="h10"></svg></div></div>
    <h3>Orders in this window</h3>
    <div class="tblwrap"><table id="ordersTbl" class="kv"></table></div>
    <h3>Per hour</h3>
    <div class="tblwrap"><table id="acts"></table></div>
    <h3>Quoting now</h3>
    <div class="tblwrap"><table id="settings" class="kv"></table></div>
    <h3>Since the engine restarted <span class="when" id="since"></span></h3>
    <div class="tblwrap"><table id="counters" class="kv"></table></div>
  </div>
  <div id="helpView" class="hidden help">
    <h3>Every tab</h3>
    <p><b>Pro only / Pro + RPI / No hanging exit / Pro + RPI, no hanging exit</b> (top switch): four paper books run side by side, live, each with its own position, PnL, exits and martingale. <b>Pro only</b> = today's quoting on the Pro (API) book. <b>Pro + RPI</b> = the same, but half of each side's volume rests as RPI orders in the Retail book (the app's book), which only Retail takers can hit. Both share one MAX_POSITION. Fill rules: a Pro order fills when a trade prints at or through its price, or when the Pro best price reaches it; an RPI order fills only when a trade marked RPI goes THROUGH its price (never when the Retail best price merely crosses it: that book can cross with no trade). RPI fee 0.5 bp is an assumption (unverified with Paradex). Every tab shows the book picked; Pro + RPI is recorded from PR #94 on (its candles before that come from Pro only, without quotes or fills). <b>No hanging exit</b> = Pro only quoting with no exit order at average entry + 6 bp: a position closes only when the skewed ladder gets filled on the other side (martingale and the last resort as in the other books; the last resort walks the ladder's no-loss limit). Compare it with Pro only on PnL and the 1 min markout (Stats). Recorded from PR #100 on. <b>Pro + RPI, no hanging exit</b> = the Pro + RPI book with no exit order either (both ladders close the position); compare it with Pro + RPI. Recorded from PR #107 on.</p>
    <p>One timeframe and one window for all tabs: 100ms shows the last 15 min, 1s the last hour, 1m the last 12 h, 15m and 1H the last 7 days; ◀ ▶ move the window. 100ms and 1s bars come from the 100 ms recording (live, the newest bars come from the 4-a-second push, so on 100ms about every second or third bar appears until you reopen or move the window). Times are UTC+1. Read-only: everything is paper trading, nothing on this page reaches Paradex.</p>
    <p><b>DTS app</b> (PR #109): this dashboard also opens from a DTS icon on your iPhone home screen, without Telegram. Signed in for 30 days; the bot's commands, alerts, the inbox and passkeys are on the <b>Commands</b> tab (top right, in the DTS app only). A new device: <b>Add a device</b> in the app. Since PR #197 the app is the only channel: Telegram is a silent emergency backup that speaks only if the app cannot reach you.</p>
    <p><b>qmm, fsq, pfa …</b> (second row): the strategy slots (paper only), one button per slot running. Chart and Stats show that slot's quotes, fills, orders, position, PnL and fill quality, by the same rules as the books; no Monitor (no hanging exit). Recorded from PR #157 on. The full text: Commands › Strategies.</p>
    <p><b>Same start</b> (on by default): every book is counted from when the youngest book started, so switching books compares the same time. The line under the timeframes starts there. Off = each book from its own start.</p>
    <p><b>Top numbers</b> (for the window shown): <b>PnL</b> after fees. <b>Max drawdown</b>: the largest fall of the PnL from its best point. <b>Fees</b>: the trading fees paid in the window (fees are already taken out of the PnL), and their share of the gross profit (PnL before fees), shown when that is positive; + = a rebate received. <b>Margin</b> = the real Paradex account value at the start of the window (– if not read). <b>Daily profit</b>: the PnL per 24 h, averaged over the window, in $ and in % of the margin. <b>Daily volume</b>: the paper volume per 24 h (every fill, both sides), in $ and × the margin. <b>Max leverage</b>: the risk taken for them = the largest paper position value ÷ the margin, and that largest position in $ (see Risk). Both need about 1 h of window, so not on 100ms. Indicative only: a paper order counts as filled only when a trade or the best opposite price goes strictly through its price (one tick past it, never just at it; since PR #165). Both follow the Pro only / Pro + RPI switch. The live position is in Stats.</p>
    <p><b>The line under the timeframes</b>: the window (UTC+1), live or not, the bot paused or running, and only when something is wrong: paper quoting blocked, a stale price feed, Paradex not ok.</p>
    <h3>Chart</h3>
    <p>Candles = our fair price (VAMP on the Paradex book), blue up, red down. Gold = Binance perp. Purple dashed = our nearest paper bid and ask. ▲▼ = paper fills (a number = several in the bar), ● = an exit filled. On 1m, thin bars = each paper order while it rests (thicker = bigger, dashed = exit); zoom in to about 40 minutes to see each one clearly, with × at a fast cancel.</p>
    <h3>Monitor</h3>
    <p>Candles = the Paradex last trade price, blue up, red down. Blue = Paradex Pro best bid, red = best ask, at each bar's close. Dashed = our average entry (the position's price). The thick line = our exit, coloured by the position: blue = we are long, red = we are short. × = an exit hit, at its price inside its bar (same colours: blue = a long closed, red = a short closed). On 1m, dots = each paper order where and when it was placed (bids blue, asks red; small, medium, large = its size against the largest order in view; hollow = the exit; strong = still resting), so you can see how often the quotes refresh; the newest 2 hours of the view. Big dots at the right edge = the paper orders resting NOW, updated 4 times a second: one appears when an order is placed and goes when it is cancelled or filled (small, medium, large = its size; hollow = the exit). The % chart below: how far the exit is from the Pro best price that would hit it (a long's exit from the best bid, a short's from the best ask; 4 updates a second), signed by the position: long = blue, above 0; short = red, below 0. The further from 0, the further the exit; crossing 0 = the exit is reached. Flat = a grey line at 0, going on to the right in real time. In the two <b>no hanging exit</b> books there is no exit order: the % is measured the same way to our nearest ladder order on the closing side (a long's nearest ask, a short's nearest bid), and the dashed entry line still shows. Dashed on the % chart = the martingale's triggers, coloured by the position: the level = the % where the price is 15 bp against the average entry (about 0.21% for an exit at entry + 6 bp; 30 bp for a 2nd level), so the scale always shows it; the vertical line = when the position has been open 30 min (it then fires only if the price is against the entry). Until then a note says how many minutes are left. Whichever comes first starts the martingale (at most one try every 2 min). Live: 4 updates a second, like the Chart. Zoom and scroll move both charts. The exit is recorded from PR #77 on; last trade candles for older days fill in a few hours after the update.</p>
    <h3>Stats</h3>
    <p><b>PnL</b> from the start of the window: total = spread + inventory − fees. Spread: each fill's distance to our centre price × size. Inventory: what holding the position won or lost. <b>Position</b> each minute; dashed = MAX_POSITION either way. <b>Fill quality</b> (the markout, how market makers judge their fills): for each fill, the gap in bp between our fill price and the fair price a moment later, + = good for us. Fair price = our centre at the fill, moved with the Binance perp (the same reference in /replay and in both books). "fill" = the spread captured at the fill; then 1 s, 5 s, 10 s, 30 s, 1 min, 5 min later. A healthy curve starts above 0 and stays there; a curve that falls below 0 means fast traders pick us off. <b>Fill quality over time</b>: the 1 min markout, average of the last 20 fills at each moment (blue above 0, red below; it starts once 10 fills are measured). The dashed line and "All ... fills" = every fill in the window, the table's "All" row; "Last 20" in the table = the line's last value. The scale fits the line, not one early spike. PnL can rise from luck or volume while this line falls: judge a change by this line and the curve at 30 s to 1 min, not by PnL alone. Each fill is measured 5 min after it, so the newest fills appear 5 min late, and a restart drops the fills still being measured. The table splits buys and sells, and in the Pro + RPI book Pro orders and RPI orders. It also splits fills by what made them (from PR #204): <b>Trade-backed</b> = a real Paradex trade went through our price (every RPI fill is one, since only a Retail taker can reach an RPI order); <b>Book move only</b> = Paradex's API (Pro) book crossed our price with no trade printing; <b>… our cancel on its way</b> = the book-move fills that came while our cancel was already sent. Book-move fills are the weakest evidence: on the real exchange the order moving onto our price is often refused instead. If they score clearly worse than trade-backed fills, the paper PnL is too rosy. Fills saved before PR #204 count in All but in neither split. Histograms: the 1 s and 1 min markouts, one bar per bp (fills before PR #99 used our centre price at 1 s). <b>Orders in this window</b>: paper orders placed, fills, and orders cancelled, split by why: new cycle (a re-quote replaced it, or an exit was tidied), toxic flow (fast cancel or flow alarm), gate (Paradex or Binance stale, or a crossed book). Whether those cancels paid off: /replay, "Cancel check". <b>Per hour</b>: fills, fast cancels, % of the time quoting, quoted spread (nearest bid to nearest ask), the 1 min markout, PnL and the largest position (newest 24 hours of the window).</p>
    <p><b>Risk</b>: the real Paradex account, read once a minute (read-only): <b>equity</b> (account value), <b>margin used</b> by open positions and orders (and % of equity), the same at the <b>start</b> of the window, and <b>free margin</b>. <b>Leverage</b> = the paper position's value (BTC × price) ÷ equity, average and maximum over the window. <b>Max position</b>: the cap, in BTC, $ and leverage. <b>Daily loss limit</b> (MAX_DAILY_LOSS): the real account may lose this much from 00:00 UTC (01:00 UTC+1) before the bot halts; "today" = the loss so far. <b>Drawdown limit from start</b>: not in the engine yet. <b>Worst day / today drawdown</b>: the largest fall of the paper PnL inside one UTC day; the worst day needs a full day in the window. While the bot is paused the account is flat, so margin used stays near 0. The account is recorded from PR #81 on.</p>
    <p><b>Quoting now</b>: width = bp from our centre to the nearest level each side; κ = concentration (high = bunched near the centre); skew +1 = buy side favoured, −1 = sell side; fill rate vs its target moves κ and the width. <b>Since the engine restarted</b>: these counters restart with each deploy (orders placed and how they ended, positions closed and how long they stayed open, average lots per level vs the beta profile when flat).</p>
    <p>History: 7 days are kept. Paper orders and the Stats numbers are recorded from PR #66 on.</p>
  </div>
  <div id="msg"></div>
</div>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = tg ? tg.initData : '';
  if (tg) { try { tg.ready(); tg.expand(); } catch (e) {} }
  var dark = tg ? tg.colorScheme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  var css = getComputedStyle(document.documentElement);
  var C = function (n) { return css.getPropertyValue('--' + n).trim(); };
  var $ = function (id) { return document.getElementById(id); };
  var msg = function (t) { $('msg').textContent = t || ''; };
  // PR #109: no Telegram launch data = the DTS app: /app/data uses the passkey sign-in cookie; not signed in -> /m.
  var inApp = !initData;
  // PR #112: in the DTS app, one tap to its own page (PR #113: commands; alerts on/off, test alert, inbox, passkeys).
  if (inApp) $('toM').style.display = '';
  if (!window.LightweightCharts) { msg('The chart library did not load. Check the connection and reopen.'); return; }

  // Every time on this page is UTC+1 (Thierry's rule). The chart library draws UTC, so times are shifted by 1 h.
  var TZ = 3600;
  // PR #153: the chart library counts time in whole seconds. For 100ms bars one chart "second" stands for 100 ms
  // (K = 100), and the time labels are written by our own formatters, so they still show the real time.
  var K = 1000;
  var toChart = function (ms) { return Math.floor(ms / K) + TZ * 1000 / K; };
  var fromChart = function (t) { return (t - TZ * 1000 / K) * K; };
  var BAR = { '100ms': 100, '1s': 1000, '1m': 60000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1D': 86400000 };
  // PR #153: 100ms shows 15 min, 1s shows 1 h (more would be too many bars to read and send); the others as before.
  var WINDOW = { '100ms': 15 * 60000, '1s': 3600000, '1m': 12 * 3600000, '15m': 7 * 86400000, '1h': 7 * 86400000, '4h': 7 * 86400000, '1D': 8 * 86400000 };
  var fine = function () { return !!state && BAR[state.tf] < 60000; };
  function clock(ms, tenths) {
    var d = new Date(ms + TZ * 1000), p = function (x) { return (x < 10 ? '0' : '') + x; };
    return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()) + (tenths ? '.' + Math.floor(d.getUTCMilliseconds() / 100) : '');
  }
  var timeOpts = {
    localization: { timeFormatter: function (t) { var ms = fromChart(t); return fine() ? clock(ms, K < 1000) : fmt(ms); } },
    timeScale: { tickMarkFormatter: function (t) { if (!fine()) return null; var ms = fromChart(t); return clock(ms, K < 1000 && ms % 1000 !== 0); } },
  };
  var allCharts = [];
  function setScale() { K = state.tf === '100ms' ? 100 : 1000; allCharts.forEach(function (c) { c.applyOptions(timeOpts); }); }
  var chart = LightweightCharts.createChart($('chart'), {
    autoSize: true,
    layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
    grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
    rightPriceScale: { borderColor: C('line') },
    timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false, rightOffset: 3 },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { priceFormatter: function (p) { return p.toFixed(1); } },
  });
  allCharts.push(chart); chart.applyOptions(timeOpts);
  var line = function (color, width, style, title) {
    return chart.addLineSeries({ color: color, lineWidth: width, lineStyle: style || 0, priceLineVisible: false, lastValueVisible: !!title, title: title || '', crosshairMarkerVisible: false });
  };
  // PR #80: the Paradex best bid/ask lines left the Chart (the thin Pro book makes them jump); they are on the Monitor.
  var S = {
    qBid: line(C('paper'), 2, 2), qAsk: line(C('paper'), 2, 2),
    perp: line(C('perp'), 2, 0, 'perp'),
    fair: chart.addCandlestickSeries({ upColor: C('buy'), downColor: C('sell'), borderVisible: false, wickUpColor: C('buy'), wickDownColor: C('sell'), title: 'fair', priceLineVisible: false }),
  };
  var lines = ['perp', 'qBid', 'qAsk'];
  var DKEYS = ['o', 'h', 'l', 'c', 'bid', 'ask', 'perp', 'qBid', 'qAsk', 'pos', 'exit', 'entry', 'lo', 'lh', 'll', 'lc', 'xpos', 'xpx'];   // every per-bar column

  var state = { tf: '1m', live: true, to: null, data: null, busy: false, paused: null, polls: 0, L: null, book: 'pro', same: true, cut: null };
  var BOOK_LABEL = { pro: 'Pro only', rpi: 'Pro + RPI', nohang: 'No hanging exit', rpinohang: 'Pro + RPI, no hanging exit' };
  // PR #157 (Thierry): the strategy slots (qmm ...) can be picked like a book; Chart and Stats only (no hanging exit to monitor).
  var SLOTS = ${SLOT_LIST};
  SLOTS.forEach(function (id) { BOOK_LABEL[id] = id; });
  function isSlot(b) { return SLOTS.indexOf(b) >= 0; }
  try { var sb = localStorage.getItem('dts.book'); if (BOOK_LABEL[sb]) state.book = sb; } catch (e) {}
  // PR #103 (Thierry): "Same start" (on by default): every tab of every book starts when the youngest book started,
  // so switching books compares the same time range. Off = each book from its own start, as before.
  try { if (localStorage.getItem('dts.same') === '0') state.same = false; } catch (e) {}

  function api(params) {
    if (state.book !== 'pro') params.book = state.book;   // PR #94: the Pro + RPI paper book; PR #100: No hanging exit
    if (state.same) params.same = 1;   // PR #103: same start for all books
    var bk = state.book, sm = state.same;   // an answer for the other book (switched meanwhile) is dropped
    var q = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    return fetch('/app/data?' + q, { headers: inApp ? {} : { 'x-telegram-init-data': initData }, cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (j) { if (r.status === 401 && j.signin) { location.replace('/m?from=app'); var s = new Error('sign in'); s.stale = true; throw s; } if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); if (bk !== state.book || sm !== state.same) { var x = new Error('book switched'); x.stale = true; throw x; } return j; }); });
  }

  function candle(d, i) {
    var t = toChart(d.t[i]);
    return d.c[i] == null ? { time: t } : { time: t, open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i] };
  }
  function pt(d, n, i) { var t = toChart(d.t[i]); return d[n][i] == null ? { time: t } : { time: t, value: d[n][i] }; }
  // One marker per bar and kind (buy, sell, exit); the count when there is more than one.
  function markers(d) {
    var g = {};
    (d.fills || []).forEach(function (f) {
      var buy = f[1] > 0, exit = f[4] === 1, b = Math.floor((f[0] + TZ * 1000) / d.bar) * d.bar - TZ * 1000;
      var k = b + (exit ? 'x' : '') + (buy ? 'b' : 's');
      if (!g[k]) g[k] = { b: b, buy: buy, exit: exit, n: 0, px: f[2] };
      g[k].n++;
    });
    var m = Object.keys(g).map(function (k) {
      var x = g[k];
      return { time: toChart(x.b), position: x.buy ? 'belowBar' : 'aboveBar', color: x.buy ? C('buy') : C('sell'),
        shape: x.exit ? 'circle' : (x.buy ? 'arrowUp' : 'arrowDown'), size: 1,
        // On 1m the order layer draws each fill at its price: the arrows carry no text there.
        text: x.n > 1 ? String(x.n) : d.bar === 60000 ? '' : (x.buy ? 'B ' : 'S ') + x.px.toFixed(1) };
    });
    m.sort(function (a, b) { return a.time - b.time; });
    return m;
  }

  function draw(d) {
    state.data = d;
    var c = [], L = {};
    lines.forEach(function (n) { L[n] = []; });
    for (var i = 0; i < d.t.length; i++) { c.push(candle(d, i)); lines.forEach(function (n) { L[n].push(pt(d, n, i)); }); }
    S.fair.setData(c);
    lines.forEach(function (n) { S[n].setData(L[n]); });
    S.fair.setMarkers(markers(d));
    // Like TradingView: the last ~120 bars in view; drag or pinch to see the rest.
    var n = d.t.length;
    if (n > 120) chart.timeScale().setVisibleLogicalRange({ from: n - 120, to: n + 3 }); else chart.timeScale().fitContent();
    msg(d.t.length ? '' : 'No recorded data in this window yet.');
    O.list = []; O.from = null; O.to = null; loadOrdersSoon(); drawOrders();
    if (tab === 'mon') drawMon(d, true);
  }

  // Live: the last bar (and any new one) again, every second (PR #66; was 3 s).
  function append(d) {
    var base = state.data;
    if (!base || d.bar !== base.bar) return draw(d);
    var last = base.t.length ? base.t[base.t.length - 1] : -Infinity;
    for (var i = 0; i < d.t.length; i++) {
      if (d.t[i] < last) continue;
      try { S.fair.update(candle(d, i)); lines.forEach(function (n) { S[n].update(pt(d, n, i)); }); } catch (e) {}
      var j = base.t.indexOf(d.t[i]);
      if (j < 0) { base.t.push(d.t[i]); j = base.t.length - 1; }
      DKEYS.forEach(function (k) { if (base[k] && d[k]) base[k][j] = d[k][i]; });
      last = d.t[i];
    }
    var seen = {}; base.fills.forEach(function (f) { seen[f[0] + ':' + f[2]] = 1; });
    (d.fills || []).forEach(function (f) { if (!seen[f[0] + ':' + f[2]]) base.fills.push(f); });
    S.fair.setMarkers(markers(base));
    drawOrders();
    if (tab === 'mon') drawMon(base, false);
  }

  function load() {
    if (state.busy) return;
    state.busy = true;
    var to = state.live ? Date.now() : state.to, from = to - WINDOW[state.tf];
    state.from = from; state.toMs = to;
    setScale();
    whenLine();
    loadPerf();
    api({ tf: state.tf, from: from, to: to }).then(function (d) { state.cut = d.cut != null && d.cut > from ? d.cut : null; whenLine(); draw(d); panel(d.live); if (d.ws) wsTicket(d.ws); })
      .catch(function (e) { if (!e.stale) msg('Could not load: ' + e.message); })
      .then(function () { state.busy = false; buttons(); });
  }
  // The window line; with "same start" in force, the window starts at the cut (PR #103).
  function whenLine() {
    if (state.from == null) return;
    var from = state.cut != null && state.cut > state.from ? state.cut : state.from;
    // PR #153 (Thierry): text cut to the minimum. Book and timeframe are on the buttons; times are UTC+1.
    var a = fmt(from), b = fmt(state.toMs), da = a.slice(0, a.length - 6);
    $('when').textContent = a + ' → ' + (b.indexOf(da) === 0 ? b.slice(da.length) : b);
  }
  // PR #153: the long "Same start" note is gone: the window line above already starts at the same start.
  function sameNote() {}
  function poll() {
    if (!state.live || state.busy || !state.data) return;
    state.busy = true;
    var t = state.data.t, from = t.length ? t[t.length - 1] : Date.now() - BAR[state.tf];
    // PR #66: every second; the pause flag is read every 10th time only (one request less).
    var p = { tf: state.tf, from: from, to: Date.now() };
    // PR #153: on 100ms and 1s with the live push on, the push draws the newest bars; the poll then asks for the small
    // 1-minute summary only (the panel), so it costs the engine no more than before.
    var panelOnly = fine() && pushing();
    if (panelOnly) p = { tf: '1m', from: Date.now() - 60000, to: Date.now() };
    if (++state.polls % 10) p.lite = 1;
    api(p)
      .then(function (d) { if (!panelOnly) append(d); panel(d.live); if (d.ws) wsTicket(d.ws); })
      .catch(function () {})
      .then(function () { state.busy = false; });
  }

  // Dates and times in UTC+1, whatever the phone's own time zone.
  function fmt(ms) {
    var d = new Date(ms + TZ * 1000), p = function (x) { return (x < 10 ? '0' : '') + x; };
    return d.getUTCDate() + ' ' + ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()] + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }
  function hms(ms) { var d = new Date(ms + TZ * 1000), p = function (x) { return (x < 10 ? '0' : '') + x; }; return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds()); }
  var n = function (x, d) { return x == null || !isFinite(x) ? '–' : Number(x).toFixed(d == null ? 1 : d); };
  var dur = function (ms) { if (ms == null) return 'never'; return ms < 60000 ? Math.round(ms / 1000) + ' s' : ms < 3600000 ? Math.round(ms / 60000) + ' min' : (ms / 3600000).toFixed(1) + ' h'; };
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // PR #80: one status line (bot, paper quoting, feeds) instead of tiles; the live settings go to Stats.
  function panel(L) {
    if (!L) return;
    if (L.paused === undefined) L.paused = state.paused; else state.paused = L.paused;
    state.L = L;
    sameNote(L);
    if (L.slots) slotBar(L.slots);
    if (L.books) $('bookNote').textContent = [!L.books.rpi ? 'Pro + RPI is not running (QUOTE_RPI_BOOK off)' : '', L.books.nohang === false ? 'No hanging exit is not running (QUOTE_NOHANG_BOOK off)' : '', L.books.rpinohang === false ? 'Pro + RPI, no hanging exit is not running (QUOTE_RPI_NOHANG_BOOK off)' : ''].filter(Boolean).join(' · ');
    // PR #153 (Thierry): minimum text. Bot paused or running; the rest only when something is wrong.
    var p = L.paper, parts = [];
    parts.push(L.paused == null ? 'bot ?' : L.paused ? '<span class="bad">bot paused</span>' : '<span class="ok">bot running</span>');
    if (!p) parts.push('paper off'); else if (!p.quoting) parts.push('<span class="bad">quoting blocked</span>');
    var stale = Object.keys(L.feeds || {}).filter(function (k) { return !L.feeds[k].fresh; }).map(function (k) { return esc(L.feeds[k].label); });
    if (stale.length) parts.push('<span class="bad">stale: ' + stale.join(', ') + '</span>');
    if (L.paradexState && L.paradexState !== 'ok') parts.push('<span class="bad">Paradex ' + esc(L.paradexState) + '</span>');
    $('status').innerHTML = '· ' + parts.join(' · ');
    settings(p);
    kpis();
    // PR #89: without the live push, the book from the 1 s panel (no placement time: drawn from the last bar)
    if (p && 'marti' in p) { M.marti = p.marti; if (tab === 'mon') hitsSoon(); }   // PR #91: the martingale triggers
    if (p && p.resting && !(M.restAt && Date.now() - M.restAt < 3000)) {
      M.resting = p.resting.map(function (o) { return [null, null, o.side === 'BUY' ? 1 : -1, o.price, o.size, 0, o.exit ? 1 : 0, -1]; });
      if (tab === 'mon') hitsSoon();
    }
  }

  function settings(p) {
    var r = [], c = [];
    var row = function (out, k, v, cls) { out.push('<tr><td>' + k + '</td><td class="' + (cls || '') + '">' + v + '</td></tr>'); };
    if (!p) row(r, 'Paper quoting', 'off');
    else {
      row(r, 'Quoting', p.quoting ? 'yes' + (p.halfBps != null ? ', nearest ' + n(p.halfBps) + ' bp' : '') : esc((p.reasons || []).join('; ')), p.quoting ? 'ok' : 'bad');
      if (p.now) {
        var W = p.now, kd = W.kappas || {}, wd = W.width || {};
        row(r, 'Width, bp', 'bids ' + n(wd.BUY) + ' · asks ' + n(wd.SELL));
        row(r, 'κ', 'bids ' + n(kd.BUY) + ' · asks ' + n(kd.SELL));
        row(r, 'Skew', n(W.lean, 2));
        if (W.fillTarget) row(r, 'Fill rate', n(W.fillsPerH, 1) + ' / h (target ' + n(W.fillTarget, 0) + ')');
      }
      if (p.limit != null) row(r, 'Position', n(p.position, 5) + ' / ' + n(p.limit, 4) + ' BTC');
      if (p.marti) row(r, 'Martingale', !p.marti.levels ? 'off' : p.marti.resting ? 'averaging order out' : p.marti.used ? p.marti.used + ' of ' + p.marti.levels + ' used' : 'ready', p.marti.resting || p.marti.used ? 'bad' : '');
      if (p.params) row(r, 'Parameters', esc(p.params.src) + ' · q* ' + n(p.params.qstar, 2) + ' ω ' + n(p.params.omega, 2) + ' κ ' + n(p.params.kappa, 0));
      row(c, 'Paper PnL', sgn(p.pnl) + ' $', p.pnl >= 0 ? 'ok' : 'bad');
      row(c, 'Fills', p.fills + ' · $' + n(p.volume, 0));
      if (p.drawdown != null) row(c, 'Max drawdown', n(p.drawdown, 2) + ' $');
      if (p.track) {
        var T = p.track, lv = function (a) { return (a || []).map(function (x) { return n(x, 1); }).join(' ') || '–'; };
        row(c, 'Orders placed', T.orders.placed + ' (' + T.orders.filled + ' filled)');
        row(c, 'Cancelled', T.orders.cancelCycle + ' new cycle · ' + T.orders.cancelToxic + ' toxic · ' + T.orders.cancelPull + ' gate');
        row(c, 'Positions closed', T.cycles.n + ' (' + T.cycles.byExit + ' by exit)');
        row(c, 'Time open', 'avg ' + dur(T.cycles.avgMs) + ' · max ' + dur(T.cycles.maxMs));
        row(c, 'Lots per level', 'bids ' + lv(T.levels.BUY) + ' · asks ' + lv(T.levels.SELL));
        row(c, 'Beta when flat', (T.levels.flat || []).join(' '));
      }
      $('since').textContent = dur(p.upMs) + ' ago';
    }
    $('settings').innerHTML = r.join('');
    $('counters').innerHTML = c.join('');
  }

  // PR #80 (Thierry): headline numbers for the window shown, the same on every tab. Capital = MAX_POSITION x price.
  function kpis() {
    var P = T.perf, L = state.L, p = L && L.paper, out = [];
    var k = function (name, v, cls) { out.push('<div class="kpi"><div class="k">' + name + '</div><div class="v ' + (cls || '') + '">' + v + '</div></div>'); };
    var tot = P && P.pnl.total.length ? P.pnl.total[P.pnl.total.length - 1] : null, dd = null, days = null;
    if (P && P.pnl.total.length) {
      var peak = -Infinity; dd = 0;
      P.pnl.total.forEach(function (v) { if (v == null) return; if (v > peak) peak = v; if (peak - v > dd) dd = peak - v; });
      days = (P.pnl.t[P.pnl.t.length - 1] - P.pnl.t[0]) / 86400000;
    }
    var D = state.data, lastC = D && D.c ? D.c.filter(function (x) { return x != null; }).pop() : null;
    var px = (L && (L.fair || (L.bbo && (L.bbo.bid + L.bbo.ask) / 2))) || lastC, cap = p && p.limit && px ? p.limit * px : null;
    var perDay = tot != null && days >= 50 / 1440 ? tot / days : null;
    k('PnL', tot == null ? '–' : sgn(tot) + ' $', tot == null ? '' : tot >= 0 ? 'ok' : 'bad');
    k('Max drawdown', dd == null ? '–' : (dd ? '−' : '') + n(dd, 2) + ' $', dd ? 'bad' : '');
    // PR #96 (Thierry): the fees taken out of the gross profit (instead of "Per month", the same kind of number as APR)
    var Tt = P && P.totals, fee = Tt ? Tt.fees : null, gross = Tt && Tt.pnl != null && fee != null ? Tt.pnl + fee : null;
    var share = gross > 0 && fee >= 0 ? n(100 * fee / gross, 0) + '% · ' : '';   // short enough for a phone tile
    k('Fees' + (share ? ' · % of gross' : ''), fee == null ? '–' : share + (fee < 0 ? '+' : '') + '$' + n(Math.abs(fee), 2), fee > 0 ? 'bad' : fee < 0 ? 'ok' : '');
    // PR #154 (Thierry): measured against the account's margin = the real Paradex account value (equity) at the start of the
    // window (the latest reading if none then); "–" when it has not been read. Daily profit = PnL per 24 h over the window,
    // in $ and % of it. The risk taken for it = the Max leverage tile (largest paper position value ÷ that margin).
    // PR #155: the window's account rows are read in the desk, which had none before PR #155: then the engine's latest
    // reading (the side panel, also shown in Risk) is used.
    var RK = P && P.risk, LA = L && L.risk && L.risk.account;
    var eqA = (RK && ((RK.start && RK.start.value) || (RK.now && RK.now.value))) || (LA && LA.value), mg = eqA > 0 ? eqA : null;
    var pc = function (x) { return x == null || !mg ? '' : ' <small>' + sgn(100 * x / mg, 1) + '%</small>'; };
    k('Daily profit', perDay == null ? '–' : sgn(perDay) + ' $' + pc(perDay), perDay == null ? '' : perDay >= 0 ? 'ok' : 'bad');
    var lev = P && P.risk ? P.risk.leverage.max : null;
    if (lev == null && RK && RK.marginMax > 0 && mg) lev = RK.marginMax / mg;   // PR #155: largest position value ÷ margin
    // PR #154: with the largest position used, in $ (paper book, max |position| × price in the window)
    var pk = RK && RK.marginMax > 0 ? RK.marginMax : null;
    k('Max leverage', lev == null ? (pk ? '<small>$' + n(pk, 0) + '</small>' : '–') : n(lev, 2) + '×' + (pk ? ' <small>$' + n(pk, 0) + '</small>' : ''));
    // PR #96 (Thierry): the total volume traded in the window (paper, the book picked), instead of the position
    // PR #154 (Thierry): Daily volume = the paper volume per 24 h over the window, in $ and × the account's margin.
    var vol = Tt ? Tt.volume : null, dv = vol != null && days >= 50 / 1440 ? vol / days : null;
    k('Daily volume', dv == null ? '–' : '$' + Math.round(dv).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (mg ? ' <small>' + n(dv / mg, dv / mg < 10 ? 1 : 0) + '×</small>' : ''));
    $('kpis').innerHTML = out.join('');
    risk();
  }

  // PR #81 (Thierry): what is at risk next to the performance. Real account read-only; leverage = paper position / equity.
  function risk() {
    var P = T.perf, R = P && P.risk, L = state.L, LR = L && L.risk, out = [];
    var row = function (k, v, cls) { out.push('<tr><td>' + k + '</td><td class="' + (cls || '') + '">' + v + '</td></tr>'); };
    var usd = function (x, d) { return x == null ? '–' : '$' + n(x, d == null ? 2 : d); };
    var A = (LR && LR.account) || (R && R.now), S0 = R && R.start;
    var pct = function (a, b) { return a != null && b > 0 ? ' (' + n(100 * a / b, 1) + '%)' : ''; };
    row('Equity', A ? usd(A.value) : 'not read yet');
    row('Margin used', A ? usd(A.imr) + pct(A.imr, A.value) : '–');
    row('Margin used at start', S0 ? usd(S0.imr) + pct(S0.imr, S0.value) + ' of ' + usd(S0.value) : 'no reading yet');
    row('Free margin', A ? usd(A.free) : '–');
    row('Leverage avg · max', R && R.leverage.max != null ? n(R.leverage.avg, 2) + '× · ' + n(R.leverage.max, 2) + '×' : '–');
    var p = L && L.paper;
    if (p && p.limit != null) row('Max position', n(p.limit, 4) + ' BTC' + (R && R.atLimit.usd != null ? ' = ' + usd(R.atLimit.usd, 0) + (R.atLimit.leverage != null ? ' · ' + n(R.atLimit.leverage, 2) + '×' : '') : ''));
    var dl = LR && LR.maxDailyLoss, td = LR && LR.today;
    row('Daily loss limit', dl == null ? 'not set' : usd(dl, 0) + (td && td.loss != null ? ' · today ' + (td.loss > 0 ? '−' : '') + usd(Math.abs(td.loss)) : ''), td && td.breached ? 'bad' : '');
    row('Drawdown limit from start', LR && LR.maxDrawdown != null ? usd(LR.maxDrawdown, 0) : 'not set');
    var D = R && R.daily;
    row('Worst day drawdown', !D ? '–' : D.worst != null ? '−' + usd(D.worst) + ' (' + D.fullDays + ' d)' : 'after 1 full day', D && D.worst ? 'bad' : '');
    row('Today drawdown', D && D.today != null ? (D.today ? '−' : '') + usd(D.today) : '–', D && D.today ? 'bad' : '');
    $('risk').innerHTML = out.join('');
  }

  function buttons() {
    [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) { b.classList.toggle('on', b.dataset.tf === state.tf); });
    $('fwd').disabled = state.live;
  }
  [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) {
    b.onclick = function () { state.tf = b.dataset.tf; state.live = true; state.data = null; M.first = true; load(); orderLegend(); };
  });
  // PR #94: the book switch. Everything is read again for the book picked; the live push reconnects to it.
  function bookButtons() {
    [].forEach.call(document.querySelectorAll('button[data-book]'), function (b) { b.classList.toggle('on', b.dataset.book === state.book); });
    // PR #157: a strategy slot has no hanging exit: no Monitor tab (back to Chart if it was open)
    var mon = document.querySelector('#tabs button[data-tab="mon"]'), slot = isSlot(state.book);
    mon.classList.toggle('hidden', slot);
    if (slot && tab === 'mon') document.querySelector('#tabs button[data-tab="chart"]').onclick();
  }
  // PR #157: only the slots running now get a button (the engine's panel says which)
  function slotBar(running) {
    var any = false;
    [].forEach.call(document.querySelectorAll('#slotBar button[data-book]'), function (b) { var on = running.indexOf(b.dataset.book) >= 0; b.classList.toggle('hidden', !on); any = any || on; });
    $('slotBar').classList.toggle('hidden', !any);
  }
  [].forEach.call(document.querySelectorAll('button[data-book]'), function (b) {
    b.onclick = function () {
      if (b.dataset.book === state.book) return;
      state.book = b.dataset.book;
      try { localStorage.setItem('dts.book', state.book); } catch (e) {}
      bookButtons();
      state.data = null; state.busy = false; T.busy = false; O.busy = false; T.perf = null; M.first = true; M.resting = null; M.restAt = 0;
      O.list = []; O.fills = []; O.from = null; O.to = null;
      if (W.ws) { var old = W.ws; old.onclose = null; try { old.close(); } catch (e) {} W.ws = null; W.open = false; }
      clearTimeout(W.timer); W.timer = null; W.retry = 0;
      load(); orderLegend(); if (W.ticket) connect();
    };
  });
  bookButtons();
  // PR #103: the "Same start" switch; everything is read again with or without the cut.
  function sameButton() { $('same').classList.toggle('on', state.same); }
  $('same').onclick = function () {
    state.same = !state.same;
    try { localStorage.setItem('dts.same', state.same ? '1' : '0'); } catch (e) {}
    sameButton(); state.cut = null; sameNote(state.L);
    state.data = null; state.busy = false; T.busy = false; O.busy = false; T.perf = null; M.first = true;
    O.list = []; O.fills = []; O.from = null; O.to = null;
    load();
  };
  sameButton();
  $('back').onclick = function () { state.to = (state.live ? Date.now() : state.to) - WINDOW[state.tf]; state.live = false; state.data = null; load(); };
  $('fwd').onclick = function () {
    var next = state.to + WINDOW[state.tf];
    if (next >= Date.now() - 1000) { state.live = true; state.to = Date.now(); } else state.to = next;
    state.data = null; load();
  };

  chart.subscribeCrosshairMove(function (p) {
    var h = $('hover');
    if (!p || !p.time || !p.seriesData) { h.style.display = 'none'; return; }
    var v = function (s) { var x = p.seriesData.get(s); return x && x.value != null ? x.value.toFixed(1) : '–'; };
    var k = p.seriesData.get(S.fair);
    var c = k && k.close != null ? 'O ' + k.open.toFixed(1) + ' H ' + k.high.toFixed(1) + ' L ' + k.low.toFixed(1) + ' C ' + k.close.toFixed(1) : 'no fair price';
    h.innerHTML = (fine() ? clock(fromChart(p.time), K < 1000) : fmt(fromChart(p.time))) + ' · fair ' + c + '<br>perp ' + v(S.perp) + ' · paper ' + v(S.qBid) + ' / ' + v(S.qAsk);
    h.style.display = 'block';
  });

  // ---------- PR #66: every paper order on the 1m chart ----------
  // A bar per order from when it was sent to when it left the book, at its price; thickness = size in lots.
  // × at a fast cancel (amber) or when quoting was blocked (grey), ● at a fill. Drawn on a layer over the chart, redrawn as it moves.
  var O = { list: [], fills: [], lot: null, from: null, to: null, busy: false, timer: null, truncated: false };
  var ov = $('ov'), octx = ov.getContext('2d');
  var BUYC = C('buy'), SELLC = C('sell'), FASTC = C('fast'), MUTEDC = C('muted'), BGC = C('bg');
  function orderLegend() {
    var on = state.tf === '1m';
    $('odetail').style.display = on ? '' : 'none';
    $('onote').textContent = on && O.truncated ? '(newest 30,000 orders)' : '';
  }
  // Time (ms) -> x on the chart, inside its minute bar.
  function xOf(ms, tsc) {
    var d = state.data, t = d && d.t;
    if (!t || !t.length) return null;
    var lo = 0, hi = t.length - 1;
    if (ms < t[0]) lo = 0; else { while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (t[mid] <= ms) lo = mid; else hi = mid - 1; } }
    // The library places whole bars only: interpolate between this bar's centre and the next one's.
    var ts = tsc || chart.timeScale(), x0 = ts.logicalToCoordinate(lo), x1 = ts.logicalToCoordinate(lo + 1);
    if (x0 == null || x1 == null) return null;
    return x0 + (x1 - x0) * ((ms - t[lo]) / d.bar - 0.5);
  }
  function drawOrders() {
    var ts = chart.timeScale(), w = ts.width(), h = Math.max(0, $('chart').clientHeight - ts.height()), r = window.devicePixelRatio || 1;
    if (ov.width !== Math.round(w * r) || ov.height !== Math.round(h * r)) { ov.width = Math.round(w * r); ov.height = Math.round(h * r); ov.style.width = w + 'px'; ov.style.height = h + 'px'; }
    octx.setTransform(r, 0, 0, r, 0, 0);
    octx.clearRect(0, 0, w, h);
    if (state.tf !== '1m' || !state.data || !O.list.length && !O.fills.length) return;
    var now = Date.now(), lot = O.lot || 0.0002;
    // PR #77: zoomed out (less than ~24 px per minute: more than ~40 minutes on a phone-wide chart), the thousands of orders made a
    // solid band over the candles: draw them thin and faint, without the × marks. Zoom in for the full detail.
    var x0b = chart.timeScale().logicalToCoordinate(0), x1b = chart.timeScale().logicalToCoordinate(1);
    var detail = x0b != null && x1b != null && x1b - x0b >= 24;
    $('odetail').style.display = detail ? '' : 'none';
    $('onote').textContent = O.truncated ? '(newest 30,000 orders)' : '';
    octx.lineCap = 'butt';
    O.list.forEach(function (o) {
      var x0 = xOf(o[0]), x1 = xOf(o[1] == null ? now : o[1]), y = S.fair.priceToCoordinate(o[3]);
      if (x0 == null || x1 == null || y == null || x1 < 0 || x0 > w || y < -5 || y > h + 5) return;
      // PR #77: thickness grows with the square root of the lots (the single exit can hold 10 lots since PR #75-#76)
      var buy = o[2] > 0, lots = Math.max(1, o[4] / lot), th = detail ? Math.min(7, 1 + 1.5 * Math.sqrt(lots)) : 1;
      octx.globalAlpha = detail ? (o[1] == null ? 0.9 : 0.55) : (o[1] == null ? 0.7 : 0.18);
      octx.strokeStyle = buy ? BUYC : SELLC; octx.lineWidth = th;
      octx.setLineDash(o[6] === 1 ? [4, 3] : []);
      octx.beginPath(); octx.moveTo(x0, y); octx.lineTo(Math.max(x1, x0 + (detail ? 2 : 1)), y); octx.stroke();
      octx.setLineDash([]);
      if (detail && (o[7] === 2 || o[7] === 3)) {   // a plain re-quote cancel just ends its bar
        var k = o[7] === 2 ? 3 : 2.5;
        octx.globalAlpha = 0.8; octx.strokeStyle = o[7] === 2 ? FASTC : MUTEDC; octx.lineWidth = o[7] === 2 ? 1.5 : 1;
        octx.beginPath(); octx.moveTo(x1 - k, y - k); octx.lineTo(x1 + k, y + k); octx.moveTo(x1 + k, y - k); octx.lineTo(x1 - k, y + k); octx.stroke();
      }
    });
    octx.globalAlpha = 1;
    O.fills.forEach(function (f) {
      var x = xOf(f[0]), y = S.fair.priceToCoordinate(f[2]);
      if (x == null || y == null || x < 0 || x > w) return;
      octx.beginPath(); octx.arc(x, y, 4, 0, 2 * Math.PI);
      octx.fillStyle = f[1] > 0 ? BUYC : SELLC; octx.strokeStyle = BGC; octx.lineWidth = 2; octx.fill(); octx.stroke();
    });
  }
  // The orders of the bars in view (at most 2 h), read again when the view moves; the newest every second.
  function visibleSpan() {
    // PR #86: the Monitor has its own view (same bars): read the orders of the bars it shows
    var d = state.data, r = (tab === 'mon' && M.charts ? M.charts.a : chart).timeScale().getVisibleLogicalRange();
    if (!d || !d.t.length || !r) return null;
    var a = Math.max(0, Math.floor(r.from)), b = Math.min(d.t.length - 1, Math.ceil(r.to));
    var to = b >= d.t.length - 1 ? Date.now() : d.t[b] + d.bar;
    return { from: Math.max(d.t[a], to - 7200000), to: to };
  }
  function loadOrders() {
    if (state.tf !== '1m' || O.busy) return;
    var v = visibleSpan();
    if (!v) return;
    if (O.from != null && v.from >= O.from && v.to <= O.to + 5000) return;
    O.busy = true;
    api({ view: 'orders', from: v.from, to: v.to }).then(function (j) {
      O.list = j.orders || []; O.fills = j.fills || []; O.lot = j.lot; O.from = j.from; O.to = j.to; O.truncated = !!j.truncated;
      orderLegend(); drawOrders(); hitsSoon();
    }).catch(function () {}).then(function () { O.busy = false; });
  }
  function loadOrdersSoon() { clearTimeout(O.timer); O.timer = setTimeout(loadOrders, 300); }
  // Live: the last 2 minutes again (orders that ended, the ones resting now, new fills).
  function pollOrders() {
    if (state.tf !== '1m' || !state.live || O.busy || O.from == null || (tab !== 'chart' && tab !== 'mon')) return;
    var from = Date.now() - 120000;
    O.busy = true;
    api({ view: 'orders', from: from, to: Date.now() }).then(function (j) {
      O.list = O.list.filter(function (o) { return o[1] != null && o[1] < from; }).concat(j.orders || []);
      O.fills = O.fills.filter(function (f) { return f[0] < from; }).concat(j.fills || []);
      O.to = j.to; drawOrders(); hitsSoon();
    }).catch(function () {}).then(function () { O.busy = false; });
  }
  chart.timeScale().subscribeVisibleLogicalRangeChange(function () { drawOrders(); loadOrdersSoon(); });
  setInterval(drawOrders, 500);   // follows the price scale as it rescales
  orderLegend();

  // ---------- PR #66: the Tuning screen ----------
  var tab = 'chart', T = { charts: null, busy: false, perf: null };
  function small(el) {
    return track(LightweightCharts.createChart(el, {
      autoSize: true, layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
      grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
      rightPriceScale: { borderColor: C('line') }, timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal }, handleScroll: false, handleScale: false,
    }));
  }
  function track(c) { allCharts.push(c); c.applyOptions(timeOpts); return c; }
  function makeTuneCharts() {
    var a = small($('pnlChart')), b = small($('posChart')), q = small($('fqChart'));
    var l = function (c, color, w, title) { return c.addLineSeries({ color: color, lineWidth: w, priceLineVisible: false, lastValueVisible: true, title: title, crosshairMarkerVisible: true, priceFormat: { type: 'price', precision: 3, minMove: 0.001 } }); };
    T.charts = { pnl: a, pos: b, fq: q,
      // PR #99: blue above 0 (fills that kept money), red below (picked off); never green
      quality: q.addBaselineSeries({ baseValue: { type: 'price', price: 0 }, topLineColor: C('buy'), bottomLineColor: C('sell'), topFillColor1: 'rgba(0,0,0,0)', topFillColor2: 'rgba(0,0,0,0)',
        bottomFillColor1: 'rgba(0,0,0,0)', bottomFillColor2: 'rgba(0,0,0,0)', lineWidth: 3, priceLineVisible: false, lastValueVisible: true, title: 'last 20', priceFormat: { type: 'price', precision: 2, minMove: 0.01 } }),
      total: l(a, C('text'), 3, 'total'), spread: l(a, C('s1'), 2, 'spread'), inventory: l(a, C('s2'), 2, 'inventory'), fees: l(a, C('s3'), 2, 'fees'),
      position: b.addLineSeries({ color: C('text'), lineWidth: 2, lineType: 1, priceLineVisible: false, title: 'BTC', priceFormat: { type: 'price', precision: 5, minMove: 0.00001 } }) };
  }
  var sgn = function (x, d) { return x == null ? '–' : (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(d == null ? 2 : d); };
  // PR #101: the chart library needs strictly rising times, in whole seconds. Two fills in the same second (one trade
  // through two of our levels) gave two points at one time and the Fill quality line drew nothing: keep the later one.
  function series(t, v) {
    var out = [];
    for (var i = 0; i < t.length; i++) {
      if (v[i] == null) continue;
      var p = { time: toChart(t[i]), value: v[i] }, last = out[out.length - 1];
      if (last && p.time <= last.time) { if (p.time === last.time) out[out.length - 1] = p; continue; }
      out.push(p);
    }
    return out;
  }
  function hist(svgId, capId, vals, label) {
    var svg = $(svgId), lo = -10, hi = 10, n = hi - lo, bins = [];
    for (var i = 0; i < n; i++) bins.push(0);
    vals.forEach(function (v) { var k = Math.floor(Math.max(lo, Math.min(hi - 0.001, v))) - lo; bins[k]++; });
    var max = Math.max.apply(null, bins.concat([1])), W = 300, H = 150, bw = W / n, good = vals.filter(function (v) { return v > 0; }).length;
    var avg = vals.length ? vals.reduce(function (a, b) { return a + b; }, 0) / vals.length : null;
    $(capId).textContent = label + ': ' + (vals.length ? 'average ' + sgn(avg, 2) + ' bp, ' + Math.round(100 * good / vals.length) + '% in our favour, ' + vals.length + ' fills' : 'no fills yet');
    var g = ['<line x1="' + (W / 2) + '" y1="0" x2="' + (W / 2) + '" y2="' + (H - 14) + '" stroke="' + C('muted') + '" stroke-dasharray="3 3"/>'];
    bins.forEach(function (c, k) {
      if (!c) return;
      var bh = Math.max(2, (H - 18) * c / max), x = k * bw + 1, from = lo + k;
      g.push('<rect x="' + x + '" y="' + (H - 14 - bh) + '" width="' + (bw - 2) + '" height="' + bh + '" rx="2" fill="' + C('s1') + '"><title>' + (k === 0 ? '≤ ' + (from + 1) : k === n - 1 ? '≥ ' + from : from + ' to ' + (from + 1)) + ' bp: ' + c + ' fills</title></rect>');
    });
    [-10, -5, 0, 5, 10].forEach(function (v) { g.push('<text x="' + ((v - lo) * bw) + '" y="' + (H - 2) + '" font-size="10" fill="' + C('muted') + '" text-anchor="' + (v === lo ? 'start' : v === hi ? 'end' : 'middle') + '">' + v + '</text>'); });
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.innerHTML = g.join('');
  }
  function drawTune(d) {
    if (!T.charts) makeTuneCharts();
    var c = T.charts, P = d.pnl, X = d.totals;
    c.total.setData(series(P.t, P.total)); c.spread.setData(series(P.t, P.spread)); c.inventory.setData(series(P.t, P.inventory)); c.fees.setData(series(P.t, P.fees));
    c.position.setData(series(d.pos.t, d.pos.position));
    (c.lines || []).forEach(function (l) { c.position.removePriceLine(l); });
    c.lines = d.limit ? [d.limit, -d.limit].map(function (v) { return c.position.createPriceLine({ price: v, color: C('bad'), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'limit' }); }) : [];
    c.position.applyOptions({ autoscaleInfoProvider: d.limit ? function (orig) { var r = orig(); var m = Math.max(d.limit * 1.15, r ? Math.max(Math.abs(r.priceRange.minValue), Math.abs(r.priceRange.maxValue)) : 0); return { priceRange: { minValue: -m, maxValue: m } }; } : undefined });
    var Q = d.quality || { t: [], q: [] };
    c.quality.setData(series(Q.t, Q.q));
    $('fqnote').textContent = Q.t.length ? '' : 'No fill with its 1 min markout in this window yet (each fill is measured 5 min after it).';
    // PR #102 (Thierry): two different averages, side by side: the line's last value (last 20 fills) and every fill in
    // the window (the table's "All" row at 1 min, the dashed line). Axis fitted to the line, not to an early spike.
    var lastQ = Q.q.length ? Q.q[Q.q.length - 1] : null, cls = function (v) { return v == null ? '' : v >= 0 ? 'ok' : 'bad'; };
    $('fqhead').innerHTML = '<span>Now, last ' + (Q.n || 20) + ' fills: <b class="' + cls(lastQ) + '">' + sgn(lastQ, 2) + ' bp</b></span>'
      + '<span>All ' + (Q.nAll || 0) + ' fills in the window: <b class="' + cls(Q.avg) + '">' + sgn(Q.avg, 2) + ' bp</b></span>';
    $('fqcap').textContent = '1 min markout: the gap between our fill price and the fair price 1 min later. Solid line = average of the last ' + (Q.n || 20) + ' fills at each moment (blue above 0 = fills kept money, red below = picked off). Dashed line = all fills in the window (the "All" row of the table below). The line below the dashed one = recent fills are worse than the window\'s average. It can fall while PnL rises: that is the warning.';
    if (c.qref) { c.quality.removePriceLine(c.qref); c.qref = null; }
    if (Q.avg != null) c.qref = c.quality.createPriceLine({ price: Q.avg, color: C('text'), lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'all ' + Q.nAll });
    var R = Q.range;
    c.quality.applyOptions({ autoscaleInfoProvider: R ? function () { return { priceRange: { minValue: R[0], maxValue: R[1] } }; } : undefined });
    c.pnl.timeScale().fitContent(); c.pos.timeScale().fitContent(); c.fq.timeScale().fitContent();
    drawCurve(d.curve);
    hist('h1', 'h1cap', d.marks.map(function (m) { return m[4]; }).filter(function (v) { return v != null; }), 'After 1 s');
    hist('h10', 'h10cap', d.marks.filter(function (m) { return m.length >= 12; }).map(function (m) { return m[9]; }).filter(function (v) { return v != null; }), 'After 1 min');
    var rows = ['<tr><th>Hour</th><th>Fills</th><th>Fast cx</th><th>Quoting</th><th>Spread bp</th><th>1 min bp</th><th>PnL $</th><th>Max pos</th></tr>'];
    d.activity.filter(function (h) { return h.quotingPct != null || h.fills; }).slice(-24).reverse().forEach(function (h) {   // newest 24 hours
      rows.push('<tr><td>' + fmt(h.t) + '</td><td>' + h.fills + '</td><td>' + h.fastCancels + '</td><td>' + (h.quotingPct == null ? '–' : h.quotingPct + '%') + '</td><td>' + (h.spreadBps == null ? '–' : n(h.spreadBps, 1)) + '</td><td>' + (h.m60 == null ? '–' : sgn(h.m60, 1)) + '</td><td>' + sgn(h.pnl, 3) + '</td><td>' + n(h.maxAbs, 5) + '</td></tr>');
    });
    if (rows.length === 1) rows.push('<tr><td colspan="8">Nothing recorded in this window yet.</td></tr>');
    $('acts').innerHTML = rows.join('');
    // PR #104 (Thierry): how many paper orders were cancelled, and why, for the book and window picked
    var O = d.orders, ot = [], orow = function (k, v) { ot.push('<tr><td>' + k + '</td><td>' + v + '</td></tr>'); };
    if (O && O.placed) {
      var pc = function (x) { return O.cancelled ? ' (' + Math.round(100 * x / O.cancelled) + '%)' : ''; };
      orow('Placed', O.placed.toLocaleString('en-US'));
      orow('Filled', O.filled.toLocaleString('en-US') + ' fills');
      orow('Cancelled', O.cancelled.toLocaleString('en-US'));
      if (O.byReason) {
        orow('· new cycle', O.cycle.toLocaleString('en-US') + pc(O.cycle));
        orow('· toxic flow', O.toxic.toLocaleString('en-US') + pc(O.toxic));
        orow('· gate', O.pull.toLocaleString('en-US') + pc(O.pull));
        if (O.byReason < O.cancelled) orow('', 'reasons counted from PR #104 on (' + O.byReason.toLocaleString('en-US') + ' of ' + O.cancelled.toLocaleString('en-US') + ')');
      } else orow('Why', 'reasons recorded from PR #104 on');
    } else orow('Orders', 'none recorded in this window yet');
    $('ordersTbl').innerHTML = ot.join('');
  }
  // PR #99: the markout curve, average bp at the fill, 1 s ... 5 min (x spaced evenly, labelled), and its table.
  function drawCurve(K) {
    var svg = $('curve'), W = Math.max(300, Math.round(svg.clientWidth || 600)), H = 260, L = 40, R = 22, top = 22, bot = 26;
    if (!K || !K.s) { svg.innerHTML = ''; $('curveTbl').innerHTML = ''; return; }
    var lab = function (h) { return h === 0 ? 'fill' : h < 60 ? h + ' s' : (h / 60) + ' min'; };
    var lines = [['all', C('text'), 3, ''], ['BUY', C('buy'), 2, ''], ['SELL', C('sell'), 2, '5 4']];
    var vals = [0];
    lines.forEach(function (l) { (K[l[0]].bp || []).forEach(function (v) { if (v != null) vals.push(v); }); });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), pad = Math.max(0.5, (hi - lo) * 0.1);
    lo -= pad; hi += pad;
    var x = function (i) { return L + (W - L - R) * i / (K.s.length - 1); }, y = function (v) { return top + (H - top - bot) * (hi - v) / (hi - lo); };
    var g = ['<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(0) + '" y2="' + y(0) + '" stroke="' + C('muted') + '" stroke-dasharray="3 3"/>'];
    K.s.forEach(function (h, i) { g.push('<text x="' + x(i) + '" y="' + (H - 6) + '" font-size="13" fill="' + C('muted') + '" text-anchor="middle">' + lab(h) + '</text>'); });
    // PR #102: a grid line every nice step (1, 2, 5, 10 ... bp), labelled, so a value can be read off the chart
    var span = hi - lo, step = [0.5, 1, 2, 5, 10, 20, 50].find(function (s) { return span / s <= 6; }) || 100;
    for (var gv = Math.ceil(lo / step) * step; gv <= hi; gv += step) {
      if (Math.abs(gv) > 1e-9) g.push('<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(gv) + '" y2="' + y(gv) + '" stroke="' + C('grid') + '"/>');
      g.push('<text x="' + (L - 6) + '" y="' + (y(gv) + 4) + '" font-size="12" fill="' + C('muted') + '" text-anchor="end">' + (step < 1 ? gv.toFixed(1) : gv.toFixed(0)) + '</text>');
    }
    lines.forEach(function (l) {
      var G = K[l[0]]; if (!G || !G.n) return;
      var pts = []; G.bp.forEach(function (v, i) { if (v != null) pts.push(x(i).toFixed(1) + ',' + y(v).toFixed(1)); });
      g.push('<polyline fill="none" stroke="' + l[1] + '" stroke-width="' + l[2] + '"' + (l[3] ? ' stroke-dasharray="' + l[3] + '"' : '') + ' points="' + pts.join(' ') + '"/>');
      G.bp.forEach(function (v, i) { if (v != null) g.push('<circle cx="' + x(i) + '" cy="' + y(v) + '" r="' + (l[0] === 'all' ? 4.5 : 3.5) + '" fill="' + l[1] + '"><title>' + lab(K.s[i]) + ': ' + sgn(v, 2) + ' bp (' + G.n + ' fills)</title></circle>'); });
    });
    // PR #102: the all-fills values written on the chart (the numbers of the table's "All" row)
    if (K.all.n) K.all.bp.forEach(function (v, i) { if (v != null) g.push('<text x="' + x(i) + '" y="' + (y(v) - 9) + '" font-size="12" font-weight="700" fill="' + C('text') + '" stroke="' + C('bg') + '" stroke-width="3" paint-order="stroke" text-anchor="middle">' + sgn(v, 1) + '</text>'); });
    if (!K.all.n) g.push('<text x="' + (W / 2) + '" y="' + (H / 2) + '" font-size="13" fill="' + C('muted') + '" text-anchor="middle">No fill measured in this window yet (each fill is measured 5 min after it)</text>');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = g.join('');
    var rows = ['<tr><th>Fills</th><th>n</th>' + K.s.map(function (h) { return '<th>' + lab(h) + '</th>'; }).join('') + '<th>% &gt;0 1 min</th></tr>'];
    var i60 = K.s.indexOf(60);
    [['all', 'All'], ['last', 'Last ' + ((T.perf && T.perf.quality && T.perf.quality.n) || 20)], ['BUY', 'Buys'], ['SELL', 'Sells'], ['pro', 'Pro orders'], ['rpi', 'RPI orders'], ['trade', 'Trade-backed'], ['book', 'Book move only'], ['bookCxl', '… our cancel on its way']].forEach(function (r) {
      var G = K[r[0]];
      if (!G || (!G.n && r[0] !== 'all') || (r[0] === 'pro' && !K.rpi.n)) return;   // Pro / RPI split only in the Pro + RPI book
      rows.push('<tr><td>' + r[1] + '</td><td>' + G.n + '</td>' + G.bp.map(function (v) { return '<td class="' + (v == null ? '' : v >= 0 ? 'ok' : 'bad') + '">' + sgn(v, 2) + '</td>'; }).join('') + '<td>' + (G.good[i60] == null ? '–' : G.good[i60] + '%') + '</td></tr>');
    });
    $('curveTbl').innerHTML = rows.join('');
  }
  // PR #80: the Stats numbers use the same window as the charts (the timeframe buttons and ◀ ▶), and feed the top numbers.
  function loadPerf() {
    if (T.busy) return;
    T.busy = true;
    var to = state.live ? Date.now() : state.toMs, from = to - WINDOW[state.tf];
    api({ view: 'perf', from: from, to: to }).then(function (d) { T.perf = d; if (tab === 'tune') drawTune(d); else T.stale = true; panel(d.live); })
      .catch(function () {}).then(function () { T.busy = false; });
  }
  [].forEach.call(document.querySelectorAll('#tabs button'), function (b) {
    b.onclick = function () {
      tab = b.dataset.tab;
      [].forEach.call(document.querySelectorAll('#tabs button'), function (x) { x.classList.toggle('on', x === b); });
      $('chartView').classList.toggle('hidden', tab !== 'chart');
      $('tuneView').classList.toggle('hidden', tab !== 'tune');
      $('monView').classList.toggle('hidden', tab !== 'mon');
      $('helpView').classList.toggle('hidden', tab !== 'help');
      $('top').classList.toggle('hidden', tab === 'help');
      if (tab === 'tune' && T.perf) drawTune(T.perf);
      else if (tab === 'mon' && state.data) drawMon(state.data, M.first !== false);
      else if (tab === 'chart') drawOrders();
    };
  });

  // ---------- The Monitor (PR #77, #78; simplified in PR #80) ----------
  // Same bars and window as the Chart (one source). Above: candles, Pro best bid/ask, the exit (red = sells a
  // long, blue = buys back a short), a dot at each exit hit. Below: distance to the exit in %. Both charts have
  // the same bars and the same price-axis width, and are moved together.
  var M = { charts: null, sync: false, first: true };
  function makeMonCharts() {
    var opts = function (showTime) {
      return { autoSize: true, layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
        grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
        rightPriceScale: { borderColor: C('line'), minimumWidth: 78 },
        timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false, visible: showTime, rightOffset: 3, minBarSpacing: 0.5 },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal } };
    };
    var a = track(LightweightCharts.createChart($('monPrice'), opts(false))), b = track(LightweightCharts.createChart($('monPos'), opts(true)));
    a.applyOptions({ localization: { priceFormatter: function (p) { return p.toFixed(1); } } });
    var faint = function (c) { return c.length === 7 ? c + '99' : c; };   // the Pro book jumps: bid/ask lines drawn lighter
    M.charts = { a: a, b: b,
      candles: a.addCandlestickSeries({ upColor: C('buy'), downColor: C('sell'), borderVisible: false, wickUpColor: C('buy'), wickDownColor: C('sell'), priceLineVisible: false, lastValueVisible: false }),
      bid: a.addLineSeries({ color: faint(C('buy')), lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: 'bid', crosshairMarkerVisible: false }),
      ask: a.addLineSeries({ color: faint(C('sell')), lineWidth: 1, priceLineVisible: false, lastValueVisible: true, title: 'ask', crosshairMarkerVisible: false }),
      entry: a.addLineSeries({ color: C('text'), lineWidth: 1, lineStyle: 2, lineType: 1, priceLineVisible: false, lastValueVisible: true, title: 'entry', crosshairMarkerVisible: false }),
      exit: a.addLineSeries({ color: C('text'), lineWidth: 3, lineType: 1, priceLineVisible: false, lastValueVisible: true, title: 'exit', crosshairMarkerVisible: false }),
      gap: b.addLineSeries({ color: C('text'), lineWidth: 2, lineType: 1, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: 'price', precision: 2, minMove: 0.01 } }),
      // PR #91 (Thierry): the martingale's drawdown trigger, as a % on the same scale (a series, so the scale always keeps it in view)
      trig: b.addLineSeries({ color: C('text'), lineWidth: 1, lineStyle: 2, lineType: 1, priceLineVisible: false, lastValueVisible: true, title: 'martingale', crosshairMarkerVisible: false, priceFormat: { type: 'price', precision: 2, minMove: 0.01 } }) };
    M.charts.gap.createPriceLine({ price: 0, color: C('muted'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
    var link = function (from, to) {
      from.timeScale().subscribeVisibleLogicalRangeChange(function (r) { if (M.sync || !r) return; M.sync = true; to.timeScale().setVisibleLogicalRange(r); M.sync = false; });
    };
    link(a, b); link(b, a);
    a.timeScale().subscribeVisibleLogicalRangeChange(function () { hitsSoon(); if (tab === 'mon') loadOrdersSoon(); });
    new ResizeObserver(function () { hitsSoon(); }).observe($('monPrice'));
  }
  // The chart rescales its price axis on its next frame: draw the × after it.
  function hitsSoon() { if (M.raf) return; M.raf = requestAnimationFrame(function () { requestAnimationFrame(function () { M.raf = null; drawHits(); }); }); }
  // PR #82 (Thierry): an × at each exit hit, at its price and time, drawn over the price chart.
  function drawHits() {
    var cv = $('mov'), box = $('monPrice'), c = M.charts;
    if (!c || !cv) return;
    var dpr = window.devicePixelRatio || 1, w = box.clientWidth, h = box.clientHeight;
    cv.width = w * dpr; cv.height = h * dpr; cv.style.width = w + 'px'; cv.style.height = h + 'px';
    var g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    var right = w - c.a.priceScale('right').width();
    // PR #86 (Thierry): each paper order as a dot where and when it was placed (1m only), size small / medium / large
    // relative to the largest order in view; light, resting ones stronger; hollow = an exit order.
    if (state.tf === '1m' && O.list.length) {
      var ts = c.a.timeScale(), big = 0, now = Date.now();
      O.list.forEach(function (o) { if (o[4] > big) big = o[4]; });
      O.list.forEach(function (o) {
        var x = xOf(o[0], ts), y = c.candles.priceToCoordinate(o[3]);
        if (x == null || y == null || x < 0 || x > right || y < 0 || y > h) return;
        var rel = big ? o[4] / big : 1, rad = rel <= 1 / 3 ? 1.6 : rel <= 2 / 3 ? 2.6 : 3.8, col = o[2] > 0 ? C('buy') : C('sell');
        g.globalAlpha = o[1] == null ? 0.9 : 0.35;
        g.beginPath(); g.arc(x, y, rad, 0, 2 * Math.PI);
        if (o[6] === 1) { g.strokeStyle = col; g.lineWidth = 1.2; g.stroke(); } else { g.fillStyle = col; g.fill(); }
      });
      g.globalAlpha = 1;
    }
    // PR #91 (Thierry): the paper orders resting NOW, live (every frame of the push): one dot each at the current time
    // (just right of the last bar), no line. Small, medium, large = its size against the largest resting order;
    // hollow = the exit. Each appears when it is placed and goes when it is cancelled or filled. Every timeframe.
    if (state.live && M.resting && M.resting.length) {
      var tsr = c.a.timeScale(), n = state.data ? state.data.t.length : 0, xn = n ? tsr.logicalToCoordinate(n) : null, bigR = 0;
      var xr = Math.max(6, Math.min(xn != null ? xn : right - 10, right - 7));
      M.resting.forEach(function (o) { if (o[4] > bigR) bigR = o[4]; });
      M.resting.forEach(function (o) {
        var y = c.candles.priceToCoordinate(o[3]);
        if (y == null || y < 0 || y > h) return;
        var rel = bigR ? o[4] / bigR : 1, col = o[2] > 0 ? C('buy') : C('sell'), rad = rel <= 1 / 3 ? 3.5 : rel <= 2 / 3 ? 5 : 6.5;
        g.globalAlpha = 0.95; g.beginPath(); g.arc(xr, y, rad, 0, 2 * Math.PI);
        if (o[6] === 1) { g.strokeStyle = col; g.lineWidth = 2; g.stroke(); } else { g.fillStyle = col; g.fill(); }
      });
      g.globalAlpha = 1;
    }
    timerLine();
    (M.hits || []).forEach(function (f) {
      var x = c.a.timeScale().timeToCoordinate(toChart(barStart(f[0], M.bar))), y = c.candles.priceToCoordinate(f[2]);
      if (x == null || y == null || x > right) return;
      g.strokeStyle = f[1] > 0 ? C('sell') : C('buy'); g.lineWidth = 2.5; g.lineCap = 'round';   // PR #90: by position (a buy exit closes a short: red)
      var r = 6; g.beginPath(); g.moveTo(x - r, y - r); g.lineTo(x + r, y + r); g.moveTo(x - r, y + r); g.lineTo(x + r, y - r); g.stroke();
    });
  }
  // PR #91 (Thierry): the martingale's timer on the % chart: a vertical line where the open position reaches 30 min
  // (60 min for a 2nd level). Still ahead of the last bar: a note with the minutes left instead.
  function timerLine() {
    var cv = $('pov'), box = $('monPos'), c = M.charts, mt = M.marti;
    if (!cv || !c) return;
    var dpr = window.devicePixelRatio || 1, w = box.clientWidth, h = box.clientHeight;
    cv.width = w * dpr; cv.height = h * dpr; cv.style.width = w + 'px'; cv.style.height = h + 'px';
    var g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    var d = state.data, n = d ? d.t.length : 0, pos = n && d.pos ? d.pos[n - 1] : 0;
    if (!state.live || !mt || !mt.since || !mt.timeMs || !pos || !n || mt.used >= mt.levels) return;
    var at = mt.since + mt.timeMs * ((mt.used || 0) + 1), ts = c.a.timeScale(), right = w - c.b.priceScale('right').width();
    // whole bars only (the same time axis as the price chart): the last bar's centre plus the bars to go
    var x1 = ts.logicalToCoordinate(n - 1), x0 = ts.logicalToCoordinate(n - 2), col = pos > 0 ? C('buy') : C('sell');
    var x = x1 == null || x0 == null ? null : x1 + (x1 - x0) * ((at - d.t[n - 1]) / (d.bar || 60000) - 0.5);
    g.strokeStyle = col; g.fillStyle = col; g.font = '11px -apple-system,system-ui,sans-serif';
    if (x != null && x >= 0 && x <= right) {
      g.lineWidth = 1.5; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); g.setLineDash([]);
      g.textAlign = x > right - 80 ? 'right' : 'left'; g.fillText('martingale timer', x + (x > right - 80 ? -4 : 4), 12);
    } else if (x != null && x > right) {
      g.textAlign = 'right'; g.fillText('martingale timer in ' + Math.max(1, Math.round((at - Date.now()) / 60000)) + ' min', right - 4, 12);
    }
  }
  // PR #82: the Monitor's candles are the Paradex last trade price (lo, lh, ll, lc); the gap from the Pro best bid / ask (PR #91).
  function lcandle(d, i) {
    var t = toChart(d.t[i]);
    return !d.lc || d.lc[i] == null ? { time: t } : { time: t, open: d.lo[i], high: d.lh[i], low: d.ll[i], close: d.lc[i] };
  }
  function monRow(d, i) {
      // PR #85: the position, exit and price at the bar's last minute with an exit (xpos, xpx), else at its close
      var q = d.xpos && d.xpos[i] != null ? d.xpos[i] : d.pos ? d.pos[i] : null, x = d.exit ? d.exit[i] : null, bid = d.bid[i], ask = d.ask[i];
      // PR #106 (Thierry): no exit order (the "No hanging exit" book): the position closes through the ladder, so the %
      // is measured to the nearest ladder order on the closing side (a long's nearest ask, a short's nearest bid)
      var hang = x != null, lx = !hang && q ? (q > 0 ? d.qAsk[i] : d.qBid[i]) : null;
      if (!hang && lx != null) x = lx;
      var side = x == null || !q ? 0 : q > 0 ? -1 : 1;   // -1 = sell exit (long), +1 = buy exit (short)
      // PR #91 (Thierry): measured from the Pro best price that would hit our exit (4 times a second): a long's sell exit
      // from the best bid, a short's buy exit from the best ask; the last trade only when that side is missing
      var mid = side < 0 && bid != null ? bid : side > 0 && ask != null ? ask : d.lc && d.lc[i] != null ? d.lc[i] : null;
      // PR #90 (Thierry): signed by the position: (exit - price) / price, so a long sits above 0 (blue) and a short below (red)
      // PR #91 (Thierry): flat = 0, so the line goes on to the right in real time (a flat line = a flat position)
      var gap = side && mid ? ((x - mid) / mid) * 100 : !q ? 0 : null;
      var e = d.entry && q ? d.entry[i] : null;
      // PR #91 (Thierry): where the martingale fires on its drawdown: the price at entry -/+ its step (15 bp, 30 bp for a 2nd
      // level), shown as its distance to the exit, the same measure as the line (long: above 0; short: below 0)
      var mt = M.marti, step = mt && mt.stepBps ? mt.stepBps * ((mt.used || 0) + 1) : 15, tp = side && e ? e * (1 + (side < 0 ? -step : step) / 10000) : null;
      var trig = tp ? ((x - tp) / tp) * 100 : null;
      return { open: !!(d.pos && d.pos[i]), t: toChart(d.t[i]), exit: side && hang ? x : null, hang: hang, side: side, gap: gap == null ? null : Math.round(gap * 1000) / 1000, entry: e == null ? null : e, trig: trig == null ? null : Math.round(trig * 1000) / 1000 };
  }
  function monRows(d) { var out = []; for (var i = 0; i < d.t.length; i++) out.push(monRow(d, i)); return out; }
  var exitPt = function (r) { return r.exit == null ? { time: r.t } : { time: r.t, value: r.exit, color: r.side < 0 ? C('buy') : C('sell') }; };   // PR #90 (Thierry): by position: long blue, short red
  var gapPt = function (r) { return r.gap == null ? { time: r.t } : { time: r.t, value: r.gap, color: !r.side ? C('muted') : r.side < 0 ? C('buy') : C('sell') }; };   // side -1 = long: blue; flat: grey at 0
  var trigPt = function (r) { return r.trig == null ? { time: r.t } : { time: r.t, value: r.trig, color: r.side < 0 ? C('buy') : C('sell') }; };
  var entryPt = function (r) { return r.entry == null ? { time: r.t } : { time: r.t, value: r.entry }; };
  // PR #82: the live push moves the last bar of the Monitor too (4 times a second), not only the 5 s poll.
  function monLive(d, j) {
    if (!M.charts || tab !== 'mon') return;
    M.n = d.t.length;   // the chart follows a new bar itself here (drawMon must not shift again)
    var c = M.charts, r = monRow(d, j), t = toChart(d.t[j]), v = function (a) { return a[j] == null ? { time: t } : { time: t, value: a[j] }; };
    // PR #91 (Thierry): live, the % follows the position NOW: flat since the last frame = 0 at once (the bar's
    // exit stays drawn on the price chart, as in PR #85, but the % no longer waits for the next bar)
    var g = d.pos && !d.pos[j] ? { t: t, gap: 0, side: 0 } : r;
    try { c.candles.update(lcandle(d, j)); c.bid.update(v(d.bid)); c.ask.update(v(d.ask)); c.exit.update(exitPt(r)); c.entry.update(entryPt(r)); c.gap.update(gapPt(g)); c.trig.update(trigPt(d.pos && !d.pos[j] ? { t: t } : r)); } catch (e) {}
    hitsSoon();
    monState(r, d.t.length);
  }
  // PR #83: when flat now, no stale value on the axes (the last exit, entry and % stay drawn in the past) and a
  // "Flat" tag on the % chart; while a position is open the labels show the live values.
  function monState(last, n) {
    var c = M.charts, open = !!(last && last.open && (last.exit != null || last.entry != null));   // PR #106: or no exit order (entry only)
    if (M.open !== open) {
      M.open = open;   // PR #85: titles off too (the axis kept an empty "exit" / "entry" tag)
      c.exit.applyOptions({ lastValueVisible: open, title: open ? 'exit' : '' });   // PR #91: the % label stays (0.00 when flat)
      c.entry.applyOptions({ lastValueVisible: open, title: open ? 'entry' : '' });
    }
    var el = $('mnote');
    el.className = 'empty';   // PR #91 (Thierry): no flat tag: the % line sits at 0 instead
    el.textContent = !n ? 'No data in this window' : '';
  }
  function barStart(t, bar) { return Math.floor((t + TZ * 1000) / bar) * bar - TZ * 1000; }
  function drawMon(d, first) {
    if (!M.charts) makeMonCharts();
    var c = M.charts, keep = first ? null : c.a.timeScale().getVisibleLogicalRange(), R = monRows(d);
    // PR #86: at the live edge, follow the new bars (the view used to stay on the old bars: the chart looked frozen)
    if (keep && M.n != null && d.t.length > M.n && keep.to >= M.n - 1) keep = { from: keep.from + d.t.length - M.n, to: keep.to + d.t.length - M.n };
    M.n = d.t.length;
    var ser = function (v) { return d.t.map(function (t, i) { return v[i] == null ? { time: toChart(t) } : { time: toChart(t), value: v[i] }; }); };
    c.candles.setData(d.t.map(function (_, i) { return lcandle(d, i); }));
    c.bid.setData(ser(d.bid)); c.ask.setData(ser(d.ask));
    c.exit.setData(R.map(exitPt)); c.entry.setData(R.map(entryPt)); c.gap.setData(R.map(gapPt)); c.trig.setData(R.map(trigPt));
    M.hits = (d.fills || []).filter(function (f) { return f[4] === 1; }); M.bar = d.bar;
    // Both charts get the same view, set on each (the link only follows later zooms and scrolls).
    var n = d.t.length, r = keep || (n > 120 ? { from: n - 120, to: n + 3 } : { from: -0.5, to: n + 3 });
    M.sync = true; c.a.timeScale().setVisibleLogicalRange(r); c.b.timeScale().setVisibleLogicalRange(r); M.sync = false;
    M.first = false;
    hitsSoon();
    monState(R.length ? R[R.length - 1] : null, n);
  }

  // ---------- PR #66: the live push, 4 frames a second (250 ms) ----------
  // One WebSocket to the engine, opened with a short ticket from /app/data. Each frame moves the last candle,
  // the lines, the paper orders resting now, and adds new fills and ended orders. If it drops or goes quiet,
  // the page polls every second until it is back.
  var W = { ws: null, ticket: null, open: false, retry: 0, last: 0, timer: null };
  function wsTicket(t) { W.ticket = t; if (!W.ws && !W.timer) connect(); }
  function pushing() { return W.open && Date.now() - W.last < 3000; }
  function pushBadge() { $('push').textContent = state.live ? (pushing() ? '· live' : '· live, slow') : ''; }
  function connect() {
    W.timer = null;
    if (W.ws || !W.ticket || !window.WebSocket) return;
    var ws;
    try { ws = new WebSocket((location.protocol === 'http:' ? 'ws://' : 'wss://') + location.host + '/app/ws?ticket=' + encodeURIComponent(W.ticket) + (state.book !== 'pro' ? '&book=' + state.book : '')); } catch (e) { return; }
    W.ws = ws;
    ws.onopen = function () { W.open = true; W.retry = 0; };
    ws.onmessage = function (e) { W.last = Date.now(); try { onPush(JSON.parse(e.data)); } catch (x) {} };
    ws.onclose = function () { W.ws = null; W.open = false; pushBadge(); W.retry = Math.min(W.retry + 1, 5); W.timer = setTimeout(connect, 2000 * W.retry); };
  }
  function onPush(p) {
    if (!p || p.k !== 'p' || (tab !== 'chart' && tab !== 'mon') || !state.live || !state.data) return;
    var d = state.data, bar = d.bar, t = p.at || p.t, n = d.t.length;
    var b = Math.floor((t + TZ * 1000) / bar) * bar - TZ * 1000, last = n ? d.t[n - 1] : -Infinity;
    if (b >= last && t <= Date.now() + 5000) {
      var j = n - 1;
      if (b > last) {
        d.t.push(b); DKEYS.forEach(function (k) { if (d[k]) d[k].push(k === 'pos' || k === 'exit' || k === 'entry' ? d[k][n - 1] : null); });
        j = n; d.o[j] = n ? d.c[n - 1] : null;
        if (d.lo) d.lo[j] = n ? d.lc[n - 1] : null;
      }
      var f = p.fair;
      if (f != null) {
        if (d.o[j] == null) d.o[j] = f;
        d.h[j] = Math.max(d.h[j] == null ? f : d.h[j], f, d.o[j]);
        d.l[j] = Math.min(d.l[j] == null ? f : d.l[j], f, d.o[j]);
        d.c[j] = f;
      }
      if (p.bid != null) d.bid[j] = p.bid;
      if (p.ask != null) d.ask[j] = p.ask;
      if (p.perp != null) d.perp[j] = p.perp;
      if ('qBid' in p) { d.qBid[j] = p.qBid; d.qAsk[j] = p.qAsk; }
      // PR #82: the last trade price's candle, and the position, exit and entry, for the Monitor
      var lp = p.last;
      if (lp != null && d.lc) {
        if (d.lo[j] == null) d.lo[j] = j ? (d.lc[j - 1] != null ? d.lc[j - 1] : lp) : lp;
        d.lh[j] = Math.max(d.lh[j] == null ? lp : d.lh[j], lp, d.lo[j]);
        d.ll[j] = Math.min(d.ll[j] == null ? lp : d.ll[j], lp, d.lo[j]);
        d.lc[j] = lp;
      }
      // PR #85: the bar keeps its last exit when the position closes inside it (the push only adds, never clears)
      if ('position' in p && d.pos) { d.pos[j] = p.position; if (p.exit != null) { d.exit[j] = p.exit; d.entry[j] = p.entry; if (d.xpos) { d.xpos[j] = p.position; d.xpx[j] = p.last != null ? p.last : d.lc[j]; } }
        // PR #106: a position with no exit order (No hanging exit book): its entry still shows, the % uses the ladder
        else if (p.position && p.entry != null && d.exit[j] == null) { d.entry[j] = p.entry; if (d.xpos) { d.xpos[j] = p.position; d.xpx[j] = p.last != null ? p.last : d.lc[j]; } } }
      try { S.fair.update(candle(d, j)); lines.forEach(function (k) { S[k].update(pt(d, k, j)); }); } catch (e) {}
      monLive(d, j);
    }
    if (p.fills && p.fills.length) {
      p.fills.forEach(function (x) { d.fills.push(x); O.fills.push(x); });
      S.fair.setMarkers(markers(d));
      if (M.charts) { M.hits = d.fills.filter(function (f) { return f[4] === 1; }); hitsSoon(); }
    }
    if (p.resting) {
      O.list = O.list.filter(function (o) { return o[1] != null; }).concat(p.orders || [], p.resting);
      M.resting = p.resting; M.restAt = Date.now(); if (tab === 'mon') hitsSoon();   // PR #89: the live book on the Monitor, 4 times a second
    }
    drawOrders();
    pushBadge();
  }

  load();
  var sec = 0;
  setInterval(function () {
    if (tab !== 'chart' && tab !== 'mon') return;
    pushBadge();
    if (!pushing() || ++sec % 5 === 0) { poll(); pollOrders(); }   // with the push on: every 5 s (panel, checks)
  }, 1000);
  setInterval(function () { if (state.live) loadPerf(); }, 15000);   // the top numbers and Stats, every tab
})();
</script>
</body></html>`;
