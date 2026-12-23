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

## Addendum 2026-12-23 (RDA-713, RDA-720, RDA-760, RDA-768) — the passes the stop did not reach

- **Checking and looking up:** the CSV checking pass and the code lookup of MARC21 and Zotero ask the
  stop too. An import stopped before its first write files no dd800 (`bulk_process_id: null`) and
  counts every record as not reached; a CSV file stopped while checked is `Not opened: the import was
  stopped`. `validate_import` whose request ended is refused (`Not checked: the request ended`).
- **Zotero attachments:** a stop while the PDFs are written is a stopped run: `data.stopped: true`,
  the PDFs left are their own lines, the uploaded files and the Values form are kept.
- **tool_import_files:** `data.stopped` and `data.files_not_reached` (new: boolean, the `tmp_name` of
  each file left). The summary starts with `Stopped.`; the Values form is kept; the client keeps the
  rows of the files left in its upload queue.
- **Gates:** `import_csv_chunked_plan_native` (F), `import_mapped_row_verdict_native` (S1, S3),
  `tool_import_zotero_native` (RDA-720), `tool_import_marc21` (RDA-760),
  `import_files_role_preflight_native` (R19). No fixture change.
