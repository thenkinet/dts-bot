// desk-read-dash.js: where the dashboard's data is read (PR #128, Worker split step 5b). Read-only.
//
// The page asks /app/data every second (the newest minute or two) and, when it opens or moves, for whole hours or
// days. The long reads used to run inside the engine, on the same thread as the market feeds and the paper books
// (a 1-hour chart ~100 ms). Now, when DESK_DASHBOARD is "on":
//   1. the engine gives only what it alone knows (?part=live: the minute not saved yet, the side panel), quickly;
//   2. the desk Worker's Recorder reads the saved minutes from its copy and builds the view (Recorder.chart).
// Short asks (DESK_MIN_SPAN_MS or less, the every-second refresh) stay in the engine: reading one or two minutes
// there costs less than sending the minute not saved yet to the desk. If the desk does not hold the window yet, or
// does not answer, the engine answers the whole ask, as before.
import { chartReads } from './dashboard.js';
import { engine } from './common.js';

export const DESK_MIN_SPAN_MS = 15 * 60_000;
// PR #137: the engine builds a long view (12 h of 1-minute candles or the Stats screen) on the trading thread, and the
// page asks again every 15 s. So when the desk cannot answer, the engine answers only windows up to this long; a longer
// one gets "not available now" (the page keeps what it shows) instead of loading the engine.
export const ENGINE_MAX_SPAN_MS = 2 * 3_600_000;

export const deskDashboard = (env) => env.DESK_DASHBOARD === 'on' && Boolean(env.DESK_RECORDER);
export const deskStub = (env, name = 'recorder') => env.DESK_RECORDER.get(env.DESK_RECORDER.idFromName(name), env.ENGINE_REGION ? { locationHint: env.ENGINE_REGION } : undefined);

// q: URLSearchParams of the ask (from, to, step, tf, view, book, same).
// Returns a Response with the same JSON the engine's /chart gives, and the header x-read-by: desk | engine.
export async function dashboardRead(env, q, { now = Date.now() } = {}) {
  const ask = (path) => engine(env).fetch(`https://engine${path}`);
  const viaEngine = async () => { const r = await ask(`/chart?${q}`); return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json', 'x-read-by': 'engine' } }); };
  if (!deskDashboard(env)) return viaEngine();
  const p = Object.fromEntries(['view', 'tf', 'from', 'to', 'step', 'book'].map((k) => [k, q.get(k)]));
  const need = chartReads(p, now);
  if (need.to - need.from <= DESK_MIN_SPAN_MS) return viaEngine();
  const span = need.to - need.from;
  const notNow = (why) => Response.json({ error: `This window (${Math.round(span / 3_600_000)} h) is read in the desk, which cannot answer it right now (${why}). Try a window of 2 h or less, or again in a minute.` }, { status: 503, headers: { 'x-read-by': 'none' } });
  const fallback = (why) => (span <= ENGINE_MAX_SPAN_MS ? viaEngine() : notNow(why));
  try {
    const lq = new URLSearchParams(q); lq.set('part', 'live');
    const lr = await ask(`/chart?${lq}`);
    if (!lr.ok) return lr.status === 400 ? viaEngine() : fallback(`engine HTTP ${lr.status}`);
    const L = await lr.json();
    const got = await deskStub(env).chart({ q: p, now: L.now, live: L.live, cfg: L.cfg, resting: L.resting, since: L.since });
    if (!got?.covered) return fallback('its copy does not hold the whole window yet');
    const body = p.view === 'orders' ? { ...got.out, lot: L.lot } : { ...got.out, live: L.panel };
    return Response.json(body, { headers: { 'x-read-by': 'desk' } });
  } catch (e) {
    // A bad range answers 400 from the engine, as before; anything else from the desk: the engine too.
    console.log(JSON.stringify({ event: 'dashboard.desk_read_failed', error: String(e?.message || e).slice(0, 160) }));
    return fallback('desk error');
  }
}

