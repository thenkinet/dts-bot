// archive/archive.js: the long-term archive in Cloudflare R2 (PR #114). Design: archive/dts-archive-design.pdf.
//
// The engine keeps what it records for 7 days only. Every 10 minutes (the Worker's cron) this job looks for whole
// hours not saved yet, oldest first, and writes each as compressed CSV files (one per dataset) in the private R2
// bucket bound as ARCHIVE. An hour is "done" once its progress file (v1/_index/...) is written, last.
//
//   v1/venue=paradex/market=BTC-USD-PERP/dataset=trades/date=2026-12-04/paradex_BTC-USD-PERP_trades_2026-12-04_09h.csv.gz
//   v1/_index/source=dts/market=BTC-USD-PERP/date=2026-12-04/09h.json   (files, lines, sizes, % complete, settings)
//
// It runs from the Worker, not inside the engine: the engine only answers short read-only calls (/archive/read),
// so its quoting thread does no compressing or uploading. The same code can move to the planned desk Worker
// unchanged (it only needs a readRange function and a bucket). Read-only for the engine; writes only to R2.
const HOUR = 3_600_000;
export const LAYOUT = 'v1';
export const MAX_HOURS_PER_RUN = 4;      // 4 hours per run, every 10 min: a full 7-day backlog in about 7 hours
export const SETTLE_MS = 3 * 60_000;     // an hour is archived once it ended 3 min ago (its last minute is saved)

const pad = (n) => String(n).padStart(2, '0');
const day = (t) => new Date(t).toISOString().slice(0, 10);
const hh = (t) => pad(new Date(t).getUTCHours());
const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '-');

export function filePath({ venue, market, dataset, hour }) {
  const v = safe(venue), m = safe(market), d = safe(dataset);
  return `${LAYOUT}/venue=${v}/market=${m}/dataset=${d}/date=${day(hour)}/${v}_${m}_${d}_${day(hour)}_${hh(hour)}h.csv.gz`;
}
export const indexDir = ({ source, market }) => `${LAYOUT}/_index/source=${safe(source)}/market=${safe(market)}/`;
export const indexPath = ({ source, market, hour }) => `${indexDir({ source, market })}date=${day(hour)}/${hh(hour)}h.json`;
// Progress file name -> the hour it stands for.
export function hourOfIndex(key) {
  const m = /date=(\d{4}-\d{2}-\d{2})\/(\d{2})h\.json$/.exec(key);
  return m ? Date.parse(`${m[1]}T${m[2]}:00:00Z`) : null;
}

export async function gzip(text) {
  const cs = new CompressionStream('gzip');
  const out = new Response(cs.readable).arrayBuffer();
  const w = cs.writable.getWriter();
  await w.write(new TextEncoder().encode(text));
  await w.close();
  return new Uint8Array(await out);
}

// The settings in force (wrangler.toml [vars] that shape the recording and the paper books), never a secret.
const SETTING = /^(QUOTE_|H1_|SNAPSHOT_MS$|VAMP_|PARADEX_ENV$|PARADEX_INTERACTIVE$|PARADEX_BOOK_FEED$|PARADEX_RETAIL_BOOK_FEED$|MARKET$|MAX_|ORDER_SIZE$|EXEC_MODE$|ENGINE_REGION$|ENGINE_SLOT$|PERP_RELAY_SLOT$|QUOTING$)/;
const SECRETISH = /KEY|TOKEN|SECRET|ACCOUNT|PASSWORD|CHAT|USER_ID/;
export function settingsSnapshot(env) {
  const out = {};
  for (const k of Object.keys(env || {}).sort()) {
    if (SETTING.test(k) && !SECRETISH.test(k) && typeof env[k] === 'string') out[k] = env[k];
  }
  return out;
}

// Hours of one source that are complete and not saved yet, oldest first.
export async function hoursDue({ bucket, source, market, env, now }) {
  const last = Math.floor((now - SETTLE_MS) / HOUR) * HOUR - HOUR;
  const first = Math.floor((now - source.keepHours(env) * HOUR) / HOUR) * HOUR;
  if (last < first) return [];
  const done = new Set();
  let cursor;
  do {
    const r = await bucket.list({ prefix: indexDir({ source: source.id, market }), startAfter: indexPath({ source: source.id, market, hour: first - HOUR }), cursor, limit: 1000 });
    for (const o of r.objects) { const h = hourOfIndex(o.key); if (h != null) done.add(h); }
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  const due = [];
  for (let h = first; h <= last; h += HOUR) if (!done.has(h)) due.push(h);
  return due;
}

// One hour of one source: every dataset as a gzip CSV, then its progress file. Returns the progress record.
export async function archiveHour({ bucket, source, market, hour, env, readRange, now, version }) {
  const out = await source.collect(hour, { readRange, market, env });
  const files = {};
  for (const d of Object.values(out)) {
    const key = filePath({ venue: d.venue, market, dataset: d.dataset, hour });
    const body = await gzip(`${d.cols.join(',')}\n${d.lines.join('\n')}\n`);
    await bucket.put(key, body, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { lines: String(d.lines.length), minutes: String(d.minutes) } });
    files[d.dataset] = { key, venue: d.venue, lines: d.lines.length, minutes: d.minutes, bytes: body.length };
  }
  // Settings are only known for the hour just ended; older hours (the first backfill, catch-ups) say so.
  const fresh = now - hour < 2 * HOUR;
  const rec = {
    layout: LAYOUT, source: source.id, market, hour, hourUtc: new Date(hour).toISOString(), savedAt: now,
    version: fresh ? version : null, settings: fresh ? settingsSnapshot(env) : null,
    ...(source.quality ? source.quality(out, env) : {}),
    files,
  };
  await bucket.put(indexPath({ source: source.id, market, hour }), JSON.stringify(rec), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: rec.rowsPct != null ? { rowsPct: String(rec.rowsPct) } : {},   // so /archive counts gaps from one listing
  });
  return rec;
}

// The cron job: for each source, up to MAX_HOURS_PER_RUN hours not saved yet, oldest first (the oldest are the
// next to be deleted by the engine). Errors stop that source for this run; the next run retries the same hour.
export async function runArchive({ bucket, sources, env, readRange, now = Date.now(), version = '', maxHours = MAX_HOURS_PER_RUN }) {
  const market = env.MARKET || 'BTC-USD-PERP';
  const report = [];
  for (const source of sources) {
    const r = { source: source.id, saved: [], due: 0, error: null };
    try {
      const due = await hoursDue({ bucket, source, market, env, now });
      r.due = due.length;
      for (const hour of due.slice(0, maxHours)) {
        const rec = await archiveHour({ bucket, source, market, hour, env, readRange, now, version });
        r.saved.push({ hour, files: Object.keys(rec.files).length, rowsPct: rec.rowsPct ?? null });
      }
    } catch (e) { r.error = String(e?.message || e).slice(0, 200); }
    report.push(r);
  }
  return report;
}

export const GAP_PCT = 95;   // an hour with fewer of its 100 ms rows counts as incomplete
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
// What /archive answers: per source, the hours saved in the engine's keep window, gaps, backlog, last hour's size.
export async function archiveStatus({ bucket, sources, env, now = Date.now() }) {
  if (!bucket) return 'Archive: the R2 bucket (ARCHIVE binding) is not connected yet.';
  const market = env.MARKET || 'BTC-USD-PERP';
  const lines = [];
  for (const source of sources) {
    const due = await hoursDue({ bucket, source, market, env, now });
    const all = [];   // [hour, rowsPct]
    let cursor;
    do {
      const r = await bucket.list({ prefix: indexDir({ source: source.id, market }), cursor, limit: 1000, include: ['customMetadata'] });
      for (const o of r.objects) { const h = hourOfIndex(o.key); if (h != null) all.push([h, o.customMetadata?.rowsPct != null ? Number(o.customMetadata.rowsPct) : null]); }
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    all.sort((a, b) => a[0] - b[0]);
    const iso = (t) => `${new Date(t).toISOString().slice(0, 13).replace('T', ' ')}h`;
    lines.push(`${source.id} (${market}): ${all.length} hours saved${all.length ? `, ${iso(all[0][0])} to ${iso(all[all.length - 1][0])} UTC` : ''}.`);
    lines.push(`  To save: ${due.length} hour${due.length === 1 ? '' : 's'}${due.length ? `, oldest ${iso(due[0])} UTC` : ''}.`);
    const gaps = all.filter(([, p]) => p != null && p < GAP_PCT).map(([h]) => h);
    if (gaps.length) lines.push(`  Incomplete hours (100 ms rows under ${GAP_PCT}%): ${gaps.length}, latest ${iso(gaps[gaps.length - 1])} UTC.`);
    if (all.length) {
      const obj = await bucket.get(indexPath({ source: source.id, market, hour: all[all.length - 1][0] }));
      const rec = obj ? await obj.json().catch(() => null) : null;
      if (rec) {
        const bytes = Object.values(rec.files || {}).reduce((s, f) => s + (f.bytes || 0), 0);
        lines.push(`  Last hour: ${Object.keys(rec.files || {}).length} files, ${mb(bytes)}${rec.rowsPct != null ? `, 100 ms rows ${rec.rowsPct}% complete` : ''}.`);
      }
    }
  }
  return `Archive (Cloudflare R2, private)\n${lines.join('\n')}`;
}
