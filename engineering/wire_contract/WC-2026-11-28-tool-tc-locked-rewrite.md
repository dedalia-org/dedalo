# WC-2026-11-28-tool-tc-locked-rewrite — tool_tc rewrites the lang slice from the row under the lock

- **Date:** 2026-11-28 (RCD-40, rc delta audit 2026-11-27). Addendum-scope of WC-061 (the atomic
  slice write), which owns `change_all_timecodes`.
- **Decision:** none new — the locked read-modify-write law every other whole-key writer already
  follows (`readMatrixKeyForUpdate`, `src/core/db/matrix_write.ts`; translation.ts, observers.ts).
- **Shape before:** the handler read the record UNLOCKED (`readMatrixRecord`), offset the slice,
  and wrote it back whole with one `set_data`. A transcription autosave committed in between was
  silently reverted: the save's own row lock only made the stale write WAIT. The Time Machine row
  attributed the revert to the tool_tc user. A record deleted mid-run answered the save's
  `resource.not_found`.
- **Shape after:** ONE transaction from the read to the save: `readMatrixKeyForUpdate` takes the
  row lock (`FOR NO KEY UPDATE`), the items are decoded through `readComponentItems` on the locked
  re-read, the offset and the skip-when-nothing-moves decision are computed from that row, and
  `saveComponentData` JOINS the transaction (data write + TM row commit with the lock). A
  concurrent edit is now waited for and offset with the rest; the answer's `changes` map is keyed
  over the slice as it stands under the lock. A record deleted mid-run answers
  `tool.target_not_found` (the same code as a record absent at the start), writing nothing.
  Unchanged: request grammar, the write door, the envelope shape, one TM row per changed request.
- **Gate reconciliation:** `test/unit/tool_tc_locked_rewrite_native.test.ts` (zztclu scratch,
  two-connection interleave proven by `pg_blocking_pids`: L1 edit, L2 added item, L3 no-mark edit
  → no write, L4 deleted row, L5 sibling lang). `test/unit/media_timecode.test.ts` unchanged and
  green. No parity gate reads this action; no fixture change, no re-harvest.
