// PR #161: the relay watch (relay-watch.js) and its black-box lines.
import assert from 'node:assert/strict';
import { RelayWatch, busyPct } from '../src/relay-watch.js';
import { describeIncident, describeState, describeIncidents } from '../src/blackbox.js';

assert.equal(busyPct({ cpuPct: 20, vcpu: 0.25 }), 80, '20% of a core on a 1/4 share = 80% busy');
assert.equal(busyPct({ cpuPct: 20, vcpu: 1 }), 20);
assert.equal(busyPct({ cpuPct: null, vcpu: 1 }), null);

const alerts = [], notes = [];
const w = new RelayWatch({ alert: (level, text) => alerts.push([level, text]), note: (k, d) => notes.push([k, d]) });
const h = (cpuPct, loopLagMs = 2, vcpu = 0.25) => ({ slot: 'relay-1', vcpu, cpuPct, loopLagMs, ratePerS: 1087, at: 1 });
w.see(h(20));                                     // 80%: fine-ish, not over 85
w.see(h(22));                                     // 88%: one report over
assert.equal(alerts.length, 0, 'one report over is not enough');
w.see(h(23));                                     // 92%: two in a row
assert.equal(alerts.length, 1); assert.equal(alerts[0][0], 'warning');
assert.match(alerts[0][1], /Binance perp relay is struggling: relay relay-1: CPU 92% busy/);
assert.equal(notes[0][0], 'relay_busy');
w.see(h(24)); w.see(h(25));
assert.equal(alerts.length, 1, 'no repeat while it lasts');
w.see(h(10)); assert.equal(alerts.length, 1, 'one good report is not enough');
w.see(h(10)); assert.equal(alerts.length, 2); assert.equal(alerts[1][0], 'info'); assert.match(alerts[1][1], /fine again/);
assert.equal(notes[1][0], 'relay_ok');
// a late timer counts too, whatever the CPU says
const w2 = new RelayWatch({ alert: (l, t) => alerts.push([l, t]) });
w2.see(h(1, 250, 1)); w2.see(h(1, 300, 1));
assert.equal(alerts.at(-1)[0], 'warning');
assert.deepEqual(w2.status(), { slot: 'relay-1', busy: 1, cpuPct: 1, vcpu: 1, lagMs: 300, perS: 1087, at: 1, warned: true });
assert.equal(new RelayWatch().status(), null);

// black box: the lines read back
assert.match(describeIncident([0, 'warning', 'relay_busy', 'engine', { slot: 'small-0', busy: 91, lagMs: 40, perS: 1500 }]), /Binance perp relay small-0 STRUGGLING: CPU 91% busy, timer delay 40 ms, 1500 msgs\/s/);
assert.match(describeIncident([0, 'info', 'relay_ok', 'engine', { slot: 'small-0', busy: 30, lagMs: 2 }]), /fine again: CPU 30% busy/);
assert.match(describeState({ feeds: {}, running: [], relay: { slot: 'small-0', busy: 21, vcpu: 1, lagMs: 3, perS: 1087 } }), /perp relay small-0: CPU 21% busy \(share 1 CPU\), timer delay 3 ms, 1087 Binance msgs\/s/);
const now = 10_000_000;
const text = describeIncidents({ now, rows: [[now - 1000, 'warning', 'relay_busy', 'engine', { slot: 'small-0', busy: 91 }]], last: { beatAt: now - 5000, boot: now - 1e6, version: 'PR #161', snap: { relay: { slot: 'small-0', busy: 21, vcpu: 1, lagMs: 3, perS: 1087 } } } });
assert.match(text, /Binance perp relay small-0: CPU 21% busy/);
assert.match(text, /1 relay struggles/);
console.log('relay-watch: all passed');
