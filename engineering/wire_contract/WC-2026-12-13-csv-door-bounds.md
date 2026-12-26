# WC-2026-12-13-csv-door-bounds — CSV doors: json cells weighed, preview capped, one read per file

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-018 follow-up — adversarial review of the C10
  import family, lane C10).
- **Decision:** REMEDIATION §0 — bound what one request holds by the work, not by the bytes;
  the import ceiling (`src/core/tools/import_ceiling.ts`) counts what the doors actually build.
- **Shape before:**
  - a json cell was ONE cell to the ceiling whatever it held: a 60 MB `[{},{},…]` cell passed,
    then cost ~1.6 GB per `JSON.parse`, parsed four times per plan pass;
  - `validate_import` cloned every parsed row of the file to keep its 20-row sample; a file
    listed N times in `files[]` was read (and by `import_files`, imported) N times, one report
    entry each;
  - `analyze_csv`'s `sample_data` / `sample_data_errors` checked `SAMPLE_MAX_CHARS` (1 Mi chars)
    after adding a row: one 20 Mi-char row came back whole;
  - every non-empty header cell was looked up in the ontology by its text before the first
    `_` (`test52_my notes` mapped to `test52`).
- **Shape after (TS):**
  - the values inside a cell that opens like json (`[` or `{` after PHP's trim) are charged to the
    FILE's ceiling as units (`DEDALO_IMPORT_MAX_UNITS`), before anything parses it; over it, the
    file is refused with the ceiling's own sentence (`… more than <n> values …`); the planner
    parses each cell once;
  - `validate_import`: `rows_total` still counts every data row of the file and the structure
    checks (width, enclosure, ceiling) still judge every row — only the sample crosses from the
    parse worker;
  - `files[]` is read ONE ENTRY PER FILE NAME (its first entry's `section_tipo` and column map),
    in `validate_import` and `import_files`: the report has one entry per distinct file, and that
    entry's `notices` gains `<file>: listed <n> times in this request — validated|imported once,
    with its first entry's section and column map`; `files_total` (progress) counts distinct files;
  - `sample_data` / `sample_data_errors` never pass `SAMPLE_MAX_CHARS` characters: the row that
    would pass it is CUT — its width kept, the cell that overflows truncated to the room left and
    ending in `…` (U+2026), later cells `''` — and ends the list;
  - a header cell is looked up only when it is tipo-shaped — `[a-z]+[0-9]+`, optionally
    `_<suffix>` parts of `[A-Za-z0-9]` (date order, relation target) — and at most 64 characters;
    any other cell is unmapped (`null` in `ar_columns_map`) without a lookup.
- **Reason:** each was a request whose memory or work grew with what the client chose, not what
  the ceiling admitted (and the header lookups flushed the resolver's 10 000-entry node cache).
- **Gate reconciliation:** `test/unit/import_csv_door_bounds_native.test.ts` (legs J, V, P, S, H).
  `test/unit/import_data.test.ts`: `unwrapDedaloData` results carry the decoded `cell` (internal,
  not on the wire). No parity fixture records these replies → no fixture change.

## Addendum 2026-12-23 (RDA-578, RDA-609) — what a preview ANSWERS is bounded, not only what it reads

- **Class:** a door that bounds what it reads and then copies the file's own text into its answer.
  `validate_import` repeated one long cell in a line per value of it; `get_csv_files` returned each
  header row whole and one 1 Mi sample per file, up to 64 files.
- **Shape after (existing ceilings, none new):**
  - `validate_import`, per file: `failed` / `warnings` hold at most 100 lines
    (`REPORT_LINES_MAX`), `failed_total` / `warnings_total` (new, integers) are the exact counts, as in
    `import_files`. A line's `data` is at most 256 characters of text (a structured value stays an
    object up to 1024 characters of json, else cut text) and its `msg` at most 1024;
  - a value that yields many warnings (numbers rounded, links, language codes) or many date errors
    lists 100 and counts the rest, in both doors;
  - `get_csv_files`: a header cell is shown to 256 characters (`REPORT_DATA_MAX_CHARS`), or in a header of
    more than 4096 columns to its share of 1 Mi characters, never under 64 (`HEADER_CELL_MAX_CHARS`);
    a cut cell ends in `… (N chars)`, counted in that length (corrected 2026-12-24);
    the files of one answer SHARE one `SAMPLE_MAX_CHARS` (1 Mi) for their samples, what a small file
    leaves going to the next ones. The column map is matched by the whole or the shown name;
  - `validate_import` refuses a request naming more than 64 distinct files
    (`MAX_CSV_IMPORT_FILES`, the count `get_csv_files` already lists). `import_files` has had the same limit since
    2026-12-23 (owner decision): refused `request.invalid_options` before any file is read.
- **Gate reconciliation:** `import_csv_door_bounds_native.test.ts` (legs A1–A5),
  `import_conform_iri_native.test.ts`, `import_conform.test.ts`. No fixture change.

## Addendum 2026-12-24 (RDA-1094, RDA-1397)

- `process_uploaded_file` reads `file_data.name` (the user's own file name, as the upload endpoint
  answers it) as the name the file takes in the import folder, NFC-normalised, else `tmp_name`.
  `file_data.file_name`, which no client sent, is no longer read. A name over 200 UTF-8 bytes is
  `request.invalid_options`.
- The 64-file limit refuses a NEW name only; a file already there under that name is replaced.
- Gate: `tool_import_dedalo_csv.test.ts` (RDA-1094, RDA-1397). Fragment `csv-upload-keeps-its-name`.
