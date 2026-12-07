// cf-health.js (PR #174, resilience): what Cloudflare itself says, and a copy of the black box that Claude can read.
//
// 7 Dec 2026 16:03-16:37 UTC+1 the engine went silent for 34 min with a healthy last state and came back only when
// Cloudflare restarted it (5 Dec: 45 min). Three small things, all off the trading path:
//   1. cfStatus(): Cloudflare's PUBLIC status page (no key). When the engine goes silent, the CRITICAL alert says
//      whether Cloudflare reports a Workers / Durable Objects / Tokyo problem at that moment.
//   2. copyBlackBox(): every 10-min cron run, the last 24 h of the black box + the last heartbeat go to the private
//      R2 archive (blackbox/last-24h.json, and one file per day). Readable with Thierry's own Cloudflare connector
//      in claude.ai, so a freeze can be studied without his app sign-in. No key is added anywhere.
//   3. cfAnalytics(): OPTIONAL. Only when the secret CF_ANALYTICS_TOKEN (read-only "Account Analytics: Read") and the
//      setting CF_ACCOUNT_ID exist: once an hour, Cloudflare's own count of the engine's Durable Object invocations
//      by outcome (success, exception, exceeded resources...) is saved to R2 (cf-analytics/). Field names follow
//      Cloudflare's GraphQL dataset durableObjectsInvocationsAdaptiveGroups; unverified until the token exists:
//      an error is logged and saved, never alerted.
export const CF_STATUS_URL = 'https://www.cloudflarestatus.com/api/v2/summary.json';
export const CF_STATUS_WAIT_MS = 3_000;
export const CF_GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
export const BB_COPY_KEY = 'blackbox/last-24h.json';
export const BB_DAY_PREFIX = 'blackbox/day=';
export const CF_ANALYTICS_PREFIX = 'cf-analytics/';
// What concerns us: our products, and the Cloudflare cities near the engine (Tokyo, Osaka) and the region.
export const CF_RELEVANT = /durable object|workers(?! (ai|builds))|tokyo|osaka|\bnrt\b|\bkix\b|\bhnd\b|asia|apac|japan/i;

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer in ${ms / 1000} s`)), ms))]);

// Reads the public status page. Returns { ok, relevant: [names], line } and never throws.
export async function cfStatus(fetchFn = fetch, ms = CF_STATUS_WAIT_MS) {
  try {
    const r = await withTimeout(fetchFn(CF_STATUS_URL, { headers: { accept: 'application/json' } }), ms);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return summariseStatus(await r.json());
  } catch (e) {
    return { ok: null, relevant: [], line: `Cloudflare status page: could not read it (${String(e?.message || e).slice(0, 60)}).` };
  }
}

// The summary in one line: open incidents and degraded components that concern us (others are counted only).
export function summariseStatus(j) {
  const incidents = (j?.incidents || []).filter((i) => i && i.status !== 'resolved' && i.status !== 'postmortem');
  const comps = (j?.components || []).filter((c) => c && c.status && c.status !== 'operational');
  const relevant = [
    ...incidents.filter((i) => CF_RELEVANT.test(`${i.name} ${(i.components || []).map((c) => c.name).join(' ')}`)).map((i) => `incident "${String(i.name).slice(0, 80)}" (${i.status})`),
    ...comps.filter((c) => CF_RELEVANT.test(c.name)).map((c) => `${String(c.name).slice(0, 40)}: ${String(c.status).replace(/_/g, ' ')}`),
  ].slice(0, 5);
  const others = incidents.length + comps.length - relevant.length;
  const line = relevant.length
    ? `Cloudflare status page REPORTS a problem that may be ours: ${relevant.join('; ')}.`
    : `Cloudflare status page: nothing reported for Workers, Durable Objects or Tokyo${others > 0 ? ` (${others} other item${others === 1 ? '' : 's'} elsewhere)` : ''}. A problem can still be on their side before they post it.`;
  return { ok: relevant.length === 0, relevant, line };
}

// Every cron run: the black box's last 24 h to R2. read() = desk Recorder("blackbox").readIncidents({ since }).
// put(key, text). Also rewrites the files of the days those rows cover (UTC days), so a day file is complete.
export async function copyBlackBox({ read, put, now = Date.now() }) {
  const since = now - 86_400_000;
  const r = await read({ since });
  const rows = r?.rows || [];
  const body = { copiedAt: now, since, last: r?.last || null, rows };
  await put(BB_COPY_KEY, JSON.stringify(body));
  const days = new Map();
  for (const row of rows) { const d = new Date(row[0]).toISOString().slice(0, 10); if (!days.has(d)) days.set(d, []); days.get(d).push(row); }
  // A day file is only rewritten from a read that covers that whole day: today, or a day fully inside the 24 h.
  const today = new Date(now).toISOString().slice(0, 10);
  let files = 1;
  for (const [d, list] of days) {
    if (d !== today && Date.parse(`${d}T00:00:00Z`) < since) continue;
    await put(`${BB_DAY_PREFIX}${d}.json`, JSON.stringify({ copiedAt: now, day: d, rows: list }));
    files++;
  }
  return { rows: rows.length, files };
}

// The GraphQL query (one hour, per outcome). Kept here so a test can see it.
export function analyticsQuery(account, from, to) {
  return {
    query: `query($a: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
      durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }) {
        dimensions { scriptName status } sum { requests } } } } }`,
    variables: { a: account, from: new Date(from).toISOString(), to: new Date(to).toISOString() },
  };
}

// OPTIONAL hourly read of Cloudflare's own figures. Returns { skipped } without the token; never throws.
export async function cfAnalytics({ token, account, fetchFn = fetch, from, to }) {
  if (!token || !account) return { skipped: 'no CF_ANALYTICS_TOKEN / CF_ACCOUNT_ID (optional)' };
  try {
    const r = await withTimeout(fetchFn(CF_GRAPHQL_URL, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(analyticsQuery(account, from, to)) }), 15_000);
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.errors?.length) return { error: String(j.errors?.[0]?.message || `HTTP ${r.status}`).slice(0, 200) };
    const groups = j.data?.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups || [];
    const byOutcome = {};
    for (const g of groups) {
      const k = `${g.dimensions?.scriptName || '?'}:${g.dimensions?.status || '?'}`;
      byOutcome[k] = (byOutcome[k] || 0) + (g.sum?.requests || 0);
    }
    return { from, to, byOutcome };
  } catch (e) { return { error: String(e?.message || e).slice(0, 200) }; }
}
