// archive/source-binance-research.js: Binance's free daily files, for RESEARCH ONLY (PR #115).
//
// Licence (Binance Vision Dataset Terms, 26 Aug 2026): non-commercial; personal backtesting research is allowed;
// live proprietary trading use and hosting copies are not. Thierry's decision (4 Dec 2026): research only, kept in a
// separate private bucket (binding RESEARCH, bucket dts-research-binance) and DELETED before live trading.
// Only the archive job and research replays read it; the quoting and order code never does.
//
// One day per period, newest first, from ARCHIVE_BINANCE_FROM (default 2025-01-01) to 2 days ago (Binance publishes a
// day's files the next day). Each file is kept exactly as Binance published it (zip), after checking it against
// Binance's own SHA-256 checksum file. A file Binance doesn't have for that day is listed as "not published".
import { DAY } from './archive.js';

// What is saved, per day (BTCUSDT). Sizes per day, zipped, seen 4 Dec 2026.
export const BINANCE_DAILY = [
  { dataset: 'perp-aggTrades', path: (s, d) => `futures/um/daily/aggTrades/${s}/${s}-aggTrades-${d}.zip` },            // ~26 MB
  { dataset: 'spot-aggTrades', path: (s, d) => `spot/daily/aggTrades/${s}/${s}-aggTrades-${d}.zip` },                  // ~19 MB
  { dataset: 'perp-bookDepth', path: (s, d) => `futures/um/daily/bookDepth/${s}/${s}-bookDepth-${d}.zip` },            // ~0.6 MB
  { dataset: 'perp-metrics', path: (s, d) => `futures/um/daily/metrics/${s}/${s}-metrics-${d}.zip` },                  // ~12 kB
  { dataset: 'perp-klines-1m', path: (s, d) => `futures/um/daily/klines/${s}/1m/${s}-1m-${d}.zip` },                  // ~60 kB
  { dataset: 'perp-premiumIndex-1m', path: (s, d) => `futures/um/daily/premiumIndexKlines/${s}/1m/${s}-1m-${d}.zip` }, // ~60 kB
];
export const BINANCE_BASE = 'https://data.binance.vision/data/';

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const binanceResearchSource = {
  id: 'binance-research',
  kind: 'history',
  bucket: 'RESEARCH',            // its own bucket: deleted in one go before live trading
  stepHours: 24,
  newestFirst: true,
  perRun: 2,                     // ~90 MB downloaded per run, gently (Binance's terms ask for that)
  market: (env) => env.ARCHIVE_BINANCE_SYMBOL || 'BTCUSDT',
  enabled: (env) => env.ARCHIVE_BINANCE_RESEARCH === 'on',
  range(env, now) {
    const first = Math.floor(Date.parse(env.ARCHIVE_BINANCE_FROM || '2025-01-01') / DAY) * DAY;
    const last = Math.floor(now / DAY) * DAY - 2 * DAY;
    return { first, last };
  },
  // Lazy: each file is downloaded, checked and written one at a time (archive.js calls load()), so at most one
  // file (~26 MB, more on busy days) sits in memory.
  collect(day, { market, fetch: fetchFn }) {
    const d = new Date(day).toISOString().slice(0, 10);
    const out = {};
    for (const f of BINANCE_DAILY) {
      const path = f.path(market, d);
      out[f.dataset] = { venue: 'binance', dataset: f.dataset, ext: 'zip', name: path.split('/').pop(), contentType: 'application/zip',
        async load() {
          const r = await fetchFn(`${BINANCE_BASE}${path}`);
          if (r.status === 404) return null;   // not published for that day
          if (!r.ok) throw new Error(`Binance ${f.dataset} ${d}: HTTP ${r.status}`);
          const body = new Uint8Array(await r.arrayBuffer());
          const c = await fetchFn(`${BINANCE_BASE}${path}.CHECKSUM`);
          if (!c.ok) throw new Error(`Binance ${f.dataset} ${d} checksum: HTTP ${c.status}`);
          const want = (await c.text()).trim().split(/\s+/)[0].toLowerCase();
          const got = hex(await crypto.subtle.digest('SHA-256', body));
          if (want !== got) throw new Error(`Binance ${f.dataset} ${d}: checksum mismatch`);
          return { raw: body, sha256: got };
        } };
    }
    return out;
  },
};
