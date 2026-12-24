// brake.js: the brake's home, one Durable Object. It saves the job before the first step, so the job goes on when the
// phone loses its connection, when Cloudflare restarts the object, and through a Paradex maintenance.
import { DurableObject } from 'cloudflare:workers';
import { Paradex, fromInt8 } from '../../src/paradex-client.js';
import { VERSION } from '../../src/version.js';
import { Gate } from './gate.js';
import { LOOK_MS, newJob, step, uncovered, watch } from './rules.js';

const SHIFT_MS = 20_000;                   // one alarm works this long, then hands over to the next
const AFTER_ERROR_MS = 1_000;
const LOG_LINES = 40;
const NO_GUARD_MS = 180_000;               // the guard looks every minute: this is three missed looks

export class Brake extends DurableObject {
  // tools: only for the tests (a pretend Paradex, a clock that doesn't wait).
  constructor(ctx, env, tools = {}) {
    super(ctx, env);
    this.now = tools.now ?? Date.now;
    this.sleep = tools.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.gate = tools.gate ?? gateOf(env);
    this.looking = null;
    this.running = false;
    this.guardAt = null;
  }

  // Take the quotes away. The position keeps its stop order.
  cancel(by) { return this.#start('cancel', by); }

  // Close everything. The caller has checked Face ID (or is the guard, at 90% of a loss limit).
  close(by) { return this.#start('close', by); }

  async #start(mode, by = '?') {
    if (!this.gate) return { ok: false, why: 'the brake has no Paradex key yet' };
    const job = await this.#job();
    if (job && !job.done) {
      Object.assign(job, { asks: job.asks + 1, emptySince: null });
      // Never back from "close" to "cancel".
      if (mode === 'close' && job.mode === 'cancel') { Object.assign(job, { mode, by }); this.#note(`now close everything (${by})`); }
    } else {
      this.job = Promise.resolve(newJob(mode, String(by).slice(0, 60), this.now()));
      this.log = [];
      this.missing = {};
      this.#note(`${mode === 'close' ? 'close everything' : 'cancel the quotes'} (${by})`);
    }
    await this.#save();
    await this.ctx.storage.setAlarm(this.now());
    return { ok: true, ...(await this.status()) };
  }

  async alarm() {
    // Cloudflare runs one alarm at a time. The lock is there in case it ever doesn't.
    if (!this.gate || this.running) return;
    this.running = true;
    let more;
    try { more = await this.#shift(); } finally { this.running = false; }
    if (more) await this.ctx.storage.setAlarm(this.now() + LOOK_MS);
  }

  // Works on the job until it is done (false) or the shift is over (true).
  async #shift() {
    const until = this.now() + SHIFT_MS;
    for (;;) {
      const job = await this.#job();
      if (!job || job.done) return false;
      let pause = LOOK_MS;
      try {
        for (const what of await step(job, this.gate, this.now)) this.#note(what);
      } catch (e) {
        // Never give up: Paradex may be down for minutes. The job waits, and says why.
        job.problem = String(e?.message || e).slice(0, 200);
        job.emptySince = null;
      }
      if (job.problem) { this.#note(`problem: ${job.problem}`); pause = AFTER_ERROR_MS; }
      if (job.done) this.#note(job.mode === 'close' ? 'closed: account seen empty twice' : 'quotes gone: seen twice');
      await this.#save();
      // Round again: a new job may have come in while this one was being saved.
      if (job.done) continue;
      if (this.now() + pause >= until) return true;
      await this.sleep(pause);
    }
  }

  // Once a minute, and whenever the guard asks. Two callers at once share one look.
  look(by) {
    if (by === 'guard') this.guardAt = this.now();
    this.looking ??= this.#look().finally(() => { this.looking = null; });
    return this.looking;
  }

  async #look() {
    if (!this.gate) return this.status();
    const busy = async () => { const job = await this.#job(); return Boolean(job && !job.done); };
    // A job whose alarm got lost starts again here. While it runs, the stops are its business.
    if (await busy() && !this.running && await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(this.now());
    const errors = [], safely = async (run) => { try { return await run(); } catch (e) { errors.push(String(e?.message || e).slice(0, 200)); return null; } };
    const at = this.now();
    await this.#job();
    const view = await safely(() => this.gate.read());
    if (view) {
      this.seen = {
        at, value: await safely(() => this.gate.value()),
        positions: view.positions.map((p) => ({ market: p.market, size: fromInt8(p.size), entry: p.entry })),
        quotes: view.orders.filter((o) => !o.keeps).length, stops: view.orders.filter((o) => o.stop).length,
        bare: view.positions.filter((p) => uncovered(p, view.orders) > 0n).map((p) => p.market),
        moves: await this.gate.moves().catch(() => null),
      };
      // Once a guard has called, it has to go on calling: without it, no quote may stay.
      if (this.guardAt !== null && at - this.guardAt >= NO_GUARD_MS && this.seen.quotes && !await busy()) await this.#start('cancel', 'the guard has been silent for 3 minutes');

      if (!await busy()) {
        const { did, problems } = await watch(this.missing, view, this.gate, at);
        for (const what of did) this.#note(what);
        errors.push(...problems);
      }
    }
    // The last good look stays, with its time: the reader sees how old it is.
    this.seen = { ...this.seen, error: errors[0] ?? null, errorAt: errors.length ? this.now() : null };
    if (errors.length) console.error(`brake: look failed: ${errors[0]}`);
    // Saved every time: between two looks Cloudflare may put the brake to sleep, and it would forget.
    await this.#save();
    return this.status();
  }

  async status() {
    const job = await this.#job();
    return {
      version: VERSION, ready: Boolean(this.gate), account: this.seen, log: this.log,
      job: job && { mode: job.mode, by: job.by, startedAt: job.startedAt, done: job.done, doneAt: job.doneAt, left: job.left, problem: job.problem },
    };
  }

  #job() {
    this.job ??= this.ctx.storage.get(['job', 'log', 'seen', 'missing', 'guardAt']).then((m) => {
      this.log = m.get('log') ?? [];
      this.seen = m.get('seen') ?? null;
      this.missing = m.get('missing') ?? {};
      this.guardAt ??= m.get('guardAt') ?? null;   // the guard may have called just now
      return m.get('job') ?? null;
    })
      .catch((e) => { this.job = undefined; throw e; });
    return this.job;
  }

  async #save() { await this.ctx.storage.put({ job: await this.#job(), log: this.log, seen: this.seen, missing: this.missing, guardAt: this.guardAt }); }

  #note(text) {
    const last = this.log.at(-1);
    if (last?.text === text) { last.times = (last.times ?? 1) + 1; last.at = this.now(); return; }
    this.log = [...this.log, { at: this.now(), text }].slice(-LOG_LINES);
    console.log(`brake: ${text}`);
  }
}

// Without its own key the brake sleeps: it reads nothing and sends nothing.
function gateOf(env) {
  const account = env.PARADEX_ACCOUNT, privateKey = env.PARADEX_BRAKE_KEY;
  if (!/^0x[0-9a-f]+$/i.test(account ?? '') || !/^0x[0-9a-f]+$/i.test(privateKey ?? '')) return null;
  return new Gate(new Paradex({ env: env.PARADEX_ENV, account, privateKey }));
}
