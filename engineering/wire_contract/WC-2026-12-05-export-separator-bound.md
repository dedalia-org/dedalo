# WC-2026-12-05-export-separator-bound — a caller's export separator is at most 32 characters; an empty glue never splits the parents mirror

- **Date:** 2026-12-05 (RC deep audit RCX-005; lane W3).
- **Why:** the caller's own ddo set `fields_separator` / `records_separator` to any string and the
  value fold repeated it once per joined value: a 1 MiB records_separator over 600 targets built a
  628M-char cell (1.27 GB RSS) in one tool_export request. With `records_separator: ''` the WC-049
  parents mirror split the record text on '' — one chain copy per character.
- **Shape before:** any string separator accepted from the caller's ddo; `''` split per character.
- **Shape after:** a caller ddo separator longer than 32 characters →
  `request.invalid_options` (tool_export get_export_grid and the background artifact build alike;
  refused, never truncated). Ontology-declared separators are unchanged. An empty glue makes the
  WC-049 mirror one piece per record (a consumer cannot split on '').
- **Compatibility:** shipped glues are a few characters (`' | '`, `', '`, `'<br>'`, a newline).
- **Gates:** `test/unit/export_separator_bound_native.test.ts` (through `toolExportGetExportGrid`:
  32 exports, 33 refused; the empty-glue mirror). Mutants red.
