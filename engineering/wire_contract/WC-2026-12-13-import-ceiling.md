# WC-2026-12-13-import-ceiling — one import ceiling, charged before the work; the tool targets door bounded

- **Date:** 2026-12-13 (RC deep audit delta — lane C10: RCY-017, RCY-018 (ceiling half), RCY-051,
  RCY-053, RCY-055, RCY-072, RCY-175).
- Code: `src/core/tools/import_ceiling.ts` (THE law: `openImportCeiling`, `chargeImport`,
  `weighJsonArray`), `src/core/tools/import_csv.ts` (`parseCsvDetailed` charges rows/cells as it
  builds them; `assertCsvHeaderWidth`), `src/core/tools/marc21.ts` (`iterateMarcRecords`,
  `marcRecordUnits`, `MARC_RECORD_MAX_BYTES`), `tools/tool_import_zotero/server/index.ts`,
  `tools/tool_import_marc21/server/index.ts`, `tools/tool_import_dedalo_csv/server/{index,csv_worker}.ts`,
  `src/core/tools/security.ts` (`extractorTargets` / `consumeTargets` / `DistinctTargets`),
  `src/core/tools/module.ts` (extractors are `Iterable`), `tools/tool_import_files/server/index.ts`
  (`processorInputFor`), `src/core/media/tools/crop_coin_pair.ts`.
- Config: `DEDALO_IMPORT_MAX_RECORDS` (200 000), `DEDALO_IMPORT_MAX_UNITS` (2 000 000),
  `DEDALO_TABLE_MAX_COLUMNS` (16 384).

CLASS: an import door that materializes caller-sized input (rows, items, subfields, a header,
an extractor's product) before anything bounds it. Bytes bounded nothing: a 64 MB file of blank
lines or of `{}` items is tens of millions of records. Sites: CSV (get_csv_files, validate_import,
import_files), Zotero (JSON items), MARC21 (records + subfields), the CSV header lookup, every
`targets` / `section_list` extractor of the tool gate.

## Shape before → after

| Door | Before | After |
|---|---|---|
| CSV get_csv_files / validate_import / import_files | every row parsed (blank lines included), then planned | records and cells charged AS the parser builds them; one over a ceiling → the file's `read_error` / `errors[0]` is the sentence `<file>: the import holds more than N records/values, the most this server reads in one import (DEDALO_IMPORT_MAX_…). Nothing was imported — split the file and import the parts.`; import_files reports `ok:false`, `bulk_process_id: null` |
| CSV header | one ontology lookup per header cell, all at once | a header wider than `DEDALO_TABLE_MAX_COLUMNS` refused (`read_error` names the key); distinct cells looked up, 8 at a time, charged to the request budget (`tool_import_dedalo_csv.column_map`) |
| Zotero import_files | `JSON.parse` + map of every item | items and values counted on the TEXT first (linear scanner); a batch over a ceiling is refused WHOLE (`request.invalid_data`, the sentence above) — nothing parsed, nothing written |
| MARC21 | the whole file split, parsed and mapped at once | record by record: charged (1 record + its subfield count), parsed, mapped, dropped; a record longer than ISO 2709's 99 999 bytes is a per-record error (`MARC record of N bytes, longer than the 99999 bytes ISO 2709 allows`), the rest read |
| tool gate `targets` / `section_list` | the extractor's whole array built, then judged | the extractor is an `Iterable` (product extractors are generators); each pulled entry charged to the request budget (`tool_request.targets`) and the door's own ceiling (one request's work budget, also outside a request); entries DEDUPED by their scalar fields (a target is a scalar or a flat object of scalars — any other shape is a denial, `invalid permission target`); more distinct targets than `SERVER_REQUEST_MAX_ARRAY` → `request.budget_exceeded` {bound:'array'}; pulls past the ceiling → {bound:'work'} |
| import_files `file_processor` action | the processor ran on the CLIENT's options (`file_path`, `user_id`) | the input is built server-side: the session user's staging dir + the sanitized `key_dir` / `tmp_name` (both required, `request.invalid_options` otherwise); only `file_name` and `file_processor_properties` are copied from the client, by name — no record target, no nested client map (`tool_config`, `components_temp_data`); `crop_50` itself refuses a source outside the caller's staging dir |
| staged `component_json` upload (`tool_upload` staged JSON) | `JSON.parse` of the whole decoded file | values counted on the TEXT first against `DEDALO_IMPORT_MAX_UNITS` (same scanner); over it → `request.invalid_data` naming the key, nothing parsed |
| `tool_update_cache` `update_cache` | every `components_selection` entry run, repeats included | the selection is deduped by tipo (first kept) before the run; the gate's targets were already distinct |
| Zotero attachments | the uploaded `files_data` scanned once per committed item | indexed by display name once per run (first of a name kept — the scan's answer) |

## Gates

- `test/unit/import_ceiling_native.test.ts` A–O. Mutants red: CSV row charge (C, D), Zotero weigh
  (F), MARC charge (G, H), distinct cap (J), per-entry charge (K), pull ceiling (K2), dedupe end
  marker (N), JSON dedupe key (M, N, O).
- `test/unit/tool_import_files.test.ts` "RCY-175" (two legs). Mutants red: raw options, crop guard.
- Review folds: `import_ceiling_native` P (update_cache dedupe, linear); `tool_upload_json_native`
  "values are weighed before the parse"; `import_parser_linear_native` (MARC length law + the same
  attack within the record length). Mutants red: dedupe dropped, weigh dropped, length check
  dropped.

## Fixture interaction

None: imports under the ceilings answer as before; no frozen fixture holds an import refusal.

## Addendum 2026-12-17 — `DEDALO_IMPORT_MAX_UNITS` is item-weighted (RCZ-008, owner-confirmed 2026-12-17)

A value is counted once per ITEM it imports: a list cell of a CSV file counts its items (`1,2,3`
for a portal is 3, `a|b<>c` for dates is 3 — `splitImportList` charges the separators, the cell
itself was charged once by the parser), a JSON cell its values. The key's meaning in the config
catalog (`src/config/catalog/ops.ts`) says so. Owner-confirmed 2026-12-17; the default
(2 000 000) and the floor (10 000) are unchanged. Gates: `import_ceiling_native` U/T (every
splitting conform facet of `IMPORT_CONFORM`, the per-value boundary).
