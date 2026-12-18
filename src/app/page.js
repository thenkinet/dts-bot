// page.js: the DTS app page at /m, its home-screen description and icon (PR #109).
// No outside script, font or image: everything is served by our own Worker.
// Colour-blind rule: blue and red only; every state is also said in words.

// 512 px icon: white "DTS" and rising bars on blue.
const ICON_B64 = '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';
export const ICON_PNG = Uint8Array.from(atob(ICON_B64), (c) => c.charCodeAt(0));

// start_url /app: the home-screen icon opens the dashboard; without a sign-in, the dashboard sends you to /m.
export const MANIFEST = JSON.stringify({
  name: 'DTS', short_name: 'DTS', id: '/app', start_url: '/app', scope: '/', display: 'standalone',
  background_color: '#ffffff', theme_color: '#1f4fa0',
  icons: [{ src: '/m/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' }],
});

// PR #111: the service worker. Every push shows a notification (iOS drops a subscription that receives pushes
// without showing them), then tells the bot "shown" (the daily test relies on it). A tap marks it seen (stops a
// CRITICAL's reminders) and opens the inbox.
export const SW_JS = String.raw`
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
function tell(path, id) {
  if (!id) return Promise.resolve();
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }), credentials: 'same-origin' }).catch(function () {});
}
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: 'DTS', body: e.data ? e.data.text() : '' }; }
  var shown = self.registration.showNotification(d.title || 'DTS', {
    body: d.body || '', icon: '/m/icon.png', badge: '/m/icon.png', tag: d.id || undefined, renotify: Boolean(d.id),
    data: { id: d.id || null, url: d.url || '/m#inbox' },
  });
  e.waitUntil(shown.then(function () { return tell('/m/api/push/ack', d.id); }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var d = e.notification.data || {};
  e.waitUntil(Promise.all([tell('/m/api/push/seen', d.id), self.clients.openWindow(d.url || '/m#inbox')]));
});
`;

export const APP_HTML = String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>DTS</title>
<link rel="manifest" href="/m/manifest.webmanifest">
<link rel="apple-touch-icon" href="/m/icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="DTS">
<meta name="theme-color" content="#1f4fa0">
<style>
:root{color-scheme:light;--bg:#ffffff;--card:#f3f5f9;--text:#191919;--muted:#5f6670;--line:#d5dae3;--blue:#1f4fa0;--red:#c62828}
@media (prefers-color-scheme: dark){:root{color-scheme:dark;--bg:#16181c;--card:#22262d;--text:#eef0f3;--muted:#9aa2ad;--line:#353b45;--blue:#5b8fe0;--red:#ef6a6a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 -apple-system,system-ui,sans-serif}
.wrap{max-width:520px;margin:0 auto;padding:calc(20px + env(safe-area-inset-top)) 16px 32px}
h1{font-size:24px;margin:0 0 4px;color:var(--blue)}
.sub{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin:12px 0}
button,.btn{display:block;width:100%;font:inherit;font-weight:600;padding:13px;border-radius:10px;border:0;background:var(--blue);color:#fff;cursor:pointer;text-align:center;text-decoration:none}
button.plain{background:transparent;color:var(--blue);border:1px solid var(--line)}
button.danger{background:transparent;color:var(--red);border:1px solid var(--red);width:auto;display:inline-block;padding:6px 10px;font-weight:500}
input{width:100%;font:inherit;padding:11px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text);margin:8px 0}
.msg{margin:12px 0;font-weight:600}.msg.bad{color:var(--red)}.msg.ok{color:var(--blue)}
.muted{color:var(--muted);font-size:14px}
ol{padding-left:20px;margin:6px 0}li{margin:4px 0}
.row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.hide{display:none}
details summary{cursor:pointer;color:var(--blue);margin-top:14px}
.item{padding:8px 0;border-top:1px solid var(--line);font-size:14px}.item:first-child{border-top:0}
.item .lv{font-weight:700}.item.critical .lv{color:var(--red)}.item.warning .lv{color:var(--text)}.item.info .lv{color:var(--blue)}
.item .tx{white-space:pre-wrap;word-break:break-word}.item button{margin-top:6px}
.state{font-weight:600}.state.on{color:var(--blue)}.state.off{color:var(--red)}
.btns{display:flex;gap:8px;margin-top:10px}.btns button{flex:1}
.seg{display:flex;gap:6px;margin:12px 0}.seg button{padding:9px;background:var(--card);color:var(--text);border:1px solid var(--line)}.seg button.on{background:var(--blue);color:#fff;border-color:var(--blue)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}.grid button{padding:10px 6px;font-size:15px}
.card.risk{border-color:var(--red)}.card.risk b{color:var(--red)}
.grid button.r{background:transparent;color:var(--red);border:1px solid var(--red)}.grid button.r.arm{background:var(--red);color:#fff}
select{font:inherit;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--text)}
.opts{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px;font-size:14px}
pre.ans{white-space:pre;overflow-x:auto;font:12px/1.35 ui-monospace,Menlo,monospace;margin:8px 0 0;-webkit-overflow-scrolling:touch}
.ansText{white-space:pre-wrap;word-break:break-word;font-size:14px;margin-top:8px}
a.dl{display:block;text-align:center;padding:10px 6px;border-radius:10px;border:1px solid var(--blue);color:var(--blue);text-decoration:none;font-weight:600;font-size:15px}
</style></head><body>
<div class="wrap">
  <h1>DTS</h1>
  <p class="sub" id="sub">Your trading bot, on your phone.</p>
  <div id="msg" class="msg"></div>

  <div id="v-chrome" class="card hide">
    <b>Please use Safari for DTS</b>
    <p class="muted">You are in Chrome (or another browser). On iPhone, Chrome keeps passkeys in Google Password Manager with a Google PIN, not Face ID, and the home-screen app cannot use them. Safari saves the passkey in Apple Passwords with Face ID. You can keep Chrome for everything else.</p>
    <ol><li>Tap <b>Copy link</b> below.</li><li>Open <b>Safari</b>, tap the address bar, paste, go.</li><li>Tap <b>Set up with Face ID</b>, then Share → Add to Home Screen.</li></ol>
    <button id="b-copy">Copy link</button>
  </div>

  <div id="v-setup" class="hide">
    <div class="card">
      <b id="setup-title">Set up DTS on this iPhone</b>
      <p class="muted" id="setup-text">Face ID creates a passkey, saved in Apple Passwords. No password to type, and nothing secret is kept by the bot.</p>
      <p class="muted" id="tg-hint">If this page opened inside Telegram, tap <b>⋯</b> then <b>Open in Safari</b> first.</p>
      <button id="b-enrol">Set up with Face ID</button>
      <p class="muted desk-only hide">Chrome asks where to keep the passkey: choose <b>iCloud Keychain</b> (Touch ID or your Mac password) or <b>Google Password Manager</b>. Both work.</p>
    </div>
  </div>

  <div id="v-signin" class="hide">
    <div class="card">
      <button id="b-login">Sign in with Face ID</button>
      <div class="desk-only hide">
        <p class="muted">Chrome opens a small window. Either:</p>
        <ol class="muted"><li>pick your <b>DTS</b> passkey and confirm with Touch ID or your Mac password, or</li>
          <li>choose <b>Use a phone or tablet</b> (or <b>iPhone, iPad or Android device</b>), scan the square code with your iPhone camera, and confirm with Face ID. Bluetooth must be on, on both.</li></ol>
        <p class="muted">Neither works? Use <b>Add a device</b> in the DTS app on your iPhone (below).</p>
      </div>
    </div>
  </div>

  <div id="v-new" class="hide">
    <div class="card">
      <b>Not set up yet</b>
      <ol><li>Open the DTS app on your iPhone, tap <b>Alerts &amp; settings</b>, then <b>Add a device</b> (Face ID).</li><li>Open the link it gives on the new device (works once, for 10 minutes).</li></ol>
      <p class="muted">Lost every device? Use <b>Backup: set up with the Admin token</b> below (Admin token from Apple Passwords).</p>
    </div>
  </div>

  <div id="v-home" class="hide">
    <a class="btn" href="/app">Open dashboard</a>
    <div class="seg"><button id="s-cmd">Commands</button><button id="s-alerts">Alerts &amp; settings</button></div>

    <div id="p-cmd" class="hide">
      <div class="card"><b>Look</b> <span class="muted">(read-only, one tap)</span>
        <div class="opts">Period <select id="o-period"><option value="">24 h</option><option value="7d">7 days</option></select>
          Book <select id="o-book"><option value="">Pro only</option><option value="rpi">Pro + RPI</option><option value="nohang">No hanging exit</option><option value="rpi nohang">Pro + RPI, no hang</option></select></div>
        <div class="grid">
          <button data-cmd="status">Status</button><button data-cmd="feed">Live feed</button>
          <button data-cmd="quotes">Quotes</button><button data-cmd="strategies">Strategies</button><button data-cmd="spread">Spread</button>
          <button data-cmd="latency">Latency</button><button data-cmd="version">Version</button>
          <button data-cmd="oi">Open interest</button><button data-cmd="binance">Binance (~10 s)</button>
          <button data-cmd="egress">Egress (~6 s)</button><button data-cmd="placeprobe">Place probe</button><button data-cmd="rtt">Round trips</button>
          <button data-cmd="archive">Archive</button><button data-cmd="depthsize">Depth size</button><button data-cmd="logs">Logs</button><button data-cmd="incidents">Black box</button><button data-cmd="cro">CRO</button><button data-cmd="propr">Propr</button><button data-cmd="leader">Engine slot</button>
        </div>
      </div>
      <div class="card" id="answer-card"><b id="ans-title">Answer</b> <span class="muted" id="ans-when"></span><div id="ans"><p class="muted">Tap a command: its answer shows here.</p></div></div>
      <div class="card"><b>Studies</b> <span class="muted">(paper only, bot paused, Face ID)</span>
        <div class="opts">Hours <select id="o-hours"><option>2</option><option>6</option><option selected>12</option></select></div>
        <div class="grid"><button data-cmd="replay">Replay</button><button data-cmd="flow">Flow study</button></div>
        <p class="muted">About a minute. The table lands below, kept 7 days.</p>
        <div id="results"></div>
      </div>
      <div class="card"><b>Download recorded data</b> <span class="muted">(gzip CSV)</span>
        <div class="opts">Hours <select id="o-dlh"><option>1</option><option selected>2</option><option>6</option><option>12</option></select></div>
        <div class="grid"><a class="dl" id="dl-rows" href="#">100 ms rows</a><a class="dl" id="dl-trades" href="#">Paradex trades</a></div>
      </div>
      <div class="card risk"><b>Risk actions</b> <span class="muted">(tap twice, then Face ID; noted in the inbox)</span>
        <div class="grid">
          <button class="r" data-cmd="killall" data-label="Halt + cancel all">Halt + cancel all</button>
          <button class="r" data-cmd="flatten" data-label="Close positions">Close positions</button>
          <button class="r" data-cmd="resume" data-label="Resume (lift halt)">Resume (lift halt)</button>
          <button class="r" data-cmd="check" data-label="Check (tiny order)">Check (tiny order)</button>
          <button class="r" data-cmd="leader" data-args="home" data-label="Engine back to home slot (pauses)">Engine back to home slot (pauses)</button>
        </div>
        <div class="opts">Latency test <select id="o-lt"><option value="">Pro</option><option value="retail">Retail</option><option value="rules">Paradex rules</option><option value="cod">Cancel on disconnect</option></select>
          cycles <select id="o-ltn"><option>3</option><option selected>5</option><option>10</option><option>20</option><option>50</option></select></div>
        <div class="grid"><button class="plain" data-cmd="latencytest">What it does</button><button class="r" data-cmd="latencytest" data-go="1" data-label="Run (real orders)">Run (real orders)</button></div>
      </div>
    </div>

    <div id="p-alerts">
    <div class="card" id="install">
      <b>Put DTS on your home screen</b>
      <ol><li>Tap the <b>Share</b> button in Safari.</li><li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open DTS from the new icon and tap <b>Sign in with Face ID</b>.</li></ol>
    </div>
    <div class="card"><b>Alerts on this phone</b>
      <p><span id="push-state" class="state">Checking…</span></p>
      <p class="muted" id="push-hint"></p>
      <div class="btns"><button id="b-push" class="hide">Turn on alerts</button><button id="b-test" class="plain hide">Send a test alert</button></div>
      <p class="muted" id="hb-line"></p>
      <p class="muted">● CRITICAL buzzes and comes back every 5 min (3 times) until you tap it. ▲ WARNING buzzes once. ■ INFO waits in the inbox. To get CRITICAL at night: Settings → Focus → (your Focus) → Apps → add DTS.</p>
    </div>
    <div class="card" id="inbox"><b>Inbox</b> <span class="muted">(30 days, times UTC+1)</span><div id="items"><p class="muted">Nothing yet.</p></div></div>
    <div class="card" id="add-dev"><b>Add a device</b> <span class="muted">(your Mac in Chrome, another browser)</span>
      <p class="muted">Makes a one-time link (10 minutes, Face ID first). Open it on the new device and set up a passkey there. No Telegram needed.</p>
      <button id="b-link">Add a device</button>
      <div id="link-box" class="hide">
        <p class="muted">Send it to the device, then open it there in Chrome:</p>
        <p class="ansText" id="link-text" style="word-break:break-all"></p>
        <div class="btns"><button id="b-link-copy">Copy link</button><button id="b-link-share" class="plain">Share (AirDrop)</button></div>
        <p class="muted" id="link-until"></p>
        <p class="muted">Copy link on the iPhone, then on the Mac click Chrome's address bar and press ⌘V: the same Apple ID passes it across (Handoff). Or Share, then AirDrop to the Mac.</p>
      </div>
    </div>
    <div class="card"><b>Passkeys allowed to sign in</b><div id="keys"></div>
      <p class="muted">Removing one asks for Face ID. Lost phone: remove it here from another device, or change ADMIN_TOKEN in Cloudflare to sign every device out.</p></div>
    <button class="plain" id="b-out">Sign out on this device</button>
    </div>
    <button id="b-confirm" class="hide">Confirm with Face ID</button>
  </div>

  <details id="v-admin" class="hide"><summary>Backup: set up with the Admin token</summary>
    <p class="muted">Copy it from Apple Passwords (website dts.bot). It is checked once and not stored on this phone.</p>
    <input id="admin" type="password" autocomplete="off" placeholder="Admin token">
    <button class="plain" id="b-admin">Set up with the Admin token</button>
  </details>
</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var say = function (t, ok) { var m = $('msg'); m.textContent = t || ''; m.className = 'msg ' + (ok ? 'ok' : 'bad'); };
  var show = function (ids) { ['v-setup', 'v-signin', 'v-new', 'v-home', 'v-admin'].forEach(function (v) { $(v).classList.toggle('hide', ids.indexOf(v) < 0); }); };
  var b2u = function (b) { var s = '', a = new Uint8Array(b); for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  var u2b = function (s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var bin = atob(s), a = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; };
  var post = function (path, body) {
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || ('HTTP ' + r.status)); e.j = j; throw e; } return j; }); });
  };
  // Shown in full, so a failure on the phone can be diagnosed from a screenshot.
  // PR #162: a computer (Chrome on the Mac) or a phone. On a computer the words say "passkey", not Face ID.
  var ua = navigator.userAgent || '';
  var phoneUA = /iPhone|iPad|iPod|Android/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  var FACEW = phoneUA ? 'Face ID' : 'your passkey';
  var deviceName = function () {
    var dev = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Computer';
    var br = /Edg\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : 'Safari';
    return dev === 'iPhone' && br === 'Safari' ? 'iPhone' : dev + ' (' + br + ')';
  };
  if (!phoneUA) {
    [].forEach.call(document.querySelectorAll('.desk-only'), function (el) { el.classList.remove('hide'); });
    $('setup-title').textContent = 'Set up DTS on this computer';
    $('setup-text').textContent = 'This creates a passkey for DTS on this computer. No password to type, and nothing secret is kept by the bot.';
    $('b-enrol').textContent = 'Set up with a passkey';
    $('b-login').textContent = 'Sign in with a passkey';
    $('b-confirm').textContent = 'Confirm with your passkey';
    $('sub').textContent = 'Your trading bot, on this computer.';
  }
  var why = function (e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return FACEW.charAt(0).toUpperCase() + FACEW.slice(1) + ' did not finish (' + e.name + (e.message ? ': ' + e.message : '') + '). Tap the button again.';
    return (e && e.message) || String(e);
  };

  // A setup link carries its one-time code after "#": read it, then wipe it from the address bar.
  var setup = null, h = /[#&]setup=([A-Za-z0-9_-]{20,64})/.exec(location.hash || '');
  if (h) { setup = h[1]; try { history.replaceState(null, '', '/m'); } catch (e) {} }
  if (!window.PublicKeyCredential) say('This browser cannot use passkeys. Use Chrome or Safari, up to date.');
  if (standalone) $('tg-hint').classList.add('hide');
  // PR #111: Chrome / Firefox / Edge on iPhone (CriOS / FxiOS / EdgiOS): passkeys there do not reach Apple Passwords
  // or the home-screen app. Ask for Safari, with the same one-time link ready to paste.
  var otherBrowser = !standalone && /CriOS|FxiOS|EdgiOS/.test(navigator.userAgent || '');
  if (otherBrowser) $('v-chrome').classList.remove('hide');
  $('b-copy').onclick = function () {
    var link = location.origin + '/m' + (setup ? '#setup=' + setup : '');
    var done = function () { say('Link copied. Now open Safari and paste it in the address bar.', true); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done, function () { say('Copy failed. In Safari, open: ' + link); });
    else say('In Safari, open: ' + link);
  };

  // PR #110: Safari on iPhone runs Face ID only when the passkey request starts DIRECTLY from the tap. A network
  // call between the tap and the request (as in PR #109) makes iOS refuse it ("timed out"). So the request is
  // fetched from the bot BEFORE the tap, and the tap starts Face ID at once. A prepared request is renewed every
  // 4 minutes (the bot accepts it for 5).
  var prep = null, prepTimer = null;
  function prepare(kind, cred) {
    clearTimeout(prepTimer);
    prep = { kind: kind, cred: cred, ready: false };
    var mine = prep;
    return post(kind === 'enrol' ? '/m/api/enrol/start' : '/m/api/login/start', cred || {}).then(function (s) {
      if (prep !== mine) return;
      var o = s.options;
      o.challenge = u2b(o.challenge);
      if (kind === 'enrol') {
        o.user.id = u2b(o.user.id);
        o.excludeCredentials = (o.excludeCredentials || []).map(function (c) { return { type: c.type, id: u2b(c.id) }; });
      }
      mine.s = s; mine.o = o; mine.ready = true;
      prepTimer = setTimeout(function () { if (prep === mine) prepare(kind, cred); }, 4 * 60000);
    }).catch(function (e) { if (prep === mine) { prep = null; say(e.message || String(e)); } throw e; });
  }
  // Called straight from the tap: no await before navigator.credentials.
  function faceId(kind) {
    var p = prep;
    if (!p || p.kind !== kind || !p.ready) { say('Getting ready, tap again in a second.'); if (!p || p.kind !== kind) prepare(kind, p && p.cred).catch(function () {}); return null; }
    say('');
    clearTimeout(prepTimer); prep = null;
    var req = kind === 'enrol' ? navigator.credentials.create({ publicKey: p.o }) : navigator.credentials.get({ publicKey: p.o });
    return req.then(function (c) {
      if (kind === 'enrol') return post('/m/api/enrol/finish', { challengeId: p.s.challengeId, id: b2u(c.rawId), clientDataJSON: b2u(c.response.clientDataJSON), attestationObject: b2u(c.response.attestationObject), name: deviceName() });
      return post('/m/api/login/finish', { challengeId: p.s.challengeId, id: b2u(c.rawId), clientDataJSON: b2u(c.response.clientDataJSON), authenticatorData: b2u(c.response.authenticatorData), signature: b2u(c.response.signature) });
    }).catch(function (e) {
      // PR #111: "The object is in an invalid state" = InvalidStateError: this iPhone already holds a DTS passkey
      // (the bot listed it as "already set up"), e.g. from an earlier try. Nothing to set up: offer sign-in.
      if (kind === 'enrol' && e && e.name === 'InvalidStateError') {
        setup = null;
        show(['v-signin']); $('sub').textContent = phoneUA ? 'Already set up on this iPhone.' : 'This computer already has your DTS passkey.';
        say(phoneUA ? 'This iPhone already has its DTS passkey, so no new setup is needed. Tap Sign in with Face ID.' : 'This computer already has your DTS passkey (for example from iCloud Keychain), so no new setup is needed. Click Sign in with a passkey.', true);
        prepare('login').catch(function () {});
        throw e;
      }
      say(why(e));
      prepare(kind, p.cred).catch(function () {});   // ready for the next tap
      throw e;
    });
  }

  // ---- PR #111: alerts on this phone ----
  // Like Face ID, iOS asks "Allow notifications?" only when the request starts straight from a tap: the service
  // worker and our key are made ready before it.
  var swReg = null, pushKey = null;
  var fmt = function (t) { var d = new Date(t + 3600000).toISOString(); return d.slice(8, 10) + '/' + d.slice(5, 7) + ' ' + d.slice(11, 16); };
  function pushSetup() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      $('push-state').textContent = 'Not available here'; $('push-state').className = 'state off';
      $('push-hint').textContent = standalone ? 'This iPhone needs iOS 16.4 or later for alerts.' : 'Alerts work only in the DTS app: open it from its home-screen icon.';
      return;
    }
    fetch('/m/api/push/key', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) { pushKey = u2b(j.key); }).catch(function () {});
    navigator.serviceWorker.register('/m/sw.js', { scope: '/' }).then(function () { return navigator.serviceWorker.ready; }).then(function (reg) {
      swReg = reg;
      return reg.pushManager.getSubscription();
    }).then(function (sub) {
      var on = sub && (!window.Notification || Notification.permission === 'granted');
      $('push-state').textContent = on ? 'On' : 'Off'; $('push-state').className = 'state ' + (on ? 'on' : 'off');
      $('b-push').classList.toggle('hide', !!on); $('b-test').classList.toggle('hide', !on);
      $('push-hint').textContent = on ? '' : (window.Notification && Notification.permission === 'denied' ? 'Notifications are blocked: Settings → Notifications → DTS → Allow.' : 'Tap Turn on alerts, then Allow.');
      if (on) post('/m/api/push/subscribe', { subscription: sub.toJSON() }).catch(function () {});   // keeps the bot in step
    }).catch(function (e) { $('push-state').textContent = 'Error: ' + (e.message || e); $('push-state').className = 'state off'; });
  }
  $('b-push').onclick = function () {
    if (!swReg || !pushKey) { say('Getting ready, tap again in a second.'); return; }
    swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKey }).then(function (sub) {
      return post('/m/api/push/subscribe', { subscription: sub.toJSON() });
    }).then(function () { say('Alerts are on. Try Send a test alert.', true); pushSetup(); loadInbox(); })
      .catch(function (e) { say('Alerts not turned on (' + (e.name || '') + (e.message ? ': ' + e.message : '') + ').'); pushSetup(); });
  };
  $('b-test').onclick = function () {
    post('/m/api/push/test').then(function (r) { say(r.sent ? 'Test sent: it should appear in a few seconds.' : 'Test not delivered (' + r.failed + ' failed, ' + r.gone + ' dropped). Tap Turn on alerts again.', !!r.sent); setTimeout(loadInbox, 4000); })
      .catch(function (e) { say(why(e)); });
  };
  function loadInbox() {
    return fetch('/m/api/push/inbox', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j.items) return;
      var hb = j.status && j.status.heartbeat;
      $('hb-line').textContent = 'Daily test alert at 08:00 UTC+1.' + (hb ? ' Last: ' + fmt(hb.at) + ', ' + (hb.ackedAt ? 'received by the phone.' : 'NOT received.') : '');
      var box = $('items'); box.innerHTML = '';
      if (!j.items.length) { box.innerHTML = '<p class="muted">Nothing yet.</p>'; return; }
      j.items.forEach(function (m) {
        var it = document.createElement('div'); it.className = 'item ' + m.level;
        var head = document.createElement('div');
        var lv = document.createElement('span'); lv.className = 'lv'; lv.textContent = (m.mark || '') + ' ' + m.level.toUpperCase();
        var meta = document.createElement('span'); meta.className = 'muted'; meta.textContent = ' · ' + fmt(m.at) + (m.deliveredAt ? ' · on phone' : '') + (m.seenAt ? ' · seen' : '');
        head.appendChild(lv); head.appendChild(meta);
        var tx = document.createElement('div'); tx.className = 'tx'; tx.textContent = m.text.replace(/^[●▲■] (CRITICAL|WARNING|INFO) · /, '');
        it.appendChild(head); it.appendChild(tx);
        if (m.level === 'critical' && !m.seenAt) {
          var b = document.createElement('button'); b.className = 'danger'; b.textContent = 'Seen (stop reminders)';
          b.onclick = function () { post('/m/api/push/seen', { id: m.id }).then(loadInbox); };
          it.appendChild(b);
        }
        box.appendChild(it);
      });
    }).catch(function () {});
  }

  // ---- PR #113: the bot's commands (same code as Telegram; answers show here) ----
  // Risk actions and the studies need Face ID in the last 5 minutes (the bot checks it too). A risk button is
  // tapped twice (armed, then go) so a stray tap does nothing; Face ID then starts straight from that tap.
  var freshUntil = 0, pendingAction = null;
  var gotFace = function () { freshUntil = Date.now() + 4.5 * 60000; prepare('login').catch(function () {}); };
  function needFace(then, text) {
    freshUntil = 0; pendingAction = then; $('b-confirm').classList.remove('hide');
    say(text || 'Confirm with ' + FACEW + ' to go on.', true);
    prepare('login').catch(function () {});
  }
  function faceThen(fn) {          // called straight from a tap
    if (Date.now() < freshUntil) { fn(); return; }
    var r = faceId('login');
    if (r) r.then(function () { gotFace(); fn(); }).catch(function () {});
  }
  function panel(which) {
    $('p-cmd').classList.toggle('hide', which !== 'cmd'); $('p-alerts').classList.toggle('hide', which !== 'alerts');
    $('s-cmd').classList.toggle('on', which === 'cmd'); $('s-alerts').classList.toggle('on', which === 'alerts');
  }
  $('s-cmd').onclick = function () { panel('cmd'); };
  $('s-alerts').onclick = function () { panel('alerts'); };
  function render(title, outs, when) {
    $('ans-title').textContent = title; $('ans-when').textContent = when || '';
    var box = $('ans'); box.innerHTML = '';
    (outs || []).forEach(function (o) {
      var el = document.createElement(o.kind === 'pre' ? 'pre' : 'div');
      el.className = o.kind === 'pre' ? 'ans' : 'ansText'; el.textContent = o.text; box.appendChild(el);
    });
  }
  function argsFor(b) {
    var c = b.getAttribute('data-cmd');
    if (c === 'spread' || c === 'latency' || c === 'incidents') return $('o-period').value;
    if (c === 'quotes') return $('o-book').value;
    if (c === 'replay' || c === 'flow') return $('o-hours').value + 'h';
    if (b.getAttribute('data-args')) return b.getAttribute('data-args');
    if (c === 'latencytest') return ($('o-lt').value ? $('o-lt').value + ' ' : '') + (b.getAttribute('data-go') ? 'go ' + $('o-ltn').value : '');
    return '';
  }
  function runCmd(c, args) {
    var title = '/' + c + (args ? ' ' + args : '');
    render(title, [{ kind: 'text', text: 'Asking the bot…' }]);
    $('answer-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return post('/m/api/cmd', { cmd: c, args: args }).then(function (r) {
      render(r.line, r.out, fmt(Date.now()) + ' UTC+1');
      if (r.job) { watchJob(r.job, 0); loadResults(); }
    }).catch(function (e) {
      if (e.j && e.j.fresh === false) { needFace(function () { runCmd(c, args); }); return; }
      if (e.j && e.j.signin) { load(); return; }
      render(title, [{ kind: 'text', text: why(e) }]);
    });
  }
  var FACE = { replay: 1, flow: 1, killall: 1, flatten: 1, resume: 1, check: 1 };
  [].forEach.call(document.querySelectorAll('#p-cmd button[data-cmd]'), function (b) {
    b.onclick = function () {
      var c = b.getAttribute('data-cmd'), args = argsFor(b), face = FACE[c] || b.getAttribute('data-go') || b.getAttribute('data-args');
      if (!face) { runCmd(c, args); return; }
      if (b.classList.contains('r') && !b.classList.contains('arm')) {   // first tap: arm for 4 s
        b.classList.add('arm'); b.textContent = 'Tap again: ' + b.getAttribute('data-label');
        setTimeout(function () { b.classList.remove('arm'); b.textContent = b.getAttribute('data-label'); }, 4000);
        return;
      }
      if (b.classList.contains('arm')) { b.classList.remove('arm'); b.textContent = b.getAttribute('data-label'); }
      faceThen(function () { runCmd(c, args); });
    };
  });
  function showResult(id) {
    return fetch('/m/api/cmd/result?id=' + encodeURIComponent(id), { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j.cmd) return j;
      render(j.cmd, [{ kind: j.state === 'done' ? 'pre' : 'text', text: j.state === 'running' ? 'Still running (about a minute)…' : j.text }], fmt(j.doneAt || j.at) + ' UTC+1');
      return j;
    });
  }
  function watchJob(id, n) {
    setTimeout(function () {
      fetch('/m/api/cmd/result?id=' + encodeURIComponent(id), { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
        if (j.state === 'running' && n < 60) { watchJob(id, n + 1); return; }
        loadResults();
        if ($('ans-title').textContent === j.cmd) showResult(id);
      }).catch(function () { if (n < 60) watchJob(id, n + 1); });
    }, 5000);
  }
  function loadResults() {
    return fetch('/m/api/cmd/results', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      var box = $('results'); box.innerHTML = '';
      (j.items || []).forEach(function (it) {
        var row = document.createElement('div'); row.className = 'row';
        var t = document.createElement('span'); t.textContent = it.cmd + ' · ' + fmt(it.at) + ' · ' + (it.state === 'running' ? 'running…' : it.state);
        var b = document.createElement('button'); b.className = 'danger'; b.style.color = 'var(--blue)'; b.style.borderColor = 'var(--blue)'; b.textContent = 'Show';
        b.onclick = function () { showResult(it.id).then(function () { $('answer-card').scrollIntoView({ behavior: 'smooth', block: 'start' }); }); };
        row.appendChild(t); row.appendChild(b); box.appendChild(row);
      });
    }).catch(function () {});
  }
  function dlLinks() {
    var h = $('o-dlh').value;
    $('dl-rows').href = '/m/api/export?kind=rows&hours=' + h; $('dl-trades').href = '/m/api/export?kind=trades&hours=' + h;
    $('dl-rows').setAttribute('download', ''); $('dl-trades').setAttribute('download', '');
  }
  $('o-dlh').onchange = dlLinks; dlLinks();

  function remove(id) {
    post('/m/api/devices/remove', { id: id })
      .then(function () { say('Passkey removed.', true); return load(); })
      .catch(function (e) {
        if (e.j && e.j.fresh === false) {
          needFace(function () { remove(id); }, 'Confirm with ' + FACEW + ' to remove it.');
          return;
        }
        say(why(e));
      });
  }
  function load() {
    return fetch('/m/api/me', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (me) {
      if (setup) { show(['v-setup']); $('sub').textContent = 'One-time setup.'; prepare('enrol', { t: setup }).catch(function () {}); return; }
      if (me.signedIn) {
        // Opened from the home-screen icon and signed in: straight to the dashboard.
        if (standalone && /[?&]from=app/.test(location.search)) { location.replace('/app'); return; }
        $('sub').textContent = 'Signed in (' + me.name + ').';
        $('install').classList.toggle('hide', standalone || !phoneUA);
        $('b-confirm').classList.add('hide'); pendingAction = null;
        var k = $('keys'); k.innerHTML = '';
        me.passkeys.forEach(function (p) {
          var row = document.createElement('div'); row.className = 'row';
          var t = document.createElement('span'); t.textContent = p.name + (p.me ? ' (this one)' : '') + ' · since ' + new Date(p.createdAt + 3600000).toISOString().slice(0, 10);
          var b = document.createElement('button'); b.className = 'danger'; b.textContent = 'Remove';
          b.onclick = function () { remove(p.id); };
          row.appendChild(t); row.appendChild(b); k.appendChild(row);
        });
        show(['v-home']); pushSetup(); loadInbox(); loadResults();
        panel(/inbox|alerts/.test(location.hash) ? 'alerts' : 'cmd');
        if (!prep) prepare('login').catch(function () {});   // so a Face ID tap starts at once
        if (/inbox/.test(location.hash)) setTimeout(function () { $('inbox').scrollIntoView(); }, 300);
        return;
      }
      $('sub').textContent = phoneUA ? 'Your trading bot, on your phone.' : 'Your trading bot, on this computer.';
      show(me.enrolled ? ['v-signin', 'v-admin'] : ['v-new', 'v-admin']);
      if (me.enrolled) prepare('login').catch(function () {});
    }).catch(function () { say('No connection to the bot. Try again.'); });
  }
  $('b-enrol').onclick = function () {
    var r = faceId('enrol');
    if (r) r.then(function () { setup = null; say('Passkey saved. You are signed in.', true); return load(); }).catch(function () {});
  };
  // Backup: the token is checked first (one tap), then Face ID (second tap), so iOS sees Face ID start from a tap.
  $('b-admin').onclick = function () {
    var v = $('admin').value.trim(); $('admin').value = '';
    if (!v) return;
    prepare('enrol', { admin: v }).then(function () {
      show(['v-setup']); $('tg-hint').classList.add('hide');
      say('Admin token OK. Now tap Set up with Face ID.', true);
    }).catch(function () {});
  };
  $('b-login').onclick = function () {
    var r = faceId('login');
    if (r) r.then(function () { if (standalone || /[?&]from=app/.test(location.search)) location.replace('/app'); else { say('Signed in.', true); load(); } }).catch(function () {});
  };
  $('b-confirm').onclick = function () {
    var r = faceId('login');
    if (r) r.then(function () { gotFace(); $('b-confirm').classList.add('hide'); var f = pendingAction; pendingAction = null; if (f) f(); }).catch(function () {});
  };
  $('b-out').onclick = function () { post('/m/api/logout').then(function () { say('Signed out on this device.', true); return load(); }); };

  // PR #162: Add a device. Face ID first (fresh, < 5 min), then the bot makes a one-time link (10 min).
  var lastLink = '';
  function makeLink() {
    post('/m/api/devices/link').then(function (r) {
      lastLink = r.link;
      $('link-text').textContent = r.link;
      $('link-until').textContent = 'Works once, until ' + fmt(r.expiresAt) + ' UTC+1.';
      $('link-box').classList.remove('hide');
      $('b-link-share').classList.toggle('hide', !navigator.share);
      say('Link ready: open it on the new device within 10 minutes.', true);
    }).catch(function (e) {
      if (e.j && e.j.fresh === false) { needFace(makeLink, 'Confirm with ' + FACEW + ' to add a device.'); return; }
      say(why(e));
    });
  }
  $('b-link').onclick = function () { faceThen(makeLink); };
  $('b-link-copy').onclick = function () {
    if (!lastLink) return;
    var done = function () { say('Link copied. On the Mac: Chrome, click the address bar, press ⌘V, then Enter.', true); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(lastLink).then(done, function () { say('Copy failed: select the link above and copy it.'); });
    else say('Select the link above and copy it.');
  };
  $('b-link-share').onclick = function () {
    if (lastLink && navigator.share) navigator.share({ title: 'DTS: add a device', url: lastLink }).catch(function () {});
  };
  load();
})();
</script>
</body></html>`;
