# WC-2026-12-06-dataframe-orphan-fix-law — one orphan definition for scan, fix and Time Machine; the fix is judged under the lock and authored

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-276).
- Code: `src/core/relations/dataframe.ts` (`isOrphanFrame`, `historyKnownItemIds`,
  `pairableItemIds`, `mainItemsOf`, `frameKeyOf`, `DATAFRAME_DATA_COLUMNS`,
  `fixDataframeOrphanEntries` + `orphanJudge` / `stripSlotOrphans`),
  `src/core/area_maintenance/widgets/dataframe_control.ts` (`examineRow`, `classifyFrame`,
  `rowJudge`, `fixRow`; `run_fix` requires its principal), `src/core/section_record/record_write.ts`
  (removal law: four doors).

## Shape before → after

| Aspect | Before | After |
|---|---|---|
| orphan definition | any frame whose key no live main item holds | THE TM LAW (`isStaleItemFrame`): the key names an item the main's HISTORY knew (`readOtherLangItemIds`, every row one lane) and the live main no longer holds. A never-known key = frame-first → `frame_first` count (new report key + msg clause), never removed |
| fix re-check | byte signature only, under `FOR NO KEY UPDATE` | signature AND the orphan law against the LIVE main read under the lock (a restored item keeps its frame) |
| fix write | raw `updateMatrixKeysData`: no TM row, no stamp, no obligations | `persistRelationRemovalKeys` (removal law, stamps, relation_search, obligations; 4th enumerated door) + the main's lg-nolan frame-lane row (`recordKeyChangeRows`) naming the actor |
| `run_fix` | no author | refuses without a principal (`internal.invariant`); the principal is the actor |
| raw-writer exemptions | `fixDataframeOrphanEntries` exempt in write_obligations (3 rows) + tree_cycle_race census | rows removed (not a raw writer any more) |

A slot key with no ontology node is refused by the history layer (`engine.uncovered_scope`) and
reported as `fix failed` for that row — loud, never a silent strip.

## Gates

`test/unit/dataframe_orphan_fix_native.test.ts` (scan classification, under-lock re-judge,
authored TM row + modified stamp, run_fix author), `test/unit/ws_a_write_path.test.ts` S2-06
(moved onto the real test6813/test6836/test6896 pair, history-known orphans),
`write_obligations_tripwire` (B4 removal law + stripSlotOrphans), `tree_cycle_race_native`.
Mutants red: orphan-law, lock-rejudge, chokepoint, tm-row, runfix-actor.

## Addendum 2026-12-06 — review fold

- **Budget per ROW.** The scan's per-row work is no longer in-memory (a history read per
  row/main, and in fix mode a locked fix transaction), so the table/total budget is checked
  before EACH ROW as well as before each batch (`examineBatch` / `budgetCut`): a cut closes the
  table `budget_exhausted` with `last_id` = the last row examined.
- **The locking SELECT reads the columns** (`lockedRowColumns`): the re-judge sees exactly the
  row it holds; the clone table is refused by `assertMatrixTable` before any lock.
- Gates added: a RACED lock (a writer restores the item before COMMIT, the waiting fix keeps the
  frame), run_fix end to end (principal → actor → scan → fix over a private allowlisted clone:
  `orphans_fixed`, "Orphans removed: N", the TM row's user_id = the principal's), the per-row
  budget cut, an emptied slot is removed; `dataframe_control_scan_native` re-based on the law
  (history seeded; the frame-first case); ws_a S2-06 mints its test6813 host and sweeps it.
  Mutants red: lock-read-outside, budget-per-row, runfix-constant-actor, fixed-count.

## Addendum 2026-12-07 — review of 913a66a8e7..cfd31e67de (#1, #6)

No wire change. The fix-mode gates no longer clone matrix_test into a table pushed onto
`MATRIX_TABLE_ALLOWLIST` at run time: the allowlist is now `Object.freeze`d (sql_confinement
T2 leg), and the gates narrow the scan with the engine's test scope
(`src/core/area_maintenance/widgets/dataframe_scan_test_scope.ts`: an ALS scope that only
NARROWS — the twin rows by bound parameters — and carries the budget clock; refused outside a
test process; no production file opens it, census leg + planted control in
`dataframe_orphan_fix_native`). The row-budget leg is deterministic: the gate's clock passes
the budget only once the fix of row 1 is observed waiting on the writer's lock.
