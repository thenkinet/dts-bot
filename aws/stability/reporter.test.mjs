// PR #223: the AWS twin's reporter (pure part): restarts, deploys, reboots, gaps, moves, and the text Claude reads.
import assert from 'node:assert/strict';
import { fold, describe, foldRust, describeRust, END, LOOK_MS, DEPLOY_GRACE_MS } from './reporter.mjs';

const T = Date.parse('2026-12-19T00:00:00Z');
const status = (bootId, extra = {}) => ({ bootId, startedAt: T, upMs: 5000, mem: 40, lagMaxMs: 12, lagOver1s: 0, paradexRtt: { lastMs: 2.1, medianHourMs: 2.3, bestEverMs: 1.4 }, feeds: { paradex: { messages: 5, reconnects: 0, longestQuietMs: 900, quiet5s: 0, lastMsgAgeMs: 3 } }, ...extra });

let [s, ev] = fold({}, { status: status('a'), kernelBoot: 'k1', zone: 'apne1-az4' }, T);
assert.equal(ev.length, 0); assert.equal(s.zone, 'apne1-az4'); assert.equal(s.looks, 1);

// a restart nobody asked for is counted
[s, ev] = fold(s, { status: status('b'), kernelBoot: 'k1', zone: 'apne1-az4' }, T + LOOK_MS);
assert.equal(s.restarts, 1); assert.equal(ev[0].kind, 'restart');

// a restart right after our own deploy is not counted, once per deploy
const dep = T + 2 * LOOK_MS - 10_000;
[s, ev] = fold(s, { status: status('c'), kernelBoot: 'k1', zone: 'apne1-az4', deployAt: dep }, T + 2 * LOOK_MS);
assert.equal(s.restarts, 1); assert.equal(s.deploys, 1); assert.equal(ev[0].kind, 'deploy');
[s, ev] = fold(s, { status: status('d'), kernelBoot: 'k1', zone: 'apne1-az4', deployAt: dep }, T + 3 * LOOK_MS);
assert.equal(s.restarts, 2, 'the same deploy does not excuse a second restart');
[s, ev] = fold(s, { status: status('e'), kernelBoot: 'k1', zone: 'apne1-az4', deployAt: T + 4 * LOOK_MS - DEPLOY_GRACE_MS - 1 }, T + 4 * LOOK_MS);
assert.equal(s.restarts, 3, 'an old deploy excuses nothing');

// the server rebooted: a gap in the looks, a new Linux boot, a new process
[s, ev] = fold(s, { status: status('f'), kernelBoot: 'k2', zone: 'apne1-az4' }, T + 20 * 60_000);
assert.deepEqual(ev.map((e) => e.kind), ['gap', 'reboot', 'restart']);
assert.equal(s.reboots, 1); assert.equal(s.gaps, 1);
assert.match(ev[0].note, /no look for 1[0-9] min/);

// moved zone (should never happen on one server; would show a replacement)
[s, ev] = fold(s, { status: status('f'), kernelBoot: 'k2', zone: 'apne1-az1' }, T + 20 * 60_000 + LOOK_MS);
assert.equal(ev[0].kind, 'moved');

// unanswered looks: noted once per 5 minutes
[s, ev] = fold(s, { error: 'ECONNREFUSED', kernelBoot: 'k2', zone: 'apne1-az1' }, T + 21 * 60_000);
assert.equal(ev.length, 1);
[s, ev] = fold(s, { error: 'ECONNREFUSED', kernelBoot: 'k2', zone: 'apne1-az1' }, T + 21 * 60_000 + LOOK_MS);
assert.equal(ev.length, 0); assert.equal(s.failedLooks, 2);

const txt = describe(s, T + 22 * 60_000);
assert.match(txt, /Stand-in restarts: 4   \(not counting 1 restart\(s\) from our own deploys\)/);
assert.match(txt, /Server reboots: 1   Gaps in the looks: 1/);
assert.match(txt, /zone apne1-az1/);
assert.match(txt, /Paradex round trip .* last 2\.1 ms, median last hour 2\.3 ms, best 1\.4 ms/);
assert.match(txt, /paradex: 5 msgs/);
assert.match(describe({}), /not started yet/);
assert.equal(END, Date.parse('2026-12-31T00:00:00Z'));

// PR #233: the Rust engine next to the stand-in
const rst = (boot) => ({ engine: { bootId: boot, version: 'PR #233', timerLagMs: { worstEver: 4, over1s: 0 }, cpu: { pctSinceStart: 0.8, pctLast10Min: 0.7 }, memMb: 5 }, paradexRtt: { httpMs: { medianLastHour: 3.1, best: 2.2 }, tcpMs: { medianLastHour: 0.9 } }, feed: { messages: 100, reconnects: 0, longestQuietMs: 400 }, workPerFrameUs: { p50: 3, p99: 9 } });
let [r, rev] = foldRust(undefined, { error: 'ECONNREFUSED' }, T);
assert.equal(rev.length, 0, 'not installed yet: silence is expected'); assert.match(describeRust(r)[0], /not installed yet/);
[r, rev] = foldRust(r, { status: rst('r1') }, T + LOOK_MS);
[r, rev] = foldRust(r, { status: rst('r2'), deployAt: T + LOOK_MS + 1000 }, T + 2 * LOOK_MS);
assert.equal(r.deploys, 1); assert.equal(r.restarts, 0);
[r, rev] = foldRust(r, { status: rst('r3') }, T + 3 * LOOK_MS);
assert.equal(r.restarts, 1); assert.equal(rev[0].kind, 'rust restart');
[r, rev] = foldRust(r, { error: 'down' }, T + 4 * LOOK_MS); assert.equal(rev[0].kind, 'rust nolook');
const rt = describe({ ...s, rust: r }, T + 5 * LOOK_MS);
assert.match(rt, /Rust engine \(read-only.*code PR #233/); assert.match(rt, /Restarts: 1   \(not counting 1/); assert.match(rt, /median last hour 3\.1 ms/); assert.match(rt, /CPU 0\.8%/);
console.log('aws stability reporter tests passed');
