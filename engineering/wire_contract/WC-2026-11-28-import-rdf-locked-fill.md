# WC-2026-11-28-import-rdf-locked-fill — tool_import_rdf never-overwrite decided on the locked row

- **Date:** 2026-11-28 (RCD-40 sibling, review of c62a1257fe). Twin of
  WC-2026-11-28-import-files-locked-fill.
- **Decision:** none new — the locked read-modify-write law every whole-key writer follows
  (`readMatrixKeyForUpdate`, `src/core/db/matrix_write.ts`; tool_tc, tool_import_files,
  translation.ts, observers.ts).
- **Shape before:** the executor (`tools/tool_import_rdf/server/rdf_import_execute.ts`
  `writePlanFor` → `storedItems`) decided never-overwrite on an UNLOCKED `readMatrixRecord`
  inside the IRI's transaction. Under READ COMMITTED an uncommitted curator save read as empty;
  the save then waited on the curator's row lock and, after the commit, REPLACED a single-choice
  value (plain `set_data`) or APPENDED the remote literal into the now-filled slice.
- **Shape after:** `lockedStoredItems` takes `readMatrixKeyForUpdate` (`FOR NO KEY UPDATE`, held
  to the IRI's COMMIT) on the component key, then decodes the locked re-read; the plan is judged
  on it. A value committed meanwhile is waited for and SEEN: the op is skipped with the usual
  reason (`already set (single choice) — never overwritten` / `not empty in <lang> — never
  overwritten`). Unchanged: request grammar, report shape, reasons, refusal codes, the envelope.
- **Gate reconciliation:** `test/unit/import_rdf_fill_when_empty_locked_native.test.ts` (test3
  runtime records, two-connection interleave proven by `pg_blocking_pids`: R1 select, R2 literal —
  curator value stands; R3 empty record filled). Red before R1/R2. No parity gate reads this path;
  no fixture change, no re-harvest.
