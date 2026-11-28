# WC-2026-11-28-import-files-locked-fill — tool_import_files fill-when-empty decided on the locked row

- **Date:** 2026-11-28 (RCD-40 sibling, rc delta audit 2026-11-27 completeness critic). Twin of
  WC-2026-11-28-tool-tc-locked-rewrite.
- **Decision:** none new — the locked read-modify-write law every whole-key writer follows
  (`readMatrixKeyForUpdate`, `src/core/db/matrix_write.ts`; tool_tc, translation.ts, observers.ts).
- **Shape before:** `setComponentsData` (`tools/tool_import_files/server/index.ts`) decided the
  `target_filename` / `target_date` "fill only when empty" rule on an UNLOCKED read
  (`readMatrixRecord`, no transaction), then sent `set_data`. The destination may be a
  pre-existing record: a human save committed between the check and the write was overwritten by
  the imported value (the save's own row lock only made the stale write WAIT), and the Time
  Machine row attributed it to the import user.
- **Shape after:** ONE transaction per role write from the check to the save:
  `readMatrixKeyForUpdate` takes the row lock (`FOR NO KEY UPDATE`), the items are decoded through
  `readComponentItems` on the locked re-read (all langs, as before), and `saveComponentData` JOINS
  the transaction. A value committed meanwhile is waited for and SEEN: the role writes nothing.
  `target_date` keeps an unlocked pre-check only to skip the media date extraction on a filled
  record; the extraction runs outside the lock, the decision is re-taken under it. Unchanged:
  request grammar, the write door, refusal codes, the envelope.
- **Gate reconciliation:** `test/unit/import_files_fill_when_empty_locked_native.test.ts` (zzifl
  scratch, two-connection interleave proven by `pg_blocking_pids`: F1 filename, F2 date — curator
  value stands; F3 empty record filled; F4 filled record left alone). Red before F1/F2. No parity
  gate reads this path; no fixture change, no re-harvest.
