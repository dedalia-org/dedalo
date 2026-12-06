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

## Addendum 2026-12-06 (review fold of ac87be2f47..e63dcf43f5)

- **Code:** the refusal is now its own code, `export.record_too_large` (category `limit`, 429, not
  retryable, `details` `{limit, section_id}` — `section_id` always present, see the second
  addendum), label `error_export_record_too_large` in every catalog. It was `export.format_limit`
  with `format: 'export_record'`, which rendered as a file format the user never picked and
  claimed a format ceiling for an operator limit. Client: rendered by its label like any code
  (no special-casing); a client keyed on `export.format_limit` for this case sees the new code.
- **Mirror bound is the CELL's:** item 2 checked each inner record's piece set alone, so a cell
  folding N related records grew to N × the bound. `join_atoms.ts MirrorTally` now carries ONE
  running size per cell across fold's records loop and its recursion — every piece set and every
  separator the fold will join is added before it is built — and the refusal names the export
  record (`joinExportAtomsMirrored(…, record)`, threaded from `atoms.ts`).
- **Row prediction counts separators:** item 1 counted value + 1 per atom; the join emits the
  segments' records/fields separators (any length the ontology declares). Now
  `join_atoms.ts joinedCharsBound` per cell: value + (levels + 1) × the longest separator the
  atom's path can use — an upper bound, never an undercount.
- **Gates:** `export_record_bound_native` 1/2/3 re-based to the code; 2 asserts ZERO
  `String.prototype.split` calls on the refused path (was a timing check a post-build mutant
  passed); 2b four inner records each under the bound, sum over → refused with `section_id`;
  2c short atoms under a 50-char separator: bound ≥ joined length, exactly-at passes / one below
  refuses. Mutants red: per-record tally, post-build mirror check, value + 1 row count.

## Addendum 2026-12-06 (review fold of 17be5efb3e..79bfb54068)

- **`section_id` is required:** `assertRecordOutputBound` and `MirrorTally` take the record as a
  required field, so every refusal carries `details.section_id` (every catalog label reads it).
- **The mirror tally is EXACT:** a fold that builds no mirror (the plain join, every level below
  the mirror depth, whose mirrors the mirror level discards) runs with no tally, so the total is
  the returned mirror's length — it used to count the discarded levels' separators too.
- **One run bound for both:** the grid's `recordMaxChars` run option now reaches the value-format
  mirror too (`ExportRun.recordMaxChars` → `joinExportAtomsMirrored(…, record, limit)`).
- **Gates through the real grid:** `export_record_bound_native` 3 — twelve one-character title
  values joined by `' | '` (45 built, 24 under the old value+1 prediction): a bound one below the
  BUILT rows refuses with `section_id` (red with the old prediction);
  `tool_export_parents_native` 'RCX-075 through the real grid' — a parents cell refuses at its
  size − 1 naming record 1, passes at its size (red with the record id or the run limit
  dropped); `export_record_bound_native` 2b — exact tally (built length passes, one less refuses)
  with a sub-level below the mirror (red when that level is tallied).
