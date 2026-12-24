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

## Addendum 2026-12-23 (RDA-604, RDA-605) — several languages in a column that has one; an inferred digit

- **RDA-604:** the "two DIFFERENT filled languages" refusal read only a cell KEYED by language, and
  only in some models. In replace mode every other multi-language value of a component that keeps no
  language was saved once per language into the same slice: the last one stayed, an empty one
  cleared the others, and the row was reported as updated. Now judged where a replace is planned
  (`replaceLangGroups`, `src/core/tools/import_data.ts`), for every model, for CSV `import_files`,
  `validate_import` and the mapped importers (MARC21, Zotero, the Values form — over all the values
  of the field together): one filled language, or the same value in several, is ONE save; different
  values are refused with the sentence the keyed cell already had and the stored value is kept. A
  relation's groups are one list of links. Append is unchanged (it adds every value).
- **RDA-605:** a MARC21 year whose first digits are fewer than four is written only when nothing but
  closing brackets, spaces or `, : ;` follows them. `199[8]`, `19[98]`, `19 --`, `19 uu` are refused as
  `19--` was; they were stored as the years 199 and 19.
- **Gate reconciliation:** `import_csv_append_native.test.ts` ("a multi-language cell that REPLACES
  a NON-translatable column"), `marc21_map.test.ts`. No fixture change.

## Addendum 2026-12-23 (RDA-713) — the mapped importers' lists are samples too

- **Shape after (TS), MARC21 and Zotero:** `failed`, `warnings` and `errors` (Zotero: `refused` and the
  notices too) hold at most 100 lines each, room kept for lines of whole records, as the CSV lists do;
  `failed_total`, `warnings_total` (Zotero: `refused_total`) are the exact counts, which the summary
  uses. A cut list adds one line that says how many are omitted.
- **Shape before:** every line of a run was in the answer and in the job's stored frame.
- **Gate:** `test/unit/import_mapped_row_verdict_native.test.ts` (RDA-713). No fixture change.

## Addendum 2026-12-24 (RDA-899, RDA-910) — a value held in no field, name parts

- **RDA-899:** refused, every importer and `validate_import` — a JSON date item that holds something but no
  `start` / `end` / `period` (nor a bare `hour`), a date bound that is no object or has none of the date
  parts, a JSON number item that holds something but no `value`. They replaced the stored value with an item
  that says nothing and were counted as updated. An item with a null value, or only its `id` / `lang`, is
  read as before.
- **RDA-910:** Zotero names are written with their particles and suffix (`Vincent van Gogh`, was
  `Vincent Gogh`, as PHP wrote it); a text part the reader does not know adds a notice.
- **Gate reconciliation:** `import_conform.test.ts`, `csl_json.test.ts`. No fixture change.

## Addendum 2026-12-24 (RDA-1346, RDA-1204) — broken data in a text cell, a PDF already attached

- **RDA-1346:** refused — a cell of a text, e-mail or URI component that opens like Dédalo data (`{"`, `[{`, `["`) and is not
  valid JSON (an e-mail cell also when it ends in `"]`, as the other two already were): `IGNORED: malformed data <cell>`, the record keeps its value. It was stored as its own
  source text and counted as updated. Text in brackets (`[Ac]`) is text, as before.
- **RDA-1204:** Zotero — an attachment with no staged file whose record already holds a file of that
  name answers `<file>: not imported again — the record already holds this file` (a run after a stopped
  one). It answered `staged file not found — not imported`.
- **Gate reconciliation:** `import_conform.test.ts`, `tool_import_zotero_native.test.ts`. No fixture change.
