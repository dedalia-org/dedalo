# WC-2026-12-23-sweep-report-lines-bounded — a sweep lists 100 lines of a kind and counts them all

- **Date:** 2026-12-23 (RC deep re-audit RDA-361, RDA-309, lane L3).
- **Decision:** the CSV import's report law (WC-2026-12-23-import-reports-count-everything) holds for
  the two sweeps over a selection, `tool_update_cache` and `tool_propagate_component_data`. One
  sink, `src/core/tools/run_report.ts`; no new bound: the CSV report's 100 lines per kind.
- **Shape before:** `data.errors` held one string per refused or failed record × component, without
  limit.
- **Shape after (TS):** `data.errors` holds at most 100 lines of each kind, then, for a cut kind,
  `<k> more <kind> omitted — only 100 are listed`. `update_cache`'s counts (`refused`,
  `media_errors`, `companion_errors`, `transcription_errors`, …) are exact, as before;
  `propagate_component_data` gains `errors_total`.
- **Also:** `update_cache` regenerates what a selected `component_alias` stores under its target,
  whatever the target's model (before: only an external mirror); an alias and its target ticked
  together run once per record.
- **Gates:** `test/unit/update_cache_locked_resave_native.test.ts` (A1, A2, B1).
