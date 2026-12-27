// archive/desk-read.js: where the archive reads our recording (PR #125, Worker split step 5).
//
// The hourly archive used to ask the engine for each hour (/archive/read), so the engine's thread did the reading.
// The desk Worker now holds a copy (desk/src/recorder.js). An hour the desk holds completely (deskCovers) is read
// there; anything else (an hour from before the copy started, a prefix the desk does not get, the desk not
// answering) is read from the engine as before. The answer has the same shape either way: [key, value] pairs.
import { deskCovers } from '../data-run.js';

const keyAt = (prefix, t) => `${prefix}${String(Math.max(0, Math.floor(t))).padStart(15, '0')}`;

// PR #240: a busy minute is saved in several parts: <minute>, <minute>:1, :2 ... :10. Storage lists keys as text, so
// :10 comes before :2, and from the 11th part on (20,000 rows for Binance and Hyperliquid, 2,000 book changes, 5,000
// log lines in one minute) the archive's files had their rows out of time order; none were lost. Every hour read for
// the archive goes through here, so the parts are put back in number order for every source at once.
// Files saved before PR #240 keep their order: sort them by time when reading them.
const PART = /^(.*\d{15}):(\d+)$/;
export function inPartOrder(items) {
  const keyed = [...items].map((item) => {
    const m = PART.exec(String(item[0]));
    return { item, minute: m ? m[1] : String(item[0]), part: m ? Number(m[2]) : 0 };
  });
  keyed.sort((a, b) => (a.minute < b.minute ? -1 : a.minute > b.minute ? 1 : a.part - b.part));
  return keyed.map((x) => x.item);
}

// desk: the Recorder stub (or null); engineRead(prefix, from, to): the old call. Counts where each hour was read.
export function deskRangeReader({ desk, engineRead, log = () => {} }) {
  let cov;   // the desk's coverage, read once per archive run
  const counts = { desk: 0, engine: 0 };
  const read = async (prefix, from, to) => {
    if (desk) {
      try {
        if (cov === undefined) cov = await desk.coverage();
        if (deskCovers(cov, [prefix], from, to)) {
          const got = await desk.list({ prefix, start: keyAt(prefix, from), end: keyAt(prefix, to) });
          counts.desk++;
          return inPartOrder(got);
        }
      } catch (e) {
        cov = null;   // the desk did not answer: the engine for the rest of this run
        log({ event: 'archive.desk_read_failed', prefix, error: String(e?.message || e).slice(0, 160) });
      }
    }
    counts.engine++;
    return inPartOrder(await engineRead(prefix, from, to));
  };
  read.counts = counts;
  return read;
}
