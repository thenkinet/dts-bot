// dashboard-page.js: the trade dashboard page (PR #63; timeframes and UTC+1 in PR #65; paper orders, the Tuning
// screen and a 1 s refresh in PR #66; tidied in PR #77), a Telegram Mini App served at /app. READ-ONLY.
// The page holds no data and no secret: it asks /app/data with Telegram's signed launch data, which only the
// owner's Telegram account can produce. It has no button that trades.
// PR #78: Thierry is colour-blind: never red and green together. Blue = buy / up / good, red = sell / down / bad;
// other series in gold and purple.
// Scripts: Telegram's own Mini App script, and Lightweight Charts 4.2.0 (pinned) from unpkg.
export const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>DTS dashboard</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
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
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:12px;color:var(--muted);margin:2px 0 6px}
.legend span{display:inline-flex;align-items:center;gap:5px}
.sw{display:inline-block;width:16px;height:0;border-top:2px solid}
.sw.dash{border-top-style:dashed}
#chart{height:58vh;min-height:300px;position:relative}
#hover{position:absolute;left:8px;top:6px;z-index:3;font-size:12px;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:4px 8px;pointer-events:none;display:none;max-width:calc(100% - 70px)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-top:10px}
.tile{background:var(--card);border-radius:10px;padding:8px 10px}
.tile .k{font-size:12px;color:var(--muted)}
.tile .v{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums}
.tile .s{font-size:12px;color:var(--muted)}
.feeds{margin-top:10px;background:var(--card);border-radius:10px;padding:8px 10px;font-size:13px}
.feeds div{display:flex;justify-content:space-between;gap:8px;padding:2px 0}
.ok{color:var(--ok)}.bad{color:var(--bad)}
.note{color:var(--muted);font-size:12px;margin-top:10px}
.tabs{display:flex;gap:6px;margin-bottom:8px}
.tabs button{font:inherit;font-weight:600;padding:6px 14px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
.tabs button.on{background:var(--text);color:var(--bg);border-color:var(--text)}
#ov{position:absolute;left:0;top:0;z-index:2;pointer-events:none}
.hidden{display:none!important}
h3{font-size:14px;margin:14px 0 4px}
.sub{color:var(--muted);font-size:12px;margin:0 0 4px}
.small{height:220px;position:relative}
.hist{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.hist svg{width:100%;height:150px;display:block}
.hist .cap{font-size:12px;color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:4px 6px;text-align:right;border-bottom:1px solid var(--grid);white-space:nowrap}
th:first-child,td:first-child{text-align:left}
th{color:var(--muted);font-weight:500}
.tblwrap{overflow-x:auto;background:var(--card);border-radius:10px;padding:4px 6px}
#settings td:last-child{white-space:normal;text-align:left;color:var(--muted)}
#settings td:nth-child(2){font-weight:600}
#msg{padding:24px 0;text-align:center;color:var(--muted)}
#msg:empty{display:none}
</style>
</head><body>
<div class="wrap">
  <div class="tabs" id="tabs"><button data-tab="chart" class="on">Chart</button><button data-tab="tune">Tuning</button><button data-tab="mon">Monitor</button></div>
  <div id="chartView">
  <div class="bar" id="tfs">
    <button data-tf="1m" class="on">1m</button>
    <button data-tf="15m">15m</button>
    <button data-tf="1h">1h</button>
    <button data-tf="4h">4h</button>
    <button data-tf="1D">1D</button>
    <span class="sp"></span>
    <button id="back" title="Earlier">◀</button>
    <button id="fwd" title="Later">▶</button>
  </div>
  <div class="when"><span id="when"></span> <span id="push"></span></div>
  <div class="legend">
    <span><i class="sw" style="border-color:var(--buy)"></i><i class="sw" style="border-color:var(--sell);margin-left:-4px"></i>Fair price (VAMP) candles</span>
    <span><i class="sw" style="border-color:var(--book)"></i>Paradex best bid / ask</span>
    <span><i class="sw" style="border-color:var(--perp)"></i>Binance perp</span>
    <span><i class="sw dash" style="border-color:var(--paper)"></i>Paper quotes (nearest bid / ask)</span>
    <span style="color:var(--buy)">▲ paper buy</span><span style="color:var(--sell)">▼ paper sell</span><span>● exit fill</span>
  </div>
  <div class="legend" id="olegend">
    <span><i class="sw" style="border-color:var(--buy);border-top-width:4px"></i><i class="sw" style="border-color:var(--sell);border-top-width:4px;margin-left:-4px"></i>Each paper order while it rests (thicker = bigger; dashed = exit)</span>
    <span id="odetail"><span>a bar ends = cancelled or filled</span> <span style="color:var(--fast)">× fast cancel</span> <span>× pulled (quoting blocked)</span></span><span>● fill</span>
    <span id="onote"></span>
  </div>
  <div id="chart"><canvas id="ov"></canvas><div id="hover"></div></div>
  <div id="msg"></div>
  <div class="grid" id="tiles"></div>
  <div class="feeds" id="feeds"></div>
  </div>
  <div id="tuneView" class="hidden">
    <div class="bar" id="wins">
      <button data-win="6">6 h</button><button data-win="24" class="on">24 h</button><button data-win="168">7 days</button>
      <span class="sp"></span><span class="when" id="twhen"></span>
    </div>
    <div class="grid" id="ttiles"></div>
    <h3>Quoting now</h3>
    <p class="sub">What the paper quoting is doing at this moment, and its counters since the engine last started.</p>
    <div class="tblwrap"><table id="settings"></table></div>
    <h3>Paper PnL, split</h3>
    <p class="sub">From the start of the window, in $. Total = spread captured + inventory − fees. Spread captured: each fill's distance to our centre price × size. Inventory: what holding the position won or lost.</p>
    <div class="legend">
      <span><i class="sw" style="border-color:var(--text);border-top-width:3px"></i>Total</span>
      <span><i class="sw" style="border-color:var(--s1)"></i>Spread captured</span>
      <span><i class="sw" style="border-color:var(--s2)"></i>Inventory</span>
      <span><i class="sw" style="border-color:var(--s3)"></i>Fees (as a cost)</span>
    </div>
    <div class="small" id="pnlChart"></div>
    <h3>Position vs limit</h3>
    <p class="sub">Paper position in BTC each minute; dashed lines = MAX_POSITION either way.</p>
    <div class="small" id="posChart"></div>
    <h3>Fill quality</h3>
    <p class="sub">How far our centre price moved after each fill, in bp. Right of 0 = in our favour (we bought before a rise or sold before a drop); left = picked off.</p>
    <div class="hist"><div><div class="cap" id="h1cap"></div><svg id="h1"></svg></div><div><div class="cap" id="h10cap"></div><svg id="h10"></svg></div></div>
    <h3>Activity per hour</h3>
    <div class="tblwrap"><table id="acts"></table></div>
  </div>
  <div id="monView" class="hidden">
    <div class="bar" id="mtfs">
      <button data-mtf="1m" class="on">1m</button><button data-mtf="15m">15m</button><button data-mtf="1h">1h</button><button data-mtf="4h">4h</button><button data-mtf="1D">1D</button>
      <span class="sp"></span><span class="when" id="mwhen"></span>
    </div>
    <div class="legend">
      <span><i class="sw" style="border-color:var(--buy);border-top-width:4px"></i><i class="sw" style="border-color:var(--sell);border-top-width:4px;margin-left:-4px"></i>Price candles (fair price): blue up, red down</span>
      <span><i class="sw" style="border-color:var(--buy)"></i>Paradex best bid</span>
      <span><i class="sw" style="border-color:var(--sell)"></i>Paradex best ask (Pro book)</span>
      <span><i class="sw" style="border-color:var(--sell);border-top-width:3px"></i>Exit of a long (a sell)</span>
      <span><i class="sw" style="border-color:var(--buy);border-top-width:3px"></i>Exit of a short (a buy)</span>
      <span><i class="sw dash" style="border-color:var(--muted)"></i>Average entry</span>
      <span style="color:var(--buy)">▲ paper buy</span><span style="color:var(--sell)">▼ paper sell</span>
      <span><b style="color:var(--sell)">●</b> <b style="color:var(--buy)">●</b> exit hit, at its price and time inside the bar (red = a long closed, blue = a short closed)</span>
    </div>
    <div id="monPrice" style="height:44vh;min-height:240px;position:relative"></div>
    <h3>Distance to the exit</h3>
    <p class="sub">How far the price (Paradex mid) still has to move to reach the exit, in % of the price: 0 = at the exit; below 0 = the price is already past it. Empty = flat (no exit). Faint step line, left scale = the position in BTC. Same time axis as above (zoom and scroll move both).</p>
    <div id="monPos" style="height:22vh;min-height:150px;position:relative"></div>
    <p class="sub" id="mnote"></p>
  </div>
  <div class="note">Times in UTC+1. Read-only. Paper orders only: nothing on this page reaches Paradex. Paper fills assume any trade through our price would have hit us (a rough guide). Paper position and PnL count from the engine's last start; a deploy restarts them. Real fills will show in this same view later. History: 7 days are kept, so 1D shows at most 8 candles. Paper orders and the Tuning numbers are recorded from PR #66 on; each paper order shows on the 1m chart.</div>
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
  if (!initData) { msg('Open this page from the Dashboard button in your DTS bot chat in Telegram.'); return; }
  if (!window.LightweightCharts) { msg('The chart library did not load. Check the connection and reopen.'); return; }

  // Every time on this page is UTC+1 (Thierry's rule). The chart library draws UTC, so times are shifted by 1 h.
  var TZ = 3600;
  var toChart = function (ms) { return Math.floor(ms / 1000) + TZ; };
  var BAR = { '1m': 60000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1D': 86400000 };
  var WINDOW = { '1m': 12 * 3600000, '15m': 7 * 86400000, '1h': 7 * 86400000, '4h': 7 * 86400000, '1D': 8 * 86400000 };
  var chart = LightweightCharts.createChart($('chart'), {
    autoSize: true,
    layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
    grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
    rightPriceScale: { borderColor: C('line') },
    timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false, rightOffset: 3 },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { priceFormatter: function (p) { return p.toFixed(1); } },
  });
  var line = function (color, width, style, title) {
    return chart.addLineSeries({ color: color, lineWidth: width, lineStyle: style || 0, priceLineVisible: false, lastValueVisible: !!title, title: title || '', crosshairMarkerVisible: false });
  };
  var S = {
    bid: line(C('book'), 1), ask: line(C('book'), 1),
    qBid: line(C('paper'), 2, 2), qAsk: line(C('paper'), 2, 2),
    perp: line(C('perp'), 2, 0, 'perp'),
    fair: chart.addCandlestickSeries({ upColor: C('buy'), downColor: C('sell'), borderVisible: false, wickUpColor: C('buy'), wickDownColor: C('sell'), title: 'fair', priceLineVisible: false }),
  };
  var lines = ['bid', 'ask', 'perp', 'qBid', 'qAsk'];

  var state = { tf: '1m', live: true, to: null, data: null, busy: false, paused: null, polls: 0 };

  function api(params) {
    var q = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    return fetch('/app/data?' + q, { headers: { 'x-telegram-init-data': initData }, cache: 'no-store' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); });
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
      ['o', 'h', 'l', 'c'].concat(lines).forEach(function (k) { base[k][j] = d[k][i]; });
      last = d.t[i];
    }
    var seen = {}; base.fills.forEach(function (f) { seen[f[0] + ':' + f[2]] = 1; });
    (d.fills || []).forEach(function (f) { if (!seen[f[0] + ':' + f[2]]) base.fills.push(f); });
    S.fair.setMarkers(markers(base));
    drawOrders();
  }

  function load() {
    if (state.busy) return;
    state.busy = true;
    var to = state.live ? Date.now() : state.to, from = to - WINDOW[state.tf];
    $('when').textContent = state.tf + ' · ' + (state.live ? 'live, ' : '') + fmt(from) + ' → ' + fmt(to) + ' (UTC+1)';
    api({ tf: state.tf, from: from, to: to }).then(function (d) { draw(d); panel(d.live); if (d.ws) wsTicket(d.ws); })
      .catch(function (e) { msg('Could not load: ' + e.message); })
      .then(function () { state.busy = false; buttons(); });
  }
  function poll() {
    if (!state.live || state.busy || !state.data) return;
    state.busy = true;
    var t = state.data.t, from = t.length ? t[t.length - 1] : Date.now() - BAR[state.tf];
    // PR #66: every second; the pause flag is read every 10th time only (one request less).
    var p = { tf: state.tf, from: from, to: Date.now() };
    if (++state.polls % 10) p.lite = 1;
    api(p)
      .then(function (d) { append(d); panel(d.live); if (d.ws) wsTicket(d.ws); })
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
  function tile(k, v, s, cls) { return '<div class="tile"><div class="k">' + k + '</div><div class="v ' + (cls || '') + '">' + v + '</div>' + (s ? '<div class="s">' + s + '</div>' : '') + '</div>'; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function panel(L) {
    if (!L) return;
    if (L.paused === undefined) L.paused = state.paused; else state.paused = L.paused;
    var p = L.paper, t = [];
    t.push(tile('Bot', L.paused == null ? '?' : L.paused ? 'Paused' : 'Running', L.paused ? 'no real orders' : 'signals can trade', L.paused ? '' : 'ok'));
    if (p) {
      t.push(tile('Paper position', n(p.position, 5) + ' BTC', 'paper only'));
      t.push(tile('Paper PnL', (p.pnl >= 0 ? '+' : '') + n(p.pnl, 2) + ' $', 'after ' + n(p.fees, 3) + ' $ fees', p.pnl >= 0 ? 'ok' : 'bad'));
      t.push(tile('Paper fills', String(p.fills), '$' + n(p.volume, 0) + ' traded, since ' + dur(p.upMs) + ' ago'));
      t.push(tile('Quoting (paper)', p.quoting ? 'Yes' : 'No', p.quoting ? 'nearest ' + n(p.halfBps) + ' bp from centre' : esc((p.reasons || []).join('; ')), p.quoting ? 'ok' : 'bad'));
    } else t.push(tile('Paper quoting', 'Off', 'QUOTING is not "shadow"'));
    if (L.bbo) t.push(tile('Paradex best', n(L.bbo.bid) + ' / ' + n(L.bbo.ask), 'fair ' + n(L.fair) + (L.perp ? ' · perp ' + n(L.perp) : '')));
    $('tiles').innerHTML = t.join('');
    settings(p);
    var f = ['<div><b>Feeds</b><span>' + (L.gate ? (L.gate.ok ? '<span class="ok">quoting allowed</span>' : '<span class="bad">quoting blocked</span>') : '') + '</span></div>'];
    Object.keys(L.feeds || {}).forEach(function (k) {
      var x = L.feeds[k];
      f.push('<div><span>' + (x.fresh ? '<span class="ok">● </span>' : '<span class="bad">● </span>') + esc(x.label) + '</span><span>' + (x.fresh ? 'live' : 'stale') + ', last ' + dur(x.sinceMs) + ' ago</span></div>');
    });
    if (L.paradexState) f.push('<div><span>Paradex state</span><span>' + esc(L.paradexState) + '</span></div>');
    f.push('<div><span>Updated</span><span>' + hms(L.at) + ' UTC+1' + '</span></div>');
    $('feeds').innerHTML = f.join('');
  }

  // PR #77: the quoting settings and counters (PRs #73–#76) as one table on the Tuning tab, not a dozen tiles
  // under the chart. One row each: what, now, details.
  function settings(p) {
    var r = [];
    var row = function (k, v, s, cls) { r.push('<tr><td>' + k + '</td><td class="' + (cls || '') + '">' + v + '</td><td>' + (s || '') + '</td></tr>'); };
    if (!p) row('Paper quoting', 'Off', 'QUOTING is not "shadow"');
    else {
      row('Quoting', p.quoting ? 'Yes' : 'No', p.quoting ? 'nearest ' + n(p.halfBps) + ' bp from centre' : esc((p.reasons || []).join('; ')), p.quoting ? 'ok' : 'bad');
      if (p.now) {
        var W = p.now, kd = W.kappas || {}, wd = W.width || {};
        row('Width (bp from centre)', 'bids ' + n(wd.BUY) + ' · asks ' + n(wd.SELL), 'nearest level each side');
        row('κ (concentration)', 'bids ' + n(kd.BUY) + ' · asks ' + n(kd.SELL), 'high = bunched near the centre');
        row('Skew', n(W.lean, 2), '+1 = buy side favoured, −1 = sell side');
        if (W.fillTarget) row('Fill rate', n(W.fillsPerH, 1) + ' / h', 'target ' + n(W.fillTarget, 0) + ' / h → ' + esc(W.adapt || '') + ' factor ×' + n(W.fillMult, 2) + ' (below 1 = tighter)');
      }
      if (p.limit != null) row('Position', n(p.position, 5) + ' of ' + n(p.limit, 4) + ' BTC', 'MAX_POSITION' + (p.drawdown != null ? ' · worst drawdown ' + n(p.drawdown, 2) + ' $' : ''));
      if (p.marti && p.marti.levels) row('Martingale', p.marti.resting ? 'Averaging order out' : p.marti.used ? p.marti.used + ' of ' + p.marti.levels + ' used' : 'Ready', 'adds risk · placed ' + p.marti.placed + ', filled ' + p.marti.filled + ' since start', p.marti.resting || p.marti.used ? 'bad' : '');
      else if (p.marti) row('Martingale', 'Off', 'QUOTE_MARTI_LEVELS = 0');
      if (p.track) {
        var T = p.track, lv = function (a) { return (a || []).map(function (x) { return n(x, 1); }).join(' ') || '–'; };
        row('Orders placed', String(T.orders.placed), T.orders.filled + ' filled · cancelled: ' + T.orders.cancelCycle + ' new cycle, ' + T.orders.cancelToxic + ' toxic flow, ' + T.orders.cancelPull + ' gate');
        row('Positions closed', String(T.cycles.n), T.cycles.byExit + ' by an exit · open ' + dur(T.cycles.avgMs) + ' on average, longest ' + dur(T.cycles.maxMs));
        row('Lots per level, bids', lv(T.levels.BUY), 'average, nearest first · beta when flat ' + (T.levels.flat || []).join(' '));
        row('Lots per level, asks', lv(T.levels.SELL), '');
      }
      if (p.params) row('Parameters', esc(p.params.src), 'q* ' + n(p.params.qstar, 2) + ', ω ' + n(p.params.omega, 2) + ', κ ' + n(p.params.kappa, 0));
      row('Since', dur(p.upMs) + ' ago', 'counters restart with each deploy');
    }
    $('settings').innerHTML = r.join('');
  }

  function buttons() {
    [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) { b.classList.toggle('on', b.dataset.tf === state.tf); });
    $('fwd').disabled = state.live;
  }
  [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) {
    b.onclick = function () { state.tf = b.dataset.tf; state.live = true; state.data = null; load(); orderLegend(); };
  });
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
    h.innerHTML = fmt((p.time - TZ) * 1000) + ' UTC+1 · fair ' + c + '<br>bid ' + v(S.bid) + ' / ask ' + v(S.ask) + ' · perp ' + v(S.perp) + ' · paper ' + v(S.qBid) + ' / ' + v(S.qAsk);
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
    $('olegend').style.opacity = on ? '1' : '.5';
    $('onote').textContent = on ? (O.truncated ? '(newest 30,000 orders shown: zoom in for all)' : '') : '(switch to 1m to see each order)';
  }
  // Time (ms) -> x on the chart, inside its minute bar.
  function xOf(ms) {
    var d = state.data, t = d && d.t;
    if (!t || !t.length) return null;
    var lo = 0, hi = t.length - 1;
    if (ms < t[0]) lo = 0; else { while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (t[mid] <= ms) lo = mid; else hi = mid - 1; } }
    // The library places whole bars only: interpolate between this bar's centre and the next one's.
    var ts = chart.timeScale(), x0 = ts.logicalToCoordinate(lo), x1 = ts.logicalToCoordinate(lo + 1);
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
    $('onote').textContent = O.truncated ? '(newest 30,000 orders shown: zoom in for all)' : detail ? '' : '(zoom in to see each order clearly)';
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
    var d = state.data, r = chart.timeScale().getVisibleLogicalRange();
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
      orderLegend(); drawOrders();
    }).catch(function () {}).then(function () { O.busy = false; });
  }
  function loadOrdersSoon() { clearTimeout(O.timer); O.timer = setTimeout(loadOrders, 300); }
  // Live: the last 2 minutes again (orders that ended, the ones resting now, new fills).
  function pollOrders() {
    if (state.tf !== '1m' || !state.live || O.busy || O.from == null || tab !== 'chart') return;
    var from = Date.now() - 120000;
    O.busy = true;
    api({ view: 'orders', from: from, to: Date.now() }).then(function (j) {
      O.list = O.list.filter(function (o) { return o[1] != null && o[1] < from; }).concat(j.orders || []);
      O.fills = O.fills.filter(function (f) { return f[0] < from; }).concat(j.fills || []);
      O.to = j.to; drawOrders();
    }).catch(function () {}).then(function () { O.busy = false; });
  }
  chart.timeScale().subscribeVisibleLogicalRangeChange(function () { drawOrders(); loadOrdersSoon(); });
  setInterval(drawOrders, 500);   // follows the price scale as it rescales
  orderLegend();

  // ---------- PR #66: the Tuning screen ----------
  var tab = 'chart', T = { win: 24, charts: null, busy: false };
  function small(el) {
    return LightweightCharts.createChart(el, {
      autoSize: true, layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
      grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
      rightPriceScale: { borderColor: C('line') }, timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal }, handleScroll: false, handleScale: false,
    });
  }
  function makeTuneCharts() {
    var a = small($('pnlChart')), b = small($('posChart'));
    var l = function (c, color, w, title) { return c.addLineSeries({ color: color, lineWidth: w, priceLineVisible: false, lastValueVisible: true, title: title, crosshairMarkerVisible: true, priceFormat: { type: 'price', precision: 3, minMove: 0.001 } }); };
    T.charts = { pnl: a, pos: b,
      total: l(a, C('text'), 3, 'total'), spread: l(a, C('s1'), 2, 'spread'), inventory: l(a, C('s2'), 2, 'inventory'), fees: l(a, C('s3'), 2, 'fees'),
      position: b.addLineSeries({ color: C('text'), lineWidth: 2, lineType: 1, priceLineVisible: false, title: 'BTC', priceFormat: { type: 'price', precision: 5, minMove: 0.00001 } }) };
  }
  var sgn = function (x, d) { return x == null ? '–' : (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(d == null ? 2 : d); };
  function series(t, v) { var out = []; for (var i = 0; i < t.length; i++) if (v[i] != null) out.push({ time: toChart(t[i]), value: v[i] }); return out; }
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
    c.pnl.timeScale().fitContent(); c.pos.timeScale().fitContent();
    var t = [];
    t.push(tile('Paper PnL', sgn(X.pnl) + ' $', 'spread ' + sgn(X.spread) + ' · inventory ' + sgn(X.inventory) + ' · fees −' + n(X.fees, 2), X.pnl >= 0 ? 'ok' : 'bad'));
    t.push(tile('Fills per hour', n(X.fillsPerHour, 1), X.fills + ' fills, $' + n(X.volume, 0) + ' traded'));
    t.push(tile('Fast cancels per hour', n(X.fastPerHour, 1), X.fastCancels + ' in the window'));
    t.push(tile('Time quoting', X.quotingPct == null ? '–' : X.quotingPct + '%', 'of the time'));
    t.push(tile('Quoted spread', X.spreadBps == null ? '–' : n(X.spreadBps, 1) + ' bp', 'nearest bid to nearest ask, average'));
    t.push(tile('Fill quality', X.m10 == null ? '–' : sgn(X.m10, 1) + ' bp', '10 s after a fill; 1 s: ' + (X.m1 == null ? '–' : sgn(X.m1, 1) + ' bp'), X.m10 == null ? '' : X.m10 >= 0 ? 'ok' : 'bad'));
    t.push(tile('Largest position', n(X.maxAbs, 5) + ' BTC', d.limit ? 'limit ' + n(d.limit, 5) + ' BTC (' + Math.round(100 * X.maxAbs / d.limit) + '%)' : 'limit unknown'));
    $('ttiles').innerHTML = t.join('');
    hist('h1', 'h1cap', d.marks.map(function (m) { return m[4]; }).filter(function (v) { return v != null; }), 'After 1 s');
    hist('h10', 'h10cap', d.marks.map(function (m) { return m[5]; }).filter(function (v) { return v != null; }), 'After 10 s');
    var rows = ['<tr><th>Hour (UTC+1)</th><th>Fills</th><th>Fast cancels</th><th>Quoting</th><th>Quoted spread</th><th>10 s move</th><th>PnL $</th><th>Max position</th></tr>'];
    d.activity.slice().reverse().forEach(function (h) {
      if (h.quotingPct == null && !h.fills) return;   // hours with nothing recorded (before PR #66, engine off)
      rows.push('<tr><td>' + fmt(h.t) + '</td><td>' + h.fills + '</td><td>' + h.fastCancels + '</td><td>' + (h.quotingPct == null ? '–' : h.quotingPct + '%') + '</td><td>' + (h.spreadBps == null ? '–' : n(h.spreadBps, 1) + ' bp') + '</td><td>' + (h.m10 == null ? '–' : sgn(h.m10, 1) + ' bp') + '</td><td>' + sgn(h.pnl, 3) + '</td><td>' + n(h.maxAbs, 5) + '</td></tr>');
    });
    if (rows.length === 1) rows.push('<tr><td colspan="8">Nothing recorded in this window yet.</td></tr>');
    $('acts').innerHTML = rows.join('');
    $('twhen').textContent = fmt(d.from) + ' → ' + fmt(d.to) + ' (UTC+1)';
  }
  function loadTune() {
    if (T.busy) return;
    T.busy = true;
    var to = Date.now();
    api({ view: 'perf', from: to - T.win * 3600000, to: to }).then(function (d) { drawTune(d); panel(d.live); msg(''); })
      .catch(function (e) { msg('Could not load: ' + e.message); }).then(function () { T.busy = false; });
  }
  [].forEach.call(document.querySelectorAll('#wins button'), function (b) {
    b.onclick = function () { T.win = Number(b.dataset.win); [].forEach.call(document.querySelectorAll('#wins button'), function (x) { x.classList.toggle('on', x === b); }); loadTune(); };
  });
  [].forEach.call(document.querySelectorAll('#tabs button'), function (b) {
    b.onclick = function () {
      tab = b.dataset.tab;
      [].forEach.call(document.querySelectorAll('#tabs button'), function (x) { x.classList.toggle('on', x === b); });
      $('chartView').classList.toggle('hidden', tab !== 'chart');
      $('tuneView').classList.toggle('hidden', tab !== 'tune');
      $('monView').classList.toggle('hidden', tab !== 'mon');
      if (tab === 'tune') loadTune(); else if (tab === 'mon') loadMon(true); else drawOrders();
    };
  });

  // ---------- The Monitor (PR #77; PR #78, Thierry): candles, Pro best bid/ask and the exit above; below, how far
  // the price is from the exit (%) and the position, on one time axis. Same timeframes as the Chart tab.
  var M = { tf: '1m', charts: null, busy: false, lines: [], sync: false, n: 0 };
  function makeMonCharts() {
    var opts = function (showTime) {
      return { autoSize: true, layout: { background: { color: C('bg') }, textColor: C('muted'), fontSize: 11 },
        grid: { vertLines: { color: C('grid') }, horzLines: { color: C('grid') } },
        rightPriceScale: { borderColor: C('line'), minimumWidth: 78 }, leftPriceScale: { visible: false, borderColor: C('line') },
        timeScale: { borderColor: C('line'), timeVisible: true, secondsVisible: false, visible: showTime, rightOffset: 3, minBarSpacing: 0.5 },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal } };
    };
    var a = LightweightCharts.createChart($('monPrice'), opts(false)), b = LightweightCharts.createChart($('monPos'), opts(true));
    a.applyOptions({ localization: { priceFormatter: function (p) { return p.toFixed(1); } } });
    b.applyOptions({ leftPriceScale: { visible: true, minimumWidth: 60 } });
    M.charts = { a: a, b: b,
      candles: a.addCandlestickSeries({ upColor: C('buy'), downColor: C('sell'), borderVisible: false, wickUpColor: C('buy'), wickDownColor: C('sell'), priceLineVisible: false, lastValueVisible: false }),
      bid: a.addLineSeries({ color: C('buy'), lineWidth: 1, lineType: 1, lineStyle: 1, priceLineVisible: false, lastValueVisible: true, title: 'bid', crosshairMarkerVisible: false }),
      ask: a.addLineSeries({ color: C('sell'), lineWidth: 1, lineType: 1, lineStyle: 1, priceLineVisible: false, lastValueVisible: true, title: 'ask', crosshairMarkerVisible: false }),
      entry: a.addLineSeries({ color: C('muted'), lineWidth: 1, lineStyle: 2, lineType: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }),
      exit: a.addLineSeries({ color: C('text'), lineWidth: 3, lineType: 1, priceLineVisible: false, lastValueVisible: true, title: 'exit' }),
      // PR #78 (Thierry): bid and ask are each bar's close, so each exit fill is drawn as a dot at its own price
      hits: a.addLineSeries({ color: C('text'), lineVisible: false, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }),
      gap: b.addLineSeries({ color: C('text'), lineWidth: 2, lineType: 1, priceLineVisible: false, lastValueVisible: true, title: '%', priceFormat: { type: 'price', precision: 3, minMove: 0.001 } }),
      pos: b.addLineSeries({ color: C('muted'), lineWidth: 1, lineType: 1, priceScaleId: 'left', priceLineVisible: false, lastValueVisible: true, title: 'BTC', priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } }) };
    M.charts.zero = M.charts.gap.createPriceLine({ price: 0, color: C('line'), lineWidth: 1, lineStyle: 0, axisLabelVisible: false, title: '' });
    // The two charts share one axis: the same bars in both, and a move in one moves the other.
    var link = function (from, to) {
      from.timeScale().subscribeVisibleLogicalRangeChange(function (r) { if (M.sync || !r) return; M.sync = true; to.timeScale().setVisibleLogicalRange(r); M.sync = false; });
    };
    link(a, b); link(b, a);
  }
  // The exit's side follows the position: long -> a sell exit (the ask's red), short -> a buy exit (the bid's blue).
  function monRows(d) {
    var out = [];
    for (var i = 0; i < d.t.length; i++) {
      var q = d.pos ? d.pos[i] : null, x = d.exit ? d.exit[i] : null, bid = d.bid[i], ask = d.ask[i];
      var mid = bid != null && ask != null ? (bid + ask) / 2 : d.c[i];
      var side = x == null || !q ? 0 : q > 0 ? -1 : 1;   // -1 = sell exit, +1 = buy exit
      var gap = side && mid ? (side < 0 ? (x - mid) / mid : (mid - x) / mid) * 100 : null;
      out.push({ t: toChart(d.t[i]), exit: side ? x : null, side: side, gap: gap == null ? null : Math.round(gap * 1000) / 1000, pos: q, entry: d.entry ? d.entry[i] : null });
    }
    return out;
  }
  function barStart(t, bar) { return Math.floor((t + TZ * 1000) / bar) * bar - TZ * 1000; }
  function drawMon(d, first) {
    if (!M.charts) makeMonCharts();
    var c = M.charts, keep = first ? null : c.a.timeScale().getVisibleLogicalRange(), R = monRows(d);
    var ser = function (v) { return d.t.map(function (t, i) { return v[i] == null ? { time: toChart(t) } : { time: toChart(t), value: v[i] }; }); };
    c.candles.setData(d.t.map(function (_, i) { return candle(d, i); }));
    c.bid.setData(ser(d.bid)); c.ask.setData(ser(d.ask));
    c.exit.setData(R.map(function (r) { return r.exit == null ? { time: r.t } : { time: r.t, value: r.exit, color: r.side < 0 ? C('sell') : C('buy') }; }));
    c.entry.setData(R.map(function (r) { return r.entry == null || r.exit == null ? { time: r.t } : { time: r.t, value: r.entry }; }));
    c.gap.setData(R.map(function (r) { return r.gap == null ? { time: r.t } : { time: r.t, value: r.gap, color: r.side < 0 ? C('sell') : C('buy') }; }));
    c.pos.setData(R.map(function (r) { return r.pos == null ? { time: r.t } : { time: r.t, value: r.pos }; }));
    // Exit fills: a dot at the fill's price in its bar (the last one when a bar has several); a sell exit
    // (long closed) red, a buy exit (short closed) blue. The other fills keep their arrows.
    var hit = {};
    (d.fills || []).forEach(function (f) { if (f[4] === 1) hit[toChart(barStart(f[0], d.bar))] = f; });
    var ht = Object.keys(hit).map(Number).sort(function (x, y) { return x - y; });
    c.hits.setData(ht.map(function (t) { return { time: t, value: hit[t][2] }; }));
    c.hits.setMarkers(ht.map(function (t) { return { time: t, position: 'inBar', shape: 'circle', size: 1.4, color: hit[t][1] > 0 ? C('buy') : C('sell') }; }));
    c.candles.setMarkers(markers({ bar: d.bar, fills: (d.fills || []).filter(function (f) { return f[4] !== 1; }) }).map(function (m) { if (!/^\d+$/.test(m.text)) m.text = ''; return m; }));   // counts only, no prices
    M.lines.forEach(function (l) { c.pos.removePriceLine(l); });
    var lim = d.live && d.live.paper ? d.live.paper.limit : null;
    M.lines = lim ? [lim, -lim].map(function (v) { return c.pos.createPriceLine({ price: v, color: C('muted'), lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' }); }) : [];
    if (keep && d.t.length === M.n) c.a.timeScale().setVisibleLogicalRange(keep);
    else { var n = d.t.length; if (n > 120) c.a.timeScale().setVisibleLogicalRange({ from: n - 120, to: n + 3 }); else c.a.timeScale().fitContent(); }
    M.n = d.t.length;
    var withExit = R.some(function (r) { return r.exit != null; });
    $('mnote').textContent = !d.t.length ? 'No recorded data in this window yet.' : withExit ? 'Drag or pinch to see earlier bars.' : 'No exit in this window (flat the whole time, or before PR #77, when the exit price was not recorded yet).';
    $('mwhen').textContent = M.tf + ' · ' + fmt(d.from) + ' → ' + fmt(d.to) + ' (UTC+1)';
  }
  function loadMon(first) {
    if (M.busy) return;
    M.busy = true;
    var to = Date.now();
    api({ tf: M.tf, from: to - WINDOW[M.tf], to: to, lite: 1 }).then(function (d) { drawMon(d, first); msg(''); })
      .catch(function (e) { msg('Could not load: ' + e.message); }).then(function () { M.busy = false; });
  }
  [].forEach.call(document.querySelectorAll('#mtfs button'), function (b) {
    b.onclick = function () { M.tf = b.dataset.mtf; [].forEach.call(document.querySelectorAll('#mtfs button'), function (x) { x.classList.toggle('on', x === b); }); loadMon(true); };
  });

  // ---------- PR #66: the live push, 4 frames a second (250 ms) ----------
  // One WebSocket to the engine, opened with a short ticket from /app/data. Each frame moves the last candle,
  // the lines, the paper orders resting now, and adds new fills and ended orders. If it drops or goes quiet,
  // the page polls every second until it is back.
  var W = { ws: null, ticket: null, open: false, retry: 0, last: 0, timer: null };
  function wsTicket(t) { W.ticket = t; if (!W.ws && !W.timer) connect(); }
  function pushing() { return W.open && Date.now() - W.last < 3000; }
  function pushBadge() { $('push').textContent = state.live ? (pushing() ? '· 4 updates a second' : '· updates every second') : ''; }
  function connect() {
    W.timer = null;
    if (W.ws || !W.ticket || !window.WebSocket) return;
    var ws;
    try { ws = new WebSocket((location.protocol === 'http:' ? 'ws://' : 'wss://') + location.host + '/app/ws?ticket=' + encodeURIComponent(W.ticket)); } catch (e) { return; }
    W.ws = ws;
    ws.onopen = function () { W.open = true; W.retry = 0; };
    ws.onmessage = function (e) { W.last = Date.now(); try { onPush(JSON.parse(e.data)); } catch (x) {} };
    ws.onclose = function () { W.ws = null; W.open = false; pushBadge(); W.retry = Math.min(W.retry + 1, 5); W.timer = setTimeout(connect, 2000 * W.retry); };
  }
  function onPush(p) {
    if (!p || p.k !== 'p' || tab !== 'chart' || !state.live || !state.data) return;
    var d = state.data, bar = d.bar, t = p.at || p.t, n = d.t.length;
    var b = Math.floor((t + TZ * 1000) / bar) * bar - TZ * 1000, last = n ? d.t[n - 1] : -Infinity;
    if (b >= last && t <= Date.now() + 5000) {
      var j = n - 1;
      if (b > last) {
        d.t.push(b); ['o', 'h', 'l', 'c'].concat(lines).forEach(function (k) { d[k].push(null); });
        j = n; d.o[j] = n ? d.c[n - 1] : null;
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
      try { S.fair.update(candle(d, j)); lines.forEach(function (k) { S[k].update(pt(d, k, j)); }); } catch (e) {}
    }
    if (p.fills && p.fills.length) {
      p.fills.forEach(function (x) { d.fills.push(x); O.fills.push(x); });
      S.fair.setMarkers(markers(d));
    }
    if (p.resting) O.list = O.list.filter(function (o) { return o[1] != null; }).concat(p.orders || [], p.resting);
    drawOrders();
    pushBadge();
  }

  load();
  var sec = 0;
  setInterval(function () {
    if (tab !== 'chart') return;
    pushBadge();
    if (!pushing() || ++sec % 5 === 0) { poll(); pollOrders(); }   // with the push on: every 5 s (panel, checks)
  }, 1000);
  setInterval(function () { if (tab === 'tune') loadTune(); }, 15000);
  setInterval(function () { if (tab === 'mon') loadMon(false); }, 10000);
})();
</script>
</body></html>`;
