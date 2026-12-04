// archive/desk-read.js: where the archive reads our recording (PR #125, Worker split step 5).
//
// The hourly archive used to ask the engine for each hour (/archive/read), so the engine's thread did the reading.
// The desk Worker now holds a copy (desk/src/recorder.js). An hour the desk holds completely (deskCovers) is read
// there; anything else (an hour from before the copy started, a prefix the desk does not get, the desk not
// answering) is read from the engine as before. The answer has the same shape either way: [key, value] pairs.
import { deskCovers } from '../data-run.js';

const keyAt = (prefix, t) => `${prefix}${String(Math.max(0, Math.floor(t))).padStart(15, '0')}`;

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
          return got;
        }
      } catch (e) {
        cov = null;   // the desk did not answer: the engine for the rest of this run
        log({ event: 'archive.desk_read_failed', prefix, error: String(e?.message || e).slice(0, 160) });
      }
    }
    counts.engine++;
    return engineRead(prefix, from, to);
  };
  read.counts = counts;
  return read;
}
