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

## Addendum 2026-12-24 (RDA-1344) — a JSON cell read as an old export says so

- **RDA-1344:** a `component_json` cell that is an object with one `lg-*` key holding a non-empty list is
  still read as a legacy export by language (the key is dropped, each element is an item), and now carries a
  cell warning that names the dropped key and the `dedalo_data` wrapper that keeps the object whole.
- **Gate reconciliation:** `import_conform.test.ts`. No fixture change.

## Addendum 2026-12-24 (RDA-1390, RDA-1768, RDA-1436, RDA-1739) — dates, numbers and positions read in part

- **RDA-1390:** MARC21, a rule with `partial_left_content` and `date_format: "year"` (the shipped publication
  date) — a text that says more than its first year (`1990-2000`, `1987?`, `1987 [i.e. 1978]`) is still
  stored as that year, and adds a `warnings` line: `the date '<text>' was stored as the year <n> only`.
- **RDA-1768:** MARC21, `partial_left_content` without `date_format` — a text without digits, or a number past
  2^53, is refused (`no exact number in '<text>'`, no `dd_action` companion). It stored 0 (as PHP did, but PHP
  wrote no companion) or another number.
- **RDA-1436:** Zotero — a `circa`, `literal` or other qualifier beside `date-parts` adds a notice; the date is
  stored as before.
- **RDA-1739:** refused — a flat coordinate cell with no decimal point whose commas are spaced unevenly
  (`41,38, 2,17`): it was stored as latitude 41, longitude 38.
- **Gate reconciliation:** `marc21_map.test.ts`, `tool_import_marc21.test.ts` G6, `csl_json.test.ts`,
  `import_conform.test.ts`. No fixture change.

## Addendum 2026-12-24 (RDA-1665, RDA-1666, RDA-1681, RDA-1682) — the RDF/XML reader reads what the document says

- **Shape before:** a CDATA text was lost or cut; a `>` inside a quoted attribute ended the tag (the link became a
  text); an entity declared in the DOCTYPE stayed as `&name;`, so its resource became an address of the
  document's own site; `&constructor;` became JavaScript source; a text split by a comment, and an XML literal
  with inline markup, lost the blanks between its words.
- **Shape after:** all of them are read as XML reads them (`rdf` subjects, the planned values and links). Entities
  that expand past 20 MiB in all refuse the document (`tool.rdf_graph_too_large`). An entity nobody declares, or an
  external one, stays as written.
- **Gate reconciliation:** `tier1_parsers_native.test.ts`, `rdf_graph.test.ts`. No fixture change.

## Addendum 2026-12-24 (RDA-1098) — the other Zotero lists are samples too

- **Shape after (TS), Zotero:** `attachments`, `created_at_id`, `updated_at_id` and `taken_over_at_id` hold
  at most 100 entries, then one line that says how many are omitted (a string, also in the id lists);
  `attachments_total` (new) is the exact number of attachment lines.
- **Shape before:** they were whole: one line for every reference whose PDF was not uploaded.
- **Client:** unchanged; the shared import report prints the last line as it is.
- **Gate:** `test/unit/tool_import_zotero_native.test.ts` (RDA-1098). No fixture change.
