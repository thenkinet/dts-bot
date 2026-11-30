// dashboard-page.js: the trade dashboard page (PR #63; timeframes and UTC+1 in PR #65), a Telegram Mini App served at /app. READ-ONLY.
// The page holds no data and no secret: it asks /app/data with Telegram's signed launch data, which only the
// owner's Telegram account can produce. It has no button that trades.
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
  --book:#9a9a9a;--fair:#257de0;--perp:#f47230;--paper:#00a383;--buy:#008a17;--sell:#ec4647;--ok:#008a17;--bad:#c62d2e}
:root[data-theme="dark"]{color-scheme:dark;--bg:#191919;--card:#242424;--text:#efefef;--muted:#9c9c9c;--grid:#2b2b2b;--line:#3a3a3a;
  --book:#7d7d7d;--fair:#338ced;--perp:#e76624;--paper:#00a888;--buy:#0aac23;--sell:#eb6263;--ok:#0aac23;--bad:#eb6263}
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
#msg{padding:24px 0;text-align:center;color:var(--muted)}
#msg:empty{display:none}
</style>
</head><body>
<div class="wrap">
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
  <div class="when" id="when"></div>
  <div class="legend">
    <span><i class="sw" style="border-color:var(--buy)"></i><i class="sw" style="border-color:var(--sell);margin-left:-4px"></i>Fair price (VAMP) candles</span>
    <span><i class="sw" style="border-color:var(--book)"></i>Paradex best bid / ask</span>
    <span><i class="sw" style="border-color:var(--perp)"></i>Binance perp</span>
    <span><i class="sw dash" style="border-color:var(--paper)"></i>Paper quotes (nearest bid / ask)</span>
    <span style="color:var(--buy)">▲ paper buy</span><span style="color:var(--sell)">▼ paper sell</span><span>● exit fill</span>
  </div>
  <div id="chart"><div id="hover"></div></div>
  <div id="msg"></div>
  <div class="grid" id="tiles"></div>
  <div class="feeds" id="feeds"></div>
  <div class="note">Times in UTC+1. Read-only. Paper orders only: nothing on this page reaches Paradex. Paper fills assume any trade through our price would have hit us (a rough guide). Paper position and PnL count from the engine's last start; a deploy restarts them. Real fills will show in this same view later. History: 7 days are kept, so 1D shows at most 8 candles.</div>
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

  var state = { tf: '1m', live: true, to: null, data: null, busy: false };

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
        text: x.n > 1 ? String(x.n) : (x.buy ? 'B ' : 'S ') + x.px.toFixed(1) };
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
  }

  // Live: the last bar (and any new one) again, every 3 s.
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
  }

  function load() {
    if (state.busy) return;
    state.busy = true;
    var to = state.live ? Date.now() : state.to, from = to - WINDOW[state.tf];
    $('when').textContent = state.tf + ' · ' + (state.live ? 'live, ' : '') + fmt(from) + ' → ' + fmt(to) + ' (UTC+1)';
    api({ tf: state.tf, from: from, to: to }).then(function (d) { draw(d); panel(d.live); })
      .catch(function (e) { msg('Could not load: ' + e.message); })
      .then(function () { state.busy = false; buttons(); });
  }
  function poll() {
    if (!state.live || state.busy || !state.data) return;
    state.busy = true;
    var t = state.data.t, from = t.length ? t[t.length - 1] : Date.now() - BAR[state.tf];
    api({ tf: state.tf, from: from, to: Date.now() })
      .then(function (d) { append(d); panel(d.live); })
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
    var p = L.paper, t = [];
    t.push(tile('Bot', L.paused == null ? '?' : L.paused ? 'Paused' : 'Running', L.paused ? 'no real orders' : 'signals can trade', L.paused ? '' : 'ok'));
    if (p) {
      t.push(tile('Paper position', n(p.position, 5) + ' BTC', 'paper only'));
      t.push(tile('Paper PnL', (p.pnl >= 0 ? '+' : '') + n(p.pnl, 2) + ' $', 'after ' + n(p.fees, 3) + ' $ fees', p.pnl >= 0 ? 'ok' : 'bad'));
      t.push(tile('Paper fills', String(p.fills), '$' + n(p.volume, 0) + ' traded, since ' + dur(p.upMs) + ' ago'));
      t.push(tile('Quoting (paper)', p.quoting ? 'Yes' : 'No', p.quoting ? 'nearest ' + n(p.halfBps) + ' bp from centre' : esc((p.reasons || []).join('; ')), p.quoting ? 'ok' : 'bad'));
      if (p.params) t.push(tile('Parameters', esc(p.params.src), 'q* ' + n(p.params.qstar, 2) + ', ω ' + n(p.params.omega, 2) + ', κ ' + n(p.params.kappa, 0)));
    } else t.push(tile('Paper quoting', 'Off', 'QUOTING is not "shadow"'));
    if (L.bbo) t.push(tile('Paradex best', n(L.bbo.bid) + ' / ' + n(L.bbo.ask), 'fair ' + n(L.fair) + (L.perp ? ' · perp ' + n(L.perp) : '')));
    $('tiles').innerHTML = t.join('');
    var f = ['<div><b>Feeds</b><span>' + (L.gate ? (L.gate.ok ? '<span class="ok">quoting allowed</span>' : '<span class="bad">quoting blocked</span>') : '') + '</span></div>'];
    Object.keys(L.feeds || {}).forEach(function (k) {
      var x = L.feeds[k];
      f.push('<div><span>' + (x.fresh ? '<span class="ok">● </span>' : '<span class="bad">● </span>') + esc(x.label) + '</span><span>' + (x.fresh ? 'live' : 'stale') + ', last ' + dur(x.sinceMs) + ' ago</span></div>');
    });
    if (L.paradexState) f.push('<div><span>Paradex state</span><span>' + esc(L.paradexState) + '</span></div>');
    f.push('<div><span>Updated</span><span>' + hms(L.at) + ' UTC+1' + '</span></div>');
    $('feeds').innerHTML = f.join('');
  }

  function buttons() {
    [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) { b.classList.toggle('on', b.dataset.tf === state.tf); });
    $('fwd').disabled = state.live;
  }
  [].forEach.call(document.querySelectorAll('#tfs button[data-tf]'), function (b) {
    b.onclick = function () { state.tf = b.dataset.tf; state.live = true; state.data = null; load(); };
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

  load();
  setInterval(poll, 3000);
})();
</script>
</body></html>`;
