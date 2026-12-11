# WC-2026-12-11-grid-duration-tc — the indexation grid's AV `duration_tc` always spells a TC mark

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-118 / RCX-100 — ledgered on review).
- **Shape before:** the grid's AV `duration_tc` cell was PHP's seg2tc of `tcOut - tcIn`,
  quirks included: an absent `tag_out` (tcOut 0) made the interval negative and the cell
  read `00:00:-67.500`; a remainder of 999.5 ms or more read `.1000`
  (`00:00:01.1000`).
- **Shape after:** the cell is `secondsToTc` (tr_marks.ts): rounded to whole ms first, the
  carry taken into the seconds (`1.9996` → `00:00:02.000`), clamped to
  `[00:00:00.000, 99:59:59.999]` (`-67.5` → `00:00:00.000`). Ordinary intervals are
  unchanged (`12.5 - 5` → `00:00:07.500`, the AV golden). PHP's exact string survives only
  where a parity reader needs it (`optimize_tc.ts` `seg2tcPhpParity`, `virtualTc`).
- **Reason:** a TC cell that is not a TC mark breaks every consumer that parses it back
  (tool_tc, the player seek); one producer spells every mark (RCY-118 class).
- **Gate reconciliation:** no parity fixture holds a degenerate `duration_tc` (the AV
  golden has only the ordinary interval); no re-harvest. Gates: `indexation_grid_av_native`
  ('a float-carry interval…' — the emitted grid cell, built on the test
  chain) and `indexation_grid_tc_native` ('the grid duration_tc cell always spells a TC
  mark' — the formatter's clamp and carry).
