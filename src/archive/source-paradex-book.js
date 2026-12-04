// archive/source-paradex-book.js: Paradex's order book, top 15 levels at each change, copied every hour (PR #124).
//
// Recorded by the engine (depth-rec.js) for both books: the API (Pro) book under h1d: and the Retail book under h1dr:,
// kept H1_DEPTH_KEEP_HOURS (48 h). This adapter copies each hour to the archive:
//   venue paradex / dataset book-top15          (the API book our Pro orders trade against)
//   venue paradex / dataset book-retail-top15   (the Retail book, with RPI orders)
// One line per change with the whole top 15 (depth-rec.js DEPTH_COLS). No venue sells this history: it only
// exists because we record it.
import { H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX, DEPTH_COLS } from '../depth-rec.js';

const HOUR = 3_600_000;
const SLICE = 10 * 60_000;   // ~3,500 rows a book per 10 minutes
export const PARADEX_BOOK_PREFIXES = [H1_DEPTH_PREFIX, H1_DEPTH_RETAIL_PREFIX];
const cell = (v) => (v == null || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v));

export const paradexBookSource = {
  id: 'paradex-book',
  kind: 'recorder',
  enabled: (env) => env.H1_DEPTH === 'on',
  keepHours: (env) => Math.max(2, Number(env.H1_DEPTH_KEEP_HOURS) || 48),
  async collect(hour, { readRange }) {
    const out = {};
    for (const [name, prefix] of [['book-top15', H1_DEPTH_PREFIX], ['book-retail-top15', H1_DEPTH_RETAIL_PREFIX]]) {
      const lines = [];
      let minutes = 0;
      for (let a = hour; a < hour + HOUR; a += SLICE) {
        for (const [k, v] of await readRange(prefix, a, a + SLICE)) {
          if (!String(k).slice(prefix.length).includes(':')) minutes++;   // extra keys of a busy minute don't count
          const own = v?.cols || DEPTH_COLS;
          const idx = DEPTH_COLS.map((c) => own.indexOf(c));
          for (const r of v?.rows || []) lines.push(idx.map((i) => (i < 0 ? '' : cell(r[i]))).join(','));
        }
      }
      if (lines.length) out[name] = { venue: 'paradex', dataset: name, cols: DEPTH_COLS, lines, minutes };
    }
    return out;
  },
  quality(out) {
    return { apiChanges: out['book-top15']?.lines.length || 0, retailChanges: out['book-retail-top15']?.lines.length || 0 };
  },
};
