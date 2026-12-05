// twap.js: the "position I want" helper of the portfolio design (build step 4). Shared by any strategy that wants to
// move its position from A to B evenly over a time, in slices (TWAP = time-weighted average price), instead of all at
// once. Pure arithmetic: no clock of its own, no orders; the strategy turns the answer into a "take now" wish.
//
//   twapWanted({ start, goal, from, durationMs, slices, t, lot }) -> the position it should have reached at t:
//     slice 1 is due at `from`, the last one at from + durationMs * (slices - 1) / slices; on the lot grid, rounded
//     towards `start` (never ahead of schedule).
//   catchUp(wanted, position, pending, lot) -> { side, size } to take now (whole lots), or null when on schedule.
const r8 = (x) => Math.round(x * 1e8) / 1e8;

export function twapWanted({ start, goal, from, durationMs, slices = 10, t, lot }) {
  if (t < from) return start;
  const n = Math.max(1, Math.floor(slices)), step = Math.max(1, durationMs) / n;
  const done = Math.min(n, Math.floor((t - from) / step) + 1);
  const raw = start + ((goal - start) * done) / n;
  // Whole lots, never past the schedule: round towards the start.
  const lots = goal >= start ? Math.floor(raw / lot + 1e-9) : Math.ceil(raw / lot - 1e-9);
  return r8(done === n ? goal : lots * lot);
}

// The slice number at t (1 = the first, due at `from`), counting on past the last one (so a strategy can try at
// most once a slice, also after the schedule's end, when a slice found no price within its limit).
export function twapSlice({ from, durationMs, slices = 10, t }) {
  const n = Math.max(1, Math.floor(slices)), step = Math.max(1, durationMs) / n;
  return t < from ? 0 : Math.floor((t - from) / step) + 1;
}

export function catchUp(wanted, position, pending, lot) {
  const gap = r8(wanted - position - pending);
  const lots = Math.floor(Math.abs(gap) / lot + 1e-9);
  if (lots < 1) return null;
  return { side: gap > 0 ? 'BUY' : 'SELL', size: r8(lots * lot) };
}
