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
</style></head><body>
<div class="wrap">
  <h1>DTS</h1>
  <p class="sub" id="sub">Your trading bot, on your phone.</p>
  <div id="msg" class="msg"></div>

  <div id="v-setup" class="hide">
    <div class="card">
      <b>Set up DTS on this iPhone</b>
      <p class="muted">Face ID creates a passkey, saved in Apple Passwords. No password to type, and nothing secret is kept by the bot.</p>
      <p class="muted" id="tg-hint">If this page opened inside Telegram, tap <b>⋯</b> then <b>Open in Safari</b> first.</p>
      <button id="b-enrol">Set up with Face ID</button>
    </div>
  </div>

  <div id="v-signin" class="hide">
    <div class="card">
      <button id="b-login">Sign in with Face ID</button>
    </div>
  </div>

  <div id="v-new" class="hide">
    <div class="card">
      <b>Not set up yet</b>
      <ol><li>In Telegram, send <b>/app</b> to your DTS bot.</li><li>Tap the link it sends (works once, for 10 minutes).</li></ol>
    </div>
  </div>

  <div id="v-home" class="hide">
    <a class="btn" href="/app">Open dashboard</a>
    <div class="card" id="install">
      <b>Put DTS on your home screen</b>
      <ol><li>Tap the <b>Share</b> button in Safari.</li><li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li><li>Open DTS from the new icon and tap <b>Sign in with Face ID</b>.</li></ol>
    </div>
    <div class="card"><b>Passkeys allowed to sign in</b><div id="keys"></div>
      <p class="muted">Removing one asks for Face ID. Lost phone: remove it here from another device, or change ADMIN_TOKEN in Cloudflare to sign every device out.</p></div>
    <button id="b-confirm" class="hide">Confirm with Face ID</button>
    <button class="plain" id="b-out">Sign out on this phone</button>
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
  var why = function (e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return 'Face ID did not finish (' + e.name + (e.message ? ': ' + e.message : '') + '). Tap the button again.';
    return (e && e.message) || String(e);
  };

  // A setup link carries its one-time code after "#": read it, then wipe it from the address bar.
  var setup = null, h = /[#&]setup=([A-Za-z0-9_-]{20,64})/.exec(location.hash || '');
  if (h) { setup = h[1]; try { history.replaceState(null, '', '/m'); } catch (e) {} }
  if (!window.PublicKeyCredential) say('This browser cannot use passkeys. Open this page in Safari on your iPhone.');
  if (standalone) $('tg-hint').classList.add('hide');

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
      if (kind === 'enrol') return post('/m/api/enrol/finish', { challengeId: p.s.challengeId, id: b2u(c.rawId), clientDataJSON: b2u(c.response.clientDataJSON), attestationObject: b2u(c.response.attestationObject), name: 'iPhone' });
      return post('/m/api/login/finish', { challengeId: p.s.challengeId, id: b2u(c.rawId), clientDataJSON: b2u(c.response.clientDataJSON), authenticatorData: b2u(c.response.authenticatorData), signature: b2u(c.response.signature) });
    }).catch(function (e) {
      say(why(e));
      prepare(kind, p.cred).catch(function () {});   // ready for the next tap
      throw e;
    });
  }

  var pendingRemove = null;
  function remove(id) {
    post('/m/api/devices/remove', { id: id })
      .then(function () { say('Passkey removed.', true); return load(); })
      .catch(function (e) {
        if (e.j && e.j.fresh === false) {
          pendingRemove = id; $('b-confirm').classList.remove('hide');
          say('Confirm with Face ID to remove it.', true);
          prepare('login').catch(function () {});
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
        $('install').classList.toggle('hide', standalone);
        $('b-confirm').classList.add('hide'); pendingRemove = null;
        var k = $('keys'); k.innerHTML = '';
        me.passkeys.forEach(function (p) {
          var row = document.createElement('div'); row.className = 'row';
          var t = document.createElement('span'); t.textContent = p.name + (p.me ? ' (this one)' : '') + ' · since ' + new Date(p.createdAt + 3600000).toISOString().slice(0, 10);
          var b = document.createElement('button'); b.className = 'danger'; b.textContent = 'Remove';
          b.onclick = function () { remove(p.id); };
          row.appendChild(t); row.appendChild(b); k.appendChild(row);
        });
        show(['v-home']); return;
      }
      $('sub').textContent = 'Your trading bot, on your phone.';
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
    if (r) r.then(function () { if (standalone) location.replace('/app'); else { say('Signed in.', true); load(); } }).catch(function () {});
  };
  $('b-confirm').onclick = function () {
    var r = faceId('login');
    if (r) r.then(function () { var id = pendingRemove; pendingRemove = null; if (id) remove(id); }).catch(function () {});
  };
  $('b-out').onclick = function () { post('/m/api/logout').then(function () { say('Signed out on this phone.', true); return load(); }); };
  load();
})();
</script>
</body></html>`;
