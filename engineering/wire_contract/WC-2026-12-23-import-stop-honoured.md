# WC-2026-12-23-import-stop-honoured — a stopped import writes no further row and says what it left

- **Date:** 2026-12-23 (RC deep re-audit RDA-293, RDA-316, lane L3).
- **Decision:** the CSV, MARC21 and Zotero imports ask the job's stop signal (a job-tray Cancel, the
  lane's deadline, a shutdown) between records, as `module.ts` `signal` requires. A record is one
  transaction: the one being written ends, the next is not begun.
- **Shape before:** the signal reached only the CSV parser; every remaining row was written after the
  stop, and the report was that of a finished import.
- **Shape after (TS):** `data.stopped` (new, boolean) on the three answers, and a summary that says so.
  - CSV, per file: `rows_not_reached` (new, integer); the first `errors` line is `The import was
    stopped: <n> rows were not imported. What was imported before stays.`. A file not opened is
    reported `ok: false`, `bulk_process_id: null`, `Not opened: the import was stopped`.
  - MARC21, Zotero: the same first `errors` line, in records. A stopped run keeps its uploaded files
    (Zotero) and its Values form. An attachment left is its own line.
- **Also:** Zotero's attachments are written while the import is still a live run, so
  `bulk_revert_process` refuses until they end.
- **Gates:** `test/unit/import_csv_chunked_plan_native.test.ts` (E),
  `test/unit/import_mapped_row_verdict_native.test.ts` (S1, S2),
  `test/unit/tool_import_zotero_native.test.ts` (attachments).
