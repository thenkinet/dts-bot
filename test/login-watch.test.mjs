// login-watch.test.mjs (PR #228): the warning when the main Paradex connection runs without its login.
import assert from 'node:assert/strict';
import { LoginWatch, LOGIN_GRACE_MS } from '../src/login-watch.js';

let fails = 0;
const t = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { fails++; console.log(`FAIL  ${name}\n      ${e.stack || e}`); } };
const sock = (state, priv, authError) => ({ state, stats: { private: priv, authError } });

t('logged in: quiet; logged out past the grace: one WARNING; back: one INFO', () => {
  const alerts = []; const w = new LoginWatch({ alert: (l, x) => alerts.push([l, x]) });
  assert.equal(w.check(0, sock('open', true)), null);
  assert.equal(w.check(1000, sock('open', false, 'refused: invalid token')), null, 'inside the grace time');
  assert.equal(w.check(1000 + LOGIN_GRACE_MS, sock('open', false, 'refused: invalid token')), 'warned');
  assert.equal(alerts[0][0], 'warning'); assert.match(alerts[0][1], /WITHOUT logging in \(refused: invalid token\)/); assert.match(alerts[0][1], /every 5 s/);
  assert.equal(w.check(5 * LOGIN_GRACE_MS, sock('open', false)), null, 'told once');
  assert.equal(w.check(6 * LOGIN_GRACE_MS, sock('open', true)), 'recovered');
  assert.equal(alerts.length, 2); assert.equal(alerts[1][0], 'info');
});

t('a quick reconnect that logs in again says nothing; a closed connection is not judged', () => {
  const alerts = []; const w = new LoginWatch({ alert: (l, x) => alerts.push([l, x]) });
  w.check(0, sock('open', false));
  assert.equal(w.check(LOGIN_GRACE_MS * 2, sock('retrying', false)), null);
  assert.equal(w.check(LOGIN_GRACE_MS * 2 + 1, sock('open', undefined)), null, 'not yet known');
  assert.equal(w.check(LOGIN_GRACE_MS * 2 + 2, sock('open', true)), null);
  assert.equal(alerts.length, 0);
});

t('no account keys (public data only by design): never warns', () => {
  const alerts = []; const w = new LoginWatch({ expected: false, alert: (l, x) => alerts.push([l, x]) });
  assert.equal(w.check(10 * LOGIN_GRACE_MS, sock('open', false)), null);
  assert.equal(alerts.length, 0);
});

if (fails) { console.log(`\n${fails} failed`); process.exit(1); }
console.log('\nlogin-watch: all passed');
