# WC-2026-11-28-durable-observer-obligations — the post-COMMIT observer obligation is a dd1604 Pending task until its drain settles

- **Date:** 2026-11-28 (RC delta audit RCD-24).
- **Decision:** owner rulings 2026-11-28 — a GENERIC durable pending-work store (not dd800):
  section `dd1604` "Pending tasks" under `dd32`, its own matrix table `matrix_pending_task`
  (`dd1618`), nodes `dd1604`–`dd1618` created on the master ontology with owner authorisation
  and vendored (install/import/ontology/7.0). No boot-reconcile interim fallback. Table lane:
  a NEW named boot-migration exception, "shared-schema new matrix table"
  (`install/db/migrate.ts` header; gate `migration_shared_row_tripwire`). The table takes the
  **matrix_activity shape** — its section_id from its OWN sequence (`DEFAULT nextval`), never
  matrix_counter: the row is written inside a caller's save transaction, and a counter
  allocation holds the dd1604 counter row lock until that transaction commits, so every
  observed save of the instance would queue behind any long import. Pending rows are
  transient, engine-written, never user-minted: gapless ids buy nothing.
- **Doors:** every record write whose obligation-ledger entry owes propagation
  (`src/core/section_record/obligation_ledger.ts enqueueObservedChange` — the component save,
  the time machine and bulk-revert doors, create, duplicate, delete, wipe, portal unlink, the
  imports); the boot (`src/server.ts`); graceful shutdown.
- **Shape before:** the drain was queued on the commit-only lane IN MEMORY. A restart, an OOM
  or a SIGTERM past the shutdown grace between COMMIT and drain lost it: the mirrors,
  `relation_search` and `refresh_data` clears it owed stayed stale indefinitely, with no
  trace (`observer_reconcile` is operator-scheduled). Shutdown waited for requests only.
- **Shape after:**
  - Each such entry is ALSO written as a dd1604 record (kind `observer_obligation`,
    `pending_task_store.ts` — the ONE writer, no Time Machine or Activity row) INSIDE the
    transaction that creates it: a rollback leaves none, a savepoint rollback drops exactly
    its own (as the commit queue's truncation). Payload (`dd1611`): the entry minus its
    receipt plus `group` = the transaction's `pg_current_xact_id()` (`inline:<uuid>` for a
    write with no transaction, whose row autocommits before its inline drain).
  - The drain SETTLES it: no swallowed failure (`CascadeGuard.failures` — propagation, hop
    and re-save failures; deliberate refusals such as cycle/depth/shrink are answers, not
    failures) deletes the row; otherwise attempts + 1, last error, last attempt; state
    `failed` at 5 attempts (left for the operator). Counters `observers_obligation_failed`,
    `observers_obligation_abandoned`, `observers_obligation_settle_failed`,
    `observers_obligation_replayed`.
  - Boot: the dd1604 high-water id is read BEFORE the listener binds; after listen the rows at
    or below it in state `pending`/`running` are replayed in the background, one shared
    `CascadeGuard` per original transaction (every entry marked first, as at enqueue), in
    write order, each claimed `running` first. A smoke boot replays nothing.
  - Graceful shutdown waits for the drains in flight within the same grace deadline; what it
    cannot wait for keeps its row and is replayed by the next boot.
  - `dd1604` is consultation-only (every user door refuses it); the counter-lane insert doors
    (`insertMatrixRecordWithCounter`, `insertMatrixRecordWithExplicitId`,
    `insertMatrixRecordIfAbsent`) refuse every sequence-id table (`matrix_activity`,
    `matrix_pending_task`) — no dd1604 id is ever allocated through matrix_counter.
  - Migration `0016_matrix_pending_task.sql` creates the table on an existing install
    (v6-migrated databases included: v7's first boot runs the boot lane, like 0010); the seed
    carries it for a fresh one. No GIN, no search-store triggers (a handful of transient rows
    read by address).
- **Stated limits:** a replay re-runs work the dead process may have half done: the
  recompute reads truth and is idempotent. A `refresh_data` clear is replayed too, so an edit
  of its target made AFTER the crash and BEFORE the replay drains would be cleared; the
  replay starts right after listen, so that window is the replay's own duration. A rolling
  restart that overlaps a still-draining old process can drain one row twice (two idempotent
  drains, one deletion). A replay guard is rebuilt from the rows that SURVIVED (a settled
  sibling's `verbatim`/`written` marks left with its row): a replayed covered-slot recompute
  of a verbatim undelete whose sibling had already settled stamps the record like a live one.
- **Reason:** a committed write whose derived mirrors silently stay stale is lost integrity of
  stored, searchable relation data — the one failure the post-COMMIT lane exists to avoid.
- **Gate reconciliation:** no parity fixture covers the drain; no re-harvest. Gates:
  `test/unit/durable_observer_obligation_native.test.ts` (A: a REAL child process exits from a
  commit action queued ahead of the ledger's — committed write, stale mirror, pending row;
  the replay recomputes and deletes; B: rollback / savepoint rollback / committed drain leave
  no row, the row visible inside the save transaction; C: failure bound + clean replay
  repairs a planted drift; D: shutdown wait; E: counter-lane and user doors refuse dd1604, no
  matrix_counter row; F: a seed-restored scratch DB with 0016 undone is migrated by the real
  `runBootSchema` and the store round-trips, shape equal to the suite DB's);
  `test/unit/migration_shared_row_tripwire.test.ts` (the new-table exception: every statement
  the seed's own, the exact matrix_activity shape pinned, synthetic offenders red);
  `test/unit/migration_content_hash_tripwire.test.ts` (sequence shapes provable compatible).
