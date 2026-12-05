// archive/archive.js: the long-term archive in Cloudflare R2 (PR #114, history sources PR #115).
// Design: archive/dts-archive-design.pdf and archive/archive-backfill-sources.pdf.
//
// Every 10 minutes (the Worker's cron) this job asks each source (sources.js) for the periods it has not saved yet
// and writes each as files, one per dataset, in a private R2 bucket. A period is "done" once its progress file
// (v1/_index/...) is written, last; a failed period leaves none and is simply redone next run.
//   - recorder sources (our engine's recording): whole hours still kept by the engine, oldest first (the oldest
//     are the next to be deleted). Files: gzip CSV.
//   - history sources (a venue's own history, fetched later): whole days, newest first, a few per run.
//
//   v1/venue=paradex/market=BTC-USD-PERP/dataset=trades/date=2026-12-04/paradex_BTC-USD-PERP_trades_2026-12-04_09h.csv.gz
//   v1/venue=paradex/market=BTC-USD-PERP/dataset=candles/date=2026-12-03/paradex_BTC-USD-PERP_candles_2026-12-03.csv.gz
//   v1/_index/source=dts/market=BTC-USD-PERP/date=2026-12-04/09h.json   (hourly source)
//   v1/_index/source=paradex-history/market=BTC-USD-PERP/date=2026-12-03/day.json   (daily source)
//
// Each source names its bucket binding (default ARCHIVE). Binance research files go to a separate bucket
// (RESEARCH), so they can be deleted in one go before live trading (Thierry, 4 Dec 2026).
//
// It runs from the Worker, not inside the engine: the engine only answers short read-only calls (/archive/read),
// so its quoting thread does no compressing, downloading or uploading. The same code can move to the planned desk
// Worker unchanged. Read-only for the engine; writes only to R2.
const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const LAYOUT = 'v1';
export const MAX_HOURS_PER_RUN = 4;      // recorder: 4 hours per run, every 10 min: a full 7-day backlog in about 7 hours
export const SETTLE_MS = 3 * 60_000;     // an hour is archived once it ended 3 min ago (its last minute is saved)

const pad = (n) => String(n).padStart(2, '0');
const day = (t) => new Date(t).toISOString().slice(0, 10);
const hh = (t) => pad(new Date(t).getUTCHours());
const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '-');
export const stepOf = (source) => (source.stepHours || 1) * HOUR;
const daily = (step) => step >= DAY;
export const marketOf = (source, env) => (source.market ? source.market(env) : env.MARKET || 'BTC-USD-PERP');

export function filePath({ venue, market, dataset, hour, step = HOUR, ext = 'csv.gz', name }) {
  const v = safe(venue), m = safe(market), d = safe(dataset);
  const file = name ? safe(name) : `${v}_${m}_${d}_${day(hour)}${daily(step) ? '' : `_${hh(hour)}h`}.${ext}`;
  return `${LAYOUT}/venue=${v}/market=${m}/dataset=${d}/date=${day(hour)}/${file}`;
}
export const indexDir = ({ source, market }) => `${LAYOUT}/_index/source=${safe(source)}/market=${safe(market)}/`;
export const indexPath = ({ source, market, hour, step = HOUR }) => `${indexDir({ source, market })}date=${day(hour)}/${daily(step) ? 'day' : `${hh(hour)}h`}.json`;
// Progress file name -> the period start it stands for.
export function hourOfIndex(key) {
  const m = /date=(\d{4}-\d{2}-\d{2})\/(?:(\d{2})h|day)\.json$/.exec(key);
  return m ? Date.parse(`${m[1]}T${m[2] || '00'}:00:00Z`) : null;
}

// PR #127: a gzip file written piece by piece: produce(write) calls write(text) as often as it likes; only the
// compressed bytes stay in memory, never the whole text (a busy hour of Binance trades is ~30 MB of text).
export async function gzipPieces(produce) {
  const cs = new CompressionStream('gzip');
  const out = new Response(cs.readable).arrayBuffer();
  const w = cs.writable.getWriter(), enc = new TextEncoder();
  const extra = await produce((text) => (text ? w.write(enc.encode(text)) : null));
  await w.close();
  return { bytes: new Uint8Array(await out), extra };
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
const SETTING = /^(QUOTE_|H1_|SNAPSHOT_MS$|VAMP_|PARADEX_ENV$|PARADEX_INTERACTIVE$|PARADEX_BOOK_FEED$|PARADEX_RETAIL_BOOK_FEED$|MARKET$|MAX_|ORDER_SIZE$|EXEC_MODE$|ENGINE_REGION$|ENGINE_SLOT$|PERP_RELAY_SLOT$|QUOTING$|ARCHIVE_)/;
const SECRETISH = /KEY|TOKEN|SECRET|ACCOUNT|PASSWORD|CHAT|USER_ID/;
export function settingsSnapshot(env) {
  const out = {};
  for (const k of Object.keys(env || {}).sort()) {
    if (SETTING.test(k) && !SECRETISH.test(k) && typeof env[k] === 'string') out[k] = env[k];
  }
  return out;
}

// The periods a source may save now: [first, last] starts, both included.
export function rangeOf(source, env, now) {
  if (source.range) return source.range(env, now);
  const step = stepOf(source);
  return { first: Math.floor((now - source.keepHours(env) * HOUR) / step) * step, last: Math.floor((now - SETTLE_MS) / step) * step - step };
}

async function doneSet({ bucket, source, market, first }) {
  const step = stepOf(source), done = new Set();
  let cursor;
  do {
    const r = await bucket.list({ prefix: indexDir({ source: source.id, market }), startAfter: indexPath({ source: source.id, market, hour: first - step, step }), cursor, limit: 1000 });
    for (const o of r.objects) { const h = hourOfIndex(o.key); if (h != null) done.add(h); }
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return done;
}

// Periods of one source that are complete and not saved yet, in the order they should be saved.
export async function hoursDue({ bucket, source, market, env, now }) {
  const { first, last } = rangeOf(source, env, now);
  if (!(last >= first)) return [];
  const step = stepOf(source);
  const done = await doneSet({ bucket, source, market, first });
  const due = [];
  for (let h = first; h <= last; h += step) if (!done.has(h)) due.push(h);
  return source.newestFirst ? due.reverse() : due;
}

// One period of one source: every dataset as a file, then its progress file. Returns the progress record.
// A dataset is { venue, dataset, cols, lines, minutes } (written as gzip CSV) or { venue, dataset, raw, ext,
// name?, contentType?, market?, sha256? } (a file kept as the venue published it, e.g. Binance's zip), or the same
// with load() instead of raw: downloaded only when written, so one file at a time sits in memory (null = not published).
export async function archiveHour({ bucket, source, market, hour, env, readRange, readAccount, fetchFn, now, version }) {
  const step = stepOf(source);
  const out = await source.collect(hour, { readRange, readAccount, market, env, fetch: fetchFn, now });
  const files = {}, missing = [];
  for (const [name, d0] of Object.entries(out)) {
    if (!d0 || typeof d0 !== 'object' || !d0.dataset) continue;   // not a file (e.g. a source's own note, PR #132)
    let d = d0;
    if (typeof d0.stream === 'function') {   // PR #127: written piece by piece (d0.stream(write) -> { lines, minutes })
      const key = filePath({ venue: d0.venue, market: d0.market || market, dataset: d0.dataset, hour, step });
      const { bytes, extra } = await gzipPieces(async (write) => { await write(`${d0.cols.join(',')}\n`); return d0.stream(write); });
      const lines = extra?.lines ?? 0;
      d0.count = lines;
      if (!lines) continue;   // nothing that hour: no file, as for an empty dataset
      await bucket.put(key, bytes, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { lines: String(lines), minutes: String(extra?.minutes ?? '') } });
      files[name] = { key, venue: d0.venue, lines, minutes: extra?.minutes ?? null, bytes: bytes.length };
      continue;
    }
    if (typeof d0.load === 'function') {   // a lazy file (downloaded only now, one at a time)
      const got = await d0.load();
      if (!got) { missing.push(name); continue; }
      d = { ...d0, ...got };
    }
    const key = filePath({ venue: d.venue, market: d.market || market, dataset: d.dataset, hour, step, ext: d.raw ? d.ext : 'csv.gz', name: d.name });
    if (d.raw) {
      await bucket.put(key, d.raw, { httpMetadata: { contentType: d.contentType || 'application/octet-stream' }, customMetadata: d.sha256 ? { sha256: d.sha256 } : {} });
      files[name] = { key, venue: d.venue, bytes: d.raw.byteLength ?? d.raw.length, ...(d.sha256 ? { sha256: d.sha256 } : {}) };
    } else {
      const body = await gzip(`${d.cols.join(',')}\n${d.lines.join('\n')}${d.lines.length ? '\n' : ''}`);
      await bucket.put(key, body, { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { lines: String(d.lines.length), minutes: String(d.minutes ?? '') } });
      files[name] = { key, venue: d.venue, lines: d.lines.length, minutes: d.minutes ?? null, bytes: body.length };
    }
  }
  // Settings are only known for the hour just ended (recorder sources); older periods say so.
  const fresh = source.kind === 'recorder' && now - hour < 2 * HOUR;
  const rec = {
    layout: LAYOUT, source: source.id, kind: source.kind, market, hour, hourUtc: new Date(hour).toISOString(), periodHours: step / HOUR, savedAt: now,
    version: fresh ? version : null, settings: fresh ? settingsSnapshot(env) : null,
    ...(source.quality ? source.quality(out, env, hour) : {}),
    ...(missing.length ? { missing } : {}),
    files,
  };
  await bucket.put(indexPath({ source: source.id, market, hour, step }), JSON.stringify(rec), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: rec.rowsPct != null ? { rowsPct: String(rec.rowsPct) } : {},   // so /archive counts gaps from one listing
  });
  return rec;
}

// PR #127: when the previous run was stopped inside a source (Cloudflare ends a run that passes its limits, with no
// message), that source goes last this time, so it cannot hold up every other source run after run.
export function orderAfterStop(sources, last) {
  const stuck = last && last.done === false && last.current;
  if (!stuck || !sources.some((x) => x.id === stuck)) return { sources, stuck: null };
  return { sources: [...sources.filter((x) => x.id !== stuck), ...sources.filter((x) => x.id === stuck)], stuck };
}

// The bucket a source writes to (its binding name, default ARCHIVE).
export const bucketOf = (source, env) => env[source.bucket || 'ARCHIVE'] || null;

// The cron job: for each source whose bucket is bound, up to its per-run count of periods not saved yet. Errors stop
// that source for this run; the next run retries the same period. Sources whose `enabled(env)` is false are skipped.
// PR #126: a run stops starting new periods once it has used RUN_BUDGET_MS of wall time (the next run, 10 min later,
// carries on), and reports after each source (onProgress), so a run that Cloudflare stops still says where it was.
export const RUN_BUDGET_MS = 6 * 60_000;
export async function runArchive({ sources, env, readRange, readAccount, fetchFn = (u, i) => fetch(u, i), now = Date.now(), version = '', maxHours,
  onProgress = null, clock = () => Date.now(), budgetMs = RUN_BUDGET_MS }) {
  const report = [];
  const started = clock();
  for (const source of sources) {
    const bucket = bucketOf(source, env);
    if (!bucket || (source.enabled && !source.enabled(env))) continue;
    const market = marketOf(source, env);
    const r = { source: source.id, saved: [], due: 0, error: null };
    if (onProgress) await onProgress(report, source.id);
    try {
      const due = await hoursDue({ bucket, source, market, env, now });
      r.due = due.length;
      for (const hour of due.slice(0, maxHours ?? source.perRun ?? MAX_HOURS_PER_RUN)) {
        if (clock() - started > budgetMs) { r.paused = true; break; }   // out of time: the next run goes on
        try {
          const rec = await archiveHour({ bucket, source, market, hour, env, readRange, readAccount, fetchFn, now, version });
          r.saved.push({ hour, files: Object.keys(rec.files).length, rowsPct: rec.rowsPct ?? null, ...(rec.alert ? { alert: rec.alert } : {}) });
        } catch (e) {
          // PR #132: a history day that fails (Paradex busy) no longer blocks the older days behind it: noted, and the
          // run goes on to the next one; the failed day is tried again next run. Our own recording still stops here
          // (oldest first: its hours must not be skipped).
          r.error = `${new Date(hour).toISOString().slice(0, source.kind === 'history' && stepOf(source) >= DAY ? 10 : 13).replace('T', ' ')}: ${String(e?.message || e).slice(0, 300)}`;
          if (source.kind !== 'history') break;
        }
      }
    } catch (e) { r.error = String(e?.message || e).slice(0, 300); }
    report.push(r);
  }
  return report;
}

// Text cut into lines of at most n characters, at spaces where possible.
export function wrap(text, n) {
  const out = [];
  let line = '';
  for (const word of String(text).split(' ')) {
    for (let w = word; w.length; ) {
      const room = line ? n - line.length - 1 : n;
      if (w.length <= room) { line = line ? `${line} ${w}` : w; w = ''; }
      else if (line) { out.push(line); line = ''; }
      else { out.push(w.slice(0, n)); w = w.slice(n); }
    }
  }
  if (line) out.push(line);
  return out;
}

export const LAST_RUN_KEY = `${LAYOUT}/_index/last-run.json`;   // the cron's last report (worker.js)
export const GAP_PCT = 95;   // an hour with fewer of its 100 ms rows counts as incomplete
const mb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
// What /archive answers: per source, the periods saved, still to save, gaps, last period's size.
export async function archiveStatus({ sources, env, now = Date.now() }) {
  const lines = [];
  for (const source of sources) {
    const bucket = bucketOf(source, env);
    const market = marketOf(source, env);
    if (!bucket) { lines.push(`${source.id}: bucket ${source.bucket || 'ARCHIVE'} not connected yet.`); continue; }
    if (source.enabled && !source.enabled(env)) { lines.push(`${source.id}: off.`); continue; }
    const step = stepOf(source), unit = daily(step) ? 'day' : 'hour';
    const due = await hoursDue({ bucket, source, market, env, now });
    const all = [];   // [period start, rowsPct]
    let cursor;
    do {
      const r = await bucket.list({ prefix: indexDir({ source: source.id, market }), cursor, limit: 1000, include: ['customMetadata'] });
      for (const o of r.objects) { const h = hourOfIndex(o.key); if (h != null) all.push([h, o.customMetadata?.rowsPct != null ? Number(o.customMetadata.rowsPct) : null]); }
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    all.sort((a, b) => a[0] - b[0]);
    const iso = (t) => (daily(step) ? day(t) : `${new Date(t).toISOString().slice(0, 13).replace('T', ' ')}h`);
    lines.push(`${source.id} (${market}${source.bucket && source.bucket !== 'ARCHIVE' ? `, bucket ${source.bucket}` : ''}): ${all.length} ${unit}s saved${all.length ? `, ${iso(all[0][0])} to ${iso(all[all.length - 1][0])} UTC` : ''}.`);
    lines.push(`  To save: ${due.length} ${unit}${due.length === 1 ? '' : 's'}${due.length ? `, next ${iso(due[0])}` : ''}.`);
    const gaps = all.filter(([, p]) => p != null && p < GAP_PCT).map(([h]) => h);
    if (gaps.length) lines.push(`  Incomplete hours (100 ms rows under ${GAP_PCT}%): ${gaps.length}, latest ${iso(gaps[gaps.length - 1])} UTC.`);
    if (all.length) {
      const newest = all[all.length - 1][0];
      const obj = await bucket.get(indexPath({ source: source.id, market, hour: newest, step }));
      const rec = obj ? await obj.json().catch(() => null) : null;
      if (rec) {
        const bytes = Object.values(rec.files || {}).reduce((s, f) => s + (f.bytes || 0), 0);
        lines.push(`  Last ${unit} (${iso(newest)}): ${Object.keys(rec.files || {}).length} files, ${mb(bytes)}${rec.rowsPct != null ? `, 100 ms rows ${rec.rowsPct}% complete` : ''}${rec.missing?.length ? `, not published: ${rec.missing.join(', ')}` : ''}${rec.refused ? `, refused by the venue: ${Object.keys(rec.refused).join(', ')}` : ''}.`);
      }
    }
  }
  const lastObj = env.ARCHIVE ? await env.ARCHIVE.get(LAST_RUN_KEY).catch(() => null) : null;
  const last = lastObj ? await lastObj.json().catch(() => null) : null;
  if (last) {
    const ago = (t) => Math.max(0, Math.round((now - t) / 60_000));
    const errs = (last.report || []).filter((r) => r.error);
    // PR #126: a run writes its progress before each source; one that never finished says where it stopped.
    if (last.done === false) {
      // PR #135: a run that started under 12 min ago may simply still be going (runs take a few minutes).
      const mins = ago(last.startedAt ?? last.at);
      lines.push(mins < 12 ? `Last run: still running, now at ${last.current || '?'} (started ${mins} min ago).` : `Last run: stopped in ${last.current || '?'} (started ${mins} min ago, not finished).`);
    } else lines.push(`Last run ${ago(last.at)} min ago${errs.length ? '' : ', no errors'}.`);
    // PR #132: the error in full, cut into short lines so it fits on a phone (it was cut off at the screen's edge).
    for (const r of errs) lines.push(...wrap(`${r.source} failed: ${r.error}`, 44).map((l, i) => `${i ? '    ' : '  '}${l}`));
  }
  return `Archive (Cloudflare R2, private)\n${lines.join('\n')}`;
}
