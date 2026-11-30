# WC-2026-11-30-observed-data-tag-projection — a tag payload reaches a mirror as an ADDRESS only

- **Date:** 2026-11-30 (RC deep audit, RCX-259 + RCX-106; W5). Amends
  WC-2026-10-30-observer-external-value-laws (law (a), set_observed_data / get_locators_of_tags).
- **Decision:** DEC-12 (gated: `test/unit/observer_observed_data_native.test.ts` 9 forged
  `type`/tag keys dropped, no dd96 index row; 10 the declared-target predicate; 11 a tag id past
  int4 leaves the save and the refresh working. `test/unit/observer_reconcile_sweep_native.test.ts`:
  a throwing candidate is counted and named, the sweep continues. Mutants: projection off, target
  gate off, int4 filter off, isolation off — all red).
- **Shape before (TS):**
  1. law (a) copied EVERY key of the editor-typed tag JSON into the mirror slot, `type` included
     (`{'type':'dd96','tag_id':…}` forged an indexation edge in matrix_relation_index that no
     indexation component holds and no UI could remove), into any section with a matrix table.
  2. the gone-record probe cast tag ids to `int[]` with only a safe-integer filter: one id past
     int4 threw 22003 inside every recompute of that mirror, for good.
  3. `reconcileObserverMirrors` had no per-candidate isolation: that throw aborted the CLI, the
     registry run and the update run's ancillary reconcile at that record.
- **Shape after (TS):**
  1. each tag locator is projected to `{section_tipo, section_id, component_tipo?}`; the item takes
     the observer's own relation type (the merge's fallbackType). Locators into a section the
     mirror component does not declare as a target (`resolveCallerTargets` + `isTargetAllowed`,
     the save door's gate 1, incl. its "no declaration" exemption) are not mirrored — logged,
     counter `observers_observed_data_off_target`.
  2. the probe keeps only `fitsInt4Id` ids: an out-of-range id names no record (the gone-record
     rule drops it).
  3. a throwing candidate is logged (`<observer> @ <section>/<id>: FAILED …`), counted in the new
     `ReconcileSummary.recomputeFailed`, and the sweep continues; the CLI exits 1 and the update
     run's ancillary reconcile phase fails on a non-zero count (after the full sweep).
- **Response shape:** mirror slots of law (a) lose any payload key beyond the address; their `type`
  is the observer's. `ReconcileSummary` gains `recomputeFailed`.
- **To verify on a real install:** numisdata563's targets come from `hierarchy_types` 7; a legend
  whose svg tags address a section outside that set is no longer mirrored (logged + counted).
- **Gate reconciliation:** no fixture holds a forged tag payload; no fixture change.
