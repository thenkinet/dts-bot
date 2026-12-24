// guard.js: the guard's home, one Durable Object. It holds no key and sends no order: it says yes or no to the engine,
// and asks the brake to cancel or close. Calls to the brake run beside everything else, so a brake that hangs never
// delays an answer to the engine or the next alarm.
import { DurableObject } from 'cloudflare:workers';
import { VERSION } from '../../src/version.js';
import * as rules from './rules.js';

const WAIT_MS = 15_000;                    // the brake's time to answer
const LATE_MS = 5_000;                     // an alarm this late got lost

export class Guard extends DurableObject {
  // tools: only for the tests (a pretend clock).
  constructor(ctx, env, tools = {}) {
    super(ctx, env);
    this.now = tools.now ?? Date.now;
    this.timer = tools.timer ?? { set: (run, ms) => setTimeout(run, ms), clear: (id) => clearTimeout(id) };
    this.brake = env.BRAKE ?? null;
    this.mode = env.GUARD_MODE === 'live' ? 'live' : 'paper';
    this.alarmAt = undefined;
    this.looking = null;
    this.sending = null;
  }

  // The engine, every second.
  ask(q) { return this.#do((S, now) => rules.ask(S, q, now)); }

  pause(by) { return this.#do((S, now) => rules.pause(S, name(by), now)); }

  // The caller has checked Face ID. The guard looks at the account first, and says why when it refuses.
  async resume(by) {
    const S = await this.#state(), from = S.n, since = this.now();
    if (S.mode !== 'paper') { await this.looking; await this.#look(); }
    return this.#do((_, now) => rules.resume(S, name(by), { from, since }, now));
  }

  // The caller has checked Face ID. what: 'moved' or 'loss', for a change of the account that nothing explains.
  settle(what, by) { return this.#do((S, now) => rules.settle(S, what, name(by), now)); }

  async status() { return { version: VERSION, ...rules.view(await this.#state(), this.now()) }; }

  async alarm() { this.alarmAt = null; await this.#do(() => null); }

  // Once a minute from outside, in case an alarm got lost.
  round() { return this.#do(() => null); }

  // Every change goes through here: change, let time pass, save, plan what follows. The change itself never waits.
  async #do(change) {
    const S = await this.#state(), told = S.events.at(-1);
    const answer = change(S, this.now());
    rules.tick(S, this.now());
    this.#send(S);
    if (!this.looking && rules.lookDue(S) !== null && rules.lookDue(S) <= this.now()) this.#later(this.#look());
    const news = S.events.slice(S.events.lastIndexOf(told) + 1);
    for (const e of news) console.log(`guard: ${e.level}: ${e.text}`);
    // The events are long and change rarely: saved apart, so that a question every second writes little.
    const { events, ...rest } = S;
    await Promise.all([this.ctx.storage.put(news.length ? { state: rest, events } : { state: rest }), this.#plan(S)]);
    return answer;
  }

  #send(S) {
    if (this.sending || !S.want || S.want.tryAt > this.now()) return;
    const { mode, why } = S.want;
    this.sending = this.#ask(() => this.brake[mode](`guard: ${why}`)).then((r) => {
      this.sending = null;
      // While we waited, "cancel" may have become "close": that one still has to go.
      return this.#do((_, now) => { if (S.want?.mode === mode) rules.braked(S, r, now); });
    });
    this.#later(this.sending);
  }

  #look() {
    this.looking ??= this.#ask(() => this.brake.look('guard')).then((st) => {
      this.looking = null;
      return this.#do((S, now) => rules.seen(S, st?.account ? st : null, now));
    });
    return this.looking;
  }

  // The brake's answer, or null when it has none in time.
  async #ask(run) {
    let timer;
    try { return await Promise.race([run(), new Promise((r) => { timer = this.timer.set(() => r(null), WAIT_MS); })]); }
    catch (e) { console.error(`guard: the brake failed: ${String(e?.message || e).slice(0, 200)}`); return null; }
    finally { this.timer.clear(timer); }   // a timer left behind would keep the guard awake
  }

  #later(promise) { this.ctx.waitUntil(promise.catch((e) => console.error(`guard: ${String(e?.message || e).slice(0, 200)}`))); }

  async #plan(S) {
    const now = this.now(), at = [rules.due(S), this.looking ? null : rules.lookDue(S), this.sending ? null : S.want?.tryAt ?? null].filter((x) => x !== null);
    if (!at.length) return;
    const next = Math.max(Math.min(...at), now + 100);   // never a loop without a breath
    if (this.alarmAt === undefined) { const set = await this.ctx.storage.getAlarm(); this.alarmAt ??= set; }
    if (this.alarmAt !== null && this.alarmAt <= next && now - this.alarmAt < LATE_MS) return;
    this.alarmAt = next;
    await this.ctx.storage.setAlarm(next);
  }

  #state() {
    this.state ??= this.ctx.storage.get(['state', 'events']).then((m) => {
      const S = m.get('state');
      if (S && S.mode === this.mode) return { ...S, events: m.get('events') ?? [] };
      // The first start, or the switch from paper to the real account: nothing from paper counts there.
      return rules.newState(this.mode, this.now());
    }).catch((e) => { this.state = undefined; throw e; });
    return this.state;
  }
}

const name = (by) => String(by ?? '?').slice(0, 60);
