# WC-2026-12-06-export-record-output-bound — one record's export output is sized before it is built

- **Date:** 2026-12-06 (RC deep audit RCX-074, RCX-075; lane W11).
- **Why:**
  - RCX-074: grid_value with fill_the_gaps (the default) places every record-level atom on EVERY
    row of the record, and `recordLines` built all rows (each a cleaned copy) before yielding —
    rows × record-level text in memory before any quota meter.
  - RCX-075: the value format's WC-049 parents mirror repeats the ancestor chain once per
    ` | ` piece of the term: pieces × chain, measured ×250 amplification (100M chars for ONE
    cell from a 400 KB term), quadratic toward the JS string limit.
- **Shape before:** no bound on a record's built output.
- **Shape after:** new operator key `DEDALO_EXPORT_RECORD_MAX_CHARS` (default 33 554 432 = 32 Mi
  characters, clamp ≥ 1 Mi; catalog `ops`, `config.ops.exportRecordMaxChars`; policy number as a
  catalog key per decision D2). `src/diffusion/export/record_bound.ts assertRecordOutputBound`
  refuses past it with `export.format_limit` (`details` `{format: 'export_record', limit}`,
  coordinates value + record), BEFORE the output is built — never truncated:
  1. grid_value: Σ over rows of Σ placed atoms (value length + 1) from the row buckets, checked
     before the first row is built (record id stated).
  2. WC-049 mirror (`mirrorPieces`): pieces (counted, not split) × chain + separators, checked
     before the split/join.
  A refused record ends the export loudly at that record (stream error frame / failed job);
  nothing of it is written.
- **Test seam:** `ExportGridRunOptions.recordMaxChars` (named, like `selectionIdleMs`).
- **Gates:** `test/unit/export_record_bound_native.test.ts` (bound at/over + default = key; mirror
  past the bound refused from its count in < 2 s, small mirror unchanged; zzbib grid: smallest
  passing bound with fill > without, bound between refuses the filled export only and names the
  record). Mutants red: grid check off, mirror check off, rows counted once.
