# WC-2026-12-23-import-reports-count-everything — an import report counts every refused, failed or altered cell, row, record and file

- **Date:** 2026-12-23 (RC deep re-audit RDA-033, RDA-035, RDA-061, lane L).
- **Decision:** one class — an import that loses or alters data and reports success. What an import
  did not write, or wrote differently, is a line of its report; a cell the parser cannot read
  exactly is refused, never approximated. No new bound: `CSV_REPORT_ROW_LINES_MAX` (100) stays.
- **Amends:** WC-2026-12-13-csv-plan-chunked-report-bounded (its open item),
  WC-2026-12-13-mapped-import-row-verdict (the payload of the mapped importers).
- **Shape before:** CSV — `failed` / `warnings` were cut at the cap and every count (panel, summary,
  progress frame) was the length of the cut list; a rolled-back row past the cap was in no list.
  MARC21 — `{summary, errors, created, updated, failed}`; a non-`.mrc` file, a `.mrc` file with no
  record, an unread directory entry and a partial year (`19--` stored as 19) left no line. Zotero —
  an export with no item and an uploaded PDF nothing used left no line. Neither carried the
  executor's warnings.
- **Shape after (TS):**
  - CSV `import_files`, per file: `failed` / `warnings` are samples of at most 100 lines in file
    order, room kept for lines of whole rows; `failed_total` / `warnings_total` (new, integers) are
    the exact counts, also used by the summary, the batch totals and the progress frame. A cut
    list adds one `errors` line: `<k> more failed row issues omitted — only <n> are listed`,
    `<k> more row warnings omitted — only <n> are listed`.
  - MARC21 and Zotero `import_files`: `warnings` (new) — `{section_id, component_tipo, data, msg}`
    per value written in another form than the file's; the lines above are added to `errors`
    (Zotero PDFs: `attachments`); the summary counts them.
  - Conform verdicts, every importer and `validate_import`: refused — a whole number or year past
    2^53, a range with more than two bounds, two DIFFERENT filled languages in a cell of a model that has none (blanks and a repeated value, which v6 exports, are read),
    a key that is no language in a cell keyed by language (`component_json` exempt), text after
    the iri of a LABELLED link cell (`<iri>, <label>`, what the text export writes, is read: its label is
    stored), a non-numeric `zoom` / `alt`, a GeoJSON coordinate that is null, a list entry
    that is no text. Warned — a number its component's format changed, the first of two addresses.
- **Client:** CSV panel reads the totals. MARC21 and Zotero show their answer through one renderer
  (`client/dedalo/core/tools_common/js/import_report.js`): the headline is a success only when no
  list has a line, and the page reloads by the report's button only.
- **Reason:** the operator read "imported successfully" for data that was dropped or changed.
- **Gate reconciliation:** `test/unit/import_csv_execute.test.ts`, `import_conform.test.ts`,
  `import_conform_iri_native.test.ts`, `import_data.test.ts`, `import_mapped_row_verdict_native.test.ts`,
  `marc21.test.ts`, `marc21_map.test.ts`, `tool_import_marc21.test.ts`, `csl_json.test.ts`,
  `tool_import_zotero_native.test.ts`, `client_import_report_render.test.ts`. No parity fixture
  records an import report → no fixture change.
