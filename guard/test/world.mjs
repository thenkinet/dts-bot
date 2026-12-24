// world.mjs: a small world for the tests. The real guard and the real brake, a pretend engine and a pretend Paradex, on
// one pretend clock. Nothing waits for real time: the clock jumps from one thing that happens to the next.
import { readFileSync } from 'node:fs';
import { Paradex } from '../../src/paradex-client.js';
import { Brake } from '../../brake/src/brake.js';
import { Gate } from '../../brake/src/gate.js';
import { PretendParadex } from '../../brake/test/pretend-paradex.mjs';
import { Guard } from '../src/guard.js';

const key = JSON.parse(readFileSync(new URL('../../test/vectors.json', import.meta.url)));   // throwaway test key
export const START = Date.UTC(2026, 11, 28, 9, 0, 0), BTC = 'BTC-USD-PERP';
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

// What the engine has to do (the list in the design), in its simplest form. dts-engine builds the real one.
export class PretendEngine {
  constructor(w, run, { quotes = true } = {}) {
    Object.assign(this, { w, run, wants: quotes, n: 0, until: 0, heard: w.clock.t, value: 151, result: 0, halts: 0, halt: null, strangers: 0, mine: [], answer: null, frozen: false, deaf: false, stopped: false, position: null, noes: 0 });
    this.loop();
  }
  held() { return this.position ?? this.w.px.size(); }
  loop() {
    if (this.stopped) return;
    if (!this.frozen) this.step();
    this.w.at(1_000, () => this.loop());
  }
  step(more = {}) {
    const { w } = this, sent = w.clock.t;
    if (!this.deaf) {
      const q = { run: this.run, n: ++this.n, mode: w.mode, market: BTC, position: this.held(), exposureUsd: 0, quotes: this.open().length, strangers: this.strangers, value: this.value, result: this.result, halt: this.halt, ...more };
      w.guard.ask(q).then((a) => {
        if (a.n !== this.n) return;                                        // an answer that was overtaken
        this.answer = a; this.heard = sent;
        this.until = a.ok ? sent + a.forMs : 0;                            // counted from the question
        if (this.halt && a.lift >= this.halt.n) this.halt = null;
        this.quote();
      }).catch(() => {});
    }
    this.quote();
  }
  may() { return !this.halt && this.w.clock.t < this.until && this.w.clock.t - this.heard < 10_000 && ['normal', 'smaller'].includes(this.answer?.level); }
  open() { return this.mine.filter((id) => this.w.px.orders.get(id).status !== 'CLOSED'); }
  quote() {
    const { px } = this.w;
    if (this.may() && this.wants) { if (!this.open().length) this.mine = [px.quote('BUY', '0.001'), px.quote('SELL', '0.001')]; }
    else if (!this.stubborn) for (const id of this.open()) px.orders.get(id).status = 'CLOSED';
  }
  stop() { this.stopped = true; }
  leave() { for (const id of this.open()) this.w.px.orders.get(id).status = 'CLOSED'; this.until = 0; this.step({ leaving: true }); this.stopped = true; }
}

export function world({ mode = 'live' } = {}) {
  const clock = { t: START }, now = () => clock.t, timers = [];
  const w = {
    clock, mode, px: new PretendParadex({ now }), brakeCalls: [], brakeDown: null,
    at(ms, run) { const x = { t: clock.t + ms, run }; timers.push(x); return x; },
    // Lets time pass, one thing that happens after the other.
    async pass(ms) {
      const end = clock.t + ms;
      await settle();
      for (;;) {
        const next = [...timers, ...boxes.filter((b) => b.alarm !== null).map((b) => ({ t: b.alarm, box: b }))].filter((x) => x.t <= end).sort((a, b) => a.t - b.t)[0];
        if (!next) break;
        clock.t = Math.max(clock.t, next.t);
        if (next.box) { next.box.alarm = null; next.box.ring().catch(() => {}); } else { timers.splice(timers.indexOf(next), 1); next.run(); }
        await settle();
      }
      clock.t = end;
    },
    // Runs a call that may need time to pass before it answers.
    async call(promise) { let r, done = false; promise.then((x) => { r = x; done = true; }); for (let i = 0; i < 200 && !done; i++) { await settle(); if (!done) await w.pass(100); } return r; },
  };
  const box = () => {
    const kept = new Map(), b = {
      alarm: null, ring: null, writes: 0,
      ctx: { waitUntil() {}, storage: {
        get: async (keys) => new Map(keys.filter((k) => kept.has(k)).map((k) => [k, structuredClone(kept.get(k))])),
        put: async (o) => { b.writes++; for (const [k, v] of Object.entries(o)) kept.set(k, structuredClone(v)); },
        setAlarm: async (at) => { b.alarm = at; }, getAlarm: async () => b.alarm } },
    };
    return b;
  };
  const guardBox = box(), brakeBox = box(), boxes = [guardBox, brakeBox];
  globalThis.fetch = w.px.fetch;
  const startBrake = () => { w.brake = new Brake(brakeBox.ctx, {}, { now, sleep: (ms) => new Promise((r) => w.at(ms, r)), gate: new Gate(new Paradex({ env: 'prod', account: key.account_address, privateKey: key.private_key }), now) }); };
  const door = (word) => (...a) => {
    w.brakeCalls.push({ word, by: a[0], at: clock.t });
    if (w.brakeDown === 'hangs') return new Promise(() => {});
    if (w.brakeDown) return Promise.reject(new Error('the brake is down'));
    return w.brake[word](...a);
  };
  const BRAKE = { look: door('look'), cancel: door('cancel'), close: door('close') };
  const startGuard = () => { w.guard = new Guard(guardBox.ctx, { GUARD_MODE: mode, BRAKE }, { now, timer: { set: (run, ms) => w.at(ms, run), clear: (x) => { if (timers.includes(x)) timers.splice(timers.indexOf(x), 1); } } }); };
  startBrake(); startGuard();
  brakeBox.ring = () => w.brake.alarm();
  guardBox.ring = () => w.guard.alarm();
  Object.assign(w, {
    guardBox, startGuard, startBrake,
    asked: (word) => w.brakeCalls.filter((c) => c.word === word),
    engine: (run = 'run-1', more) => (w.eng = new PretendEngine(w, run, more)),
    // The usual start: an engine, a first look, and Thierry's Resume.
    async trading() { w.engine(); await w.pass(3_000); const r = await w.call(w.guard.resume('Thierry')); await w.pass(2_000); return r; },
    reasons: async () => (await w.guard.status()).reasons.map((r) => r.key),
    said: async (words) => (await w.guard.status()).events.some((e) => e.text.includes(words)),
  });
  return w;
}
