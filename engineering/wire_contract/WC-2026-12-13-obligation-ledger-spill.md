# WC-2026-12-13-obligation-ledger-spill — one transaction's post-COMMIT obligations are bounded in memory

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4 — RCY-236 S2; the design is the
  Wave A hand-off from lane C8).
- **Decision:** DEC-12 (gated: `test/unit/obligation_ledger_bounded_native.test.ts` A, B).
- Code: `src/core/section_record/obligation_ledger.ts` (THE IN-TRANSACTION BUDGET:
  `LEDGER_MEMORY_ENTRIES`, `spilledPastBudget`, `spillEntry`, `markSpilled`, `drainSpilled`),
  `src/core/section_record/pending_task_store.ts` `listGroupTaskPage`,
  `src/core/db/postgres.ts` `registerCommitActionOnce` + `pendingTransactionActions`,
  `src/core/section_record/save_event.ts` `fireSaveEvent` (once per section per transaction),
  `src/core/section/record/save_component.ts` `queueSecurityCacheClear` over
  `src/core/security/permissions.ts` `writeTouchesSecurityCaches`.

## Shape before

Every record write in a transaction left, until COMMIT, one obligation-ledger entry in memory
(its observed items and before-image, a commit-lane closure, guard marks), one section-data
notification closure on the deferred lane, and — for every component save — one security-cache
clear closure on the deferred lane (a no-op outside `dd234` / `dd128`). One transaction that
writes a whole table (`move_lang`, `move_locator`, `move_to_portal` — paged reads, one
transaction per file — or a bulk tool's loop under one wrap) held all three per row.

## Shape after

- Past `LEDGER_MEMORY_ENTRIES` (1,000) queued entries a transaction SPILLS: a further entry that
  owes propagation is written ONLY to its dd1604 row (the same row every entry already had,
  RCD-24), never queued in memory. The transaction keeps its group and the spilled id range.
- After COMMIT, two once-per-transaction actions read the spilled rows back by keyset over that
  range, page by page (`REPLAY_PAGE`): the MARKER, queued before the first in-memory drain,
  marks every spilled row's slots on the transaction guard (as enqueue marks); the GROUP DRAIN,
  queued at the first spill, drains and settles each row under that guard, as an in-memory entry
  is drained (first attempt, fenced by its stored payload; no claim — the rows are this live
  process's). A savepoint rollback that truncated either registration lets the next spill
  register it again.
- A spilled entry drains from its STORED payload (addresses and the `refresh_data` verdict, never
  a value — the boot replay's input), stamped at drain time. Its receipt is not filled: a
  receipt is read when its save returns, which inside a caller's transaction precedes every
  drain anyway.
- The section-data fan-out is queued once per section per transaction; the security-cache clear
  only for a write to `dd234` / `dd128`.

## Stated limits

- What stays O(rows): the dd1604 rows (on disk, inside the transaction), and after COMMIT, while
  the group drains, the shared guard's dedup sets (visited / recomputed / written — one short key
  per target or slot; the DEDUP design's price, unchanged). The marks of a write owing no
  propagation (an unobserved key) stay in memory before COMMIT: it has no row to spill to.
- A receipt-carrying entry past the budget is spilled, so its order relative to an in-memory
  entry queued after the first spill is not write order. First-order mirrors are
  order-independent (the ledger's DEDUP statement).

- After COMMIT, the group's rows are read a page at a time. A marker or a page that fails (a lost
  connection, a statement timeout) never fails anything and never drains unshielded: the group
  stops, logged, counted (`observers_obligation_group_left`), and its pending rows wait for the next
  boot's replay — which marks the whole group before draining it. A failed MARKER drains nothing of
  the group (an unmarked drain could clear a slot the transaction wrote). Review fold of
  b408f1aad3; gate leg C (`LEDGER_SPILL_MARK_FAULT_KEY`, a gate-only memo seam).
- Ordering past the budget: the group drains at the FIRST spill's position on the commit lane, so a
  spilled row drains before another door's commit action (e.g. a dataframe delete policy) queued
  by a later write. Every drain recomputes from committed truth, so the outcome converges.
- A spilled entry's `now` (the stamp of a derived write it causes) is the drain instant; an
  in-memory entry's is the write instant. Both are post-write instants of the same transaction's
  effects.

## Gate reconciliation

No wire change: observer outcomes are the ones the in-memory drain produced. No parity fixture is
touched.

## Addendum 2026-12-16 — a failed marker holds EVERY drain of the transaction (RCZ-107)

No wire change. The review fold made a failed spill marker hold back the GROUP drain only; the
transaction's in-memory drains still ran on the shared guard, which then lacked every spilled row's
`written` / `verbatim` marks — a `refresh_data` clear could empty a slot a spilled write wrote, and
a covered recompute could re-stamp a record a spilled write restored verbatim. Now each in-memory
drain of a transaction that spilled checks the marker first: unmarked ⇒ it drains nothing and its
dd1604 row (always recorded in-tx) stays pending for the boot replay, which marks the whole group
before its first drain. Cost: on a marker failure (already counted `observers_obligation_group_left`)
none of the transaction's writes propagates until the next boot (or `observer_reconcile`). Gate:
`obligation_ledger_bounded_native` C — the mirror is untouched and every row (in-memory and spilled)
pending after the injected fault, then one replay drains them all; RED with the check disabled.
