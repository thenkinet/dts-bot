// cro-do.js: the CRO Durable Object, its own object beside the pause flag (Control), in the engine's region.
// It is the referee of cro.js (CroDesk) with its bookkeeping kept in storage, so it survives restarts and deploys,
// and it lives apart from the engine: if the engine freezes, the CRO's state and its record of every level change
// stay readable. The engine reports each scope's equity every 30 s and gets back the tickets (valid 3 min); with no
// fresh ticket the engine's own gate pauses (cro.js CroGate). The CRO never places, changes or cancels an order.
import { DurableObject } from 'cloudflare:workers';
import { CroDesk } from './cro.js';
import { slot } from './common.js';

const EVENTS_KEEP = 200;

export const croName = (env) => `cro${env.ENGINE_REGION ? `@${env.ENGINE_REGION}` : ''}${slot(env.CONTROL_SLOT)}`;
export const croStub = (env) => (env.CRO ? env.CRO.get(env.CRO.idFromName(croName(env)), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined) : null);

export class Cro extends DurableObject {
  // RPC from the engine. reports: [{ scope, equity, limits: { dailyLossUsd, maxDrawdownUsd }, session, label }].
  // Returns { tickets, changes }: one ticket per scope, and the level changes of this report.
  async report(reports, t = Date.now()) {
    const st = this.ctx.storage;
    const desk = new CroDesk((await st.get('books')) || {}, (await st.get('holds')) || {});
    const out = desk.report(reports, t);
    const events = (await st.get('events')) || [];
    for (const c of out.changes) events.push(c);
    await st.put({ books: desk.books, events: events.slice(-EVENTS_KEEP), lastReportAt: t });
    return out;
  }

  // Read-only: every scope's bookkeeping and level, the last level changes, when the engine last reported.
  async state() {
    const st = this.ctx.storage;
    return { books: (await st.get('books')) || {}, holds: (await st.get('holds')) || {}, events: ((await st.get('events')) || []).slice(-50), lastReportAt: (await st.get('lastReportAt')) || null };
  }

  async fetch() { return Response.json(await this.state()); }
}
