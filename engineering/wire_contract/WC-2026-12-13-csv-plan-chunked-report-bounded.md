# WC-2026-12-13-csv-plan-chunked-report-bounded — CSV import: blank rows aggregated, SKIPPED lines capped

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-018, lane C10).
- **Decision:** REMEDIATION §0 — bound what one request holds by the work, not by bytes; the
  import plan is produced in chunks (`src/core/tools/import_csv.ts` `csvPlanSource`,
  `CSV_PLAN_CHUNK_CELLS`), never whole.
- **Shape before:** `tool_import_dedalo_csv` `import_files` per-file report: every data row
  without a usable key added one `errors` line — `Row <n>: SKIPPED — the mandatory section_id
  is missing or not a number`, or `Row <n>: SKIPPED — <key sentence>` — unbounded (a 200 000-row
  keyless file answered 200 000 sentences, on the wire and in the job's pfile). A BLANK row
  (every cell empty) was planned like any row and reported as one of those SKIPPED lines.
- **Shape after (TS):**
  - the SKIPPED lines are the first `CSV_REPORT_ROW_LINES_MAX` (100), in file order, same
    wording; past them ONE line: `<k> more rows were SKIPPED for a missing or unreadable
    section_id — only the first 100 are listed above`;
  - a blank row is never planned and is not a SKIPPED line: the file's `notices` gains ONE line
    `<n> blank rows (no cell holds a value) were skipped` (notices, not errors: a blank line is
    no defect of the data and the panel paints `errors` red);
  - `rows_total` is unchanged (every data row, blank rows included); `created`, `updated`,
    `failed`, `warnings` are unchanged; the progress frame shape is unchanged.
  - Write semantics unchanged: one transaction per row; the file-whole refusals (refused append,
    no mapped column, foreign column, foreign frame slot/main — RCX-235) still refuse before the
    `dd800` record exists, now judged by a validation pass over every chunk.
- **Reason:** the report is O(rows) payload otherwise; the cap keeps the pattern visible (the
  operator fixes a column, not 200 000 cells) with a bounded answer.
- **Gate reconciliation:** `test/unit/import_csv_chunked_plan_native.test.ts` (leg D: capped
  lines + count line, blank-row notice; legs A–C: bounded heap, event-loop turns, whole-file
  refusal). No parity fixture records an `import_files` report → no fixture change.
- **Open (not changed here), CLOSED 2026-12-23** by WC-2026-12-23-import-reports-count-everything:
  `failed` / `warnings` stay one entry per refused cell, unbounded in a file whose every cell is
  refused; capping them needs a count field the panel reads.
