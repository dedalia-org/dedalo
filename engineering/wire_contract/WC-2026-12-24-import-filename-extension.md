# WC-2026-12-24-import-filename-extension — a filename keeps its id, base name and field letter for every supported format

- **Date:** 2026-12-24 (Phase C2 re-audit, RDA-943).
- **Decision:** deliberate divergence from PHP `tool_import_files::get_file_data`, whose pattern
  takes only an extension of 3 or 4 letters.
- **Code:** `tools/tool_import_files/server/filename_grammar.ts` (`parseFilename`),
  `tools/tool_import_files/js/filename_field_letter.js`.

## Shape before → after

| name | Before | After |
|---|---|---|
| `73-interview-A.mp4`, `.mp3`, `.jp2`, `.pages` | no id, no base name, no letter: a new record, the global target field | id `73`, base name `interview`, letter `A`, as for `.mov` |
| an extension of 3 or 4 letters | — | unchanged |
| an extension of 1 character, of more than 8, or of digits only | nothing read | unchanged |

- **Records already stored:** unchanged. A recording imported before sits in the record the import
  created for it.
- **Gate reconciliation:** the frozen PHP corpus (`test/parity/import_files_filename_differential.test.ts`)
  holds no such name and stays green; `test/unit/import_files_field_letter.test.ts` reads every
  configured upload format, `test/unit/tool_import_files.test.ts` the host record.
