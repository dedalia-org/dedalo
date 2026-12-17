# WC-2026-11-28-locator-id-int4 — a locator id past int4 matches no row, never cast (locator_position order, related search)

- **Date:** 2026-11-28 (RC delta audit, RCD-38 sibling).
- **Decision:** none needed — the old behaviour was an internal error, not a shape; the answer
  follows from the int4 id columns, the law WC-2026-11-28-section-id-int4-bound already applies
  to the Id search leaf.

## Shape before (TS, the defect)

- `sql_assembler.ts` `{mode:'locator_position'}` order: pins checked only `Number.isSafeInteger`,
  then inlined as `array_position(ARRAY[…]::int[], …)`. A `filter_by_locators` pin like
  `3000000000` aborted the WHOLE search with 22003 → `internal.unexpected` 500 (rows, count).
- `search_related.ts` `locatorIndexClause` (find, breakdown, count, the past probes): every
  locator id bound as `$n::int` against `matrix_relation_index.target_section_id` — 22003 past
  int4, 22P02 for a non-integer id (`'abc'`, `1.5`) → the same 500.

## Shape after (TS)

One law, `src/core/search/int4_id.ts` `fitsInt4Id` (integer within `INT4_MIN..INT4_MAX`):

- locator_position: a pin outside int4 is left out of the inlined rank array (it can match no
  row; the relative rank of the in-range pins is unchanged; none left → `ARRAY[]::int[]`, ranks
  nothing). A non-safe-integer pin is still the typed `search.invalid_sqo` refusal.
- related search: such a locator's id predicate is `FALSE` — under OR the other locators' owners
  are kept, under AND no owner qualifies, the count is 0. Never a cast, never a dropped clause.

In-range SQL is byte-identical.

## Reason

A pasted or stale external id in a pin list must not turn a ranked list or a related search into
a 500.

## Gate reconciliation

No frozen-fixture gate carries an out-of-int4 locator id; no fixture edit. Gate:
`test/unit/search_locator_id_int4_native.test.ts` (situation `zzlpi`: executed rank rows with pins
past both int4 ends and at the exact edge, the count path, all-out-of-range; related find OR/AND,
breakdown, count over past-int4, string, non-integer ids).
- **Addendum 2026-11-30 (RCX-180, W5; review part 2 #10) — the Time Machine history pin:**
  `read_tm.ts` buildTmWhere's `filter_by_locators` pin now applies the same int4 law. A
  `section_id` the int4 column cannot hold (non-numeric, past INT4) emits `false` and is never
  bound. **Wire: unchanged, MEASURED.** With the clause reverted, the gate's non-numeric /
  out-of-int4 pins still count 0 on this path (no 22P02/22003 500 was reproducible), so this is
  a defence: the pin no longer depends on how the driver binds a NaN or an over-range number.
  Gate: `test/unit/tm_filter.test.ts` 'the int4 law on a TM history pin' — the refusal leg, plus
  a CONTROL on a TM row the test plants that counts exactly that row. An implementation refusing
  every pin is red. No fixture change.

## Addendum 2026-12-17 — the row doors (RCZ-076)

The int4 law reaches the record doors that bound ids as `::int[]`: the save
door's pre-lock (`section_record/locator_targets.ts addressOf`), the row lock
grouping (`db/matrix_write.ts groupRowsForLocking`) and the batch readers
(`db/matrix.ts readExistingSectionIds` / `readMatrixRecordBatch`, which feed a
CSV import's id sets and list pages). Before: a relation save, import or batch
read naming a `section_id` past 2 147 483 647 failed with 22003 →
`internal.unexpected` (500), nothing stored. After: such an id names no row — the
save stores the dangling locator (dangling locators are allowed: a save never
refuses a locator to a missing record), the lock doors skip it, the batch readers
answer it absent. No frozen fixture covers it; no re-harvest. Gate:
`test/unit/locator_int4_bound_native.test.ts` L1–L3.

## Addendum 2026-12-17 (2) — one law, three more binds (Z1 sweep)

The law is now ONE function, `concepts/section_id.ts int4RowIds` (the batch readers of
`db/matrix.ts` call it). Three more `= ANY(…::int[])` binds go through it: the sibling order
read (`relations/children.ts readOrderRows`), the coins-by-period portal coin read
(`get_coins_by_period loadCoinRows`) and dataframe_control's test-scope narrowing. Before: a
past-int4 id in the set failed the statement with 22003 (500). After: it names no row. Gate:
`test/unit/int4_row_ids_native.test.ts` 0–3. No fixture change. Remaining `::int[]` binds of
other subsystems are listed in the Z1 report (ts_object node_repository, diffusion selection,
diffusion_bridge record_verdict, pending_task_store, search_related, sql_assembler) — inputs not
traced here.
