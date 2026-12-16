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
    its own (as the commit queue's truncation). Payload (`dd1611`, v2): the entry's
    ADDRESSES — target, `group` = the transaction's `pg_current_xact_id()` (`inline:<uuid>`
    for a write with no transaction), selfRecompute / written slot keys, origin, actor, now,
    the writer's principal + langs — and per observed change ONLY the saved / removed
    LOCATORS projected to `section_tipo`/`section_id`/`type`/`from_component_tipo` plus the
    `refresh_data` trigger's verdict at write time (`unchanged`). NEVER A VALUE (review
    2026-11-28, S2): a dd1604 record is read back through the ordinary section read, and a
    literal's before/after is the content of a record its reader may not read. Chosen over
    an engine-only read floor because it holds for EVERY reader by construction: what is not
    stored cannot leak. Pointers stay, by the owner's pointer law (inverse relations show
    every pointer; only content is withheld) — and they are all propagation needs
    (observers.ts asTargets); every recompute reads truth. The `Who` locator (`dd1615`)
    stores an int section_id (the int-canonical locator law).
  - A row that cannot be written (a database 0016 has not reached, a lost connection):
    the store ALWAYS refuses; the lane decides what that means. Inside a transaction (every
    component save, every import row) the refusal aborts the write with it — no committed
    write without its obligation. A write with NO transaction has already autocommitted and
    cannot be refused: it drains in memory, logged and counted
    `observers_obligation_unrecorded` (review 2026-11-28 second pass, S3: a deliberate
    split, gated both ways — durable G).
  - The drain SETTLES it: no swallowed failure (`CascadeGuard.failures` — propagation, hop
    and re-save failures; deliberate refusals such as cycle/depth/shrink are answers, not
    failures) deletes the row; otherwise attempts + 1, last error (`dd1616`: the step + the DedaloError code + "the error text is in the server log" — never the raw exception text, SEC-18; `pending_task_store.ts failureSentence`), last attempt; state
    `failed` at 5 attempts (left for the operator). Counters `observers_obligation_failed`,
    `observers_obligation_abandoned`, `observers_obligation_settle_failed`,
    `observers_obligation_replayed`.
  - Boot: the dd1604 high-water id is read BEFORE the listener binds; after listen the rows at
    or below it in state `pending`/`running` are replayed in the background, one shared
    `CascadeGuard` per original transaction (every entry marked first, as at enqueue), in
    write order, under the WRITER's snapshotted identity (payload `principal` + `langs`, the
    job manager's pattern). Each row is CLAIMED first: state `running` AND attempts + 1 before
    the drain, so a drain that kills or hangs its process still spends its attempt; a row
    whose attempts are already spent is abandoned `failed` undrained. A smoke boot replays
    nothing.
  - The one edge-triggered effect, the `refresh_data` clear, is re-run by a replay only on a
    slot with no Time Machine row whose id is above the high-water the original save recorded
    (`tmSince`; `time_machine.ts slotHasTimeMachineRowSince`, probed under the slot's row lock —
    by id since RCZ-078, see the 2026-12-16 addendum): a value
    the curator wrote since, or the original drain's own clear, stands (counted
    `observers_refresh_data_replay_superseded`). The recomputes read truth and re-run.
  - Graceful shutdown waits for the drains in flight within the same grace deadline — a boot
    replay counts as ONE unit for its whole run (between two rows no drain is in flight), and
    once shutdown starts (`stopping`, asked before every page and every claim) it neither
    loads another page nor claims another row; what it cannot wait for keeps its row and is
    replayed by the next boot. The replay LISTS every row's id + the payload's marking fields
    (`group`, `target`, `verbatim`, `written` — `listReplayableTasks`), marks the WHOLE group
    on its guard, then loads payloads per group in pages of 200 and drains (review second
    pass, S2: marking per page let a page-1 drain stamp a record born verbatim on a later
    page). A payload with no `group` is not v2: listed under its own `task:<id>`, then counted
    unreadable and left. A drain whose row could not be deleted is counted `unsettled`, never
    `replayed`. The boot logs the mark it replays up to.
  - ONE WRITER, AT RUN TIME (review 2026-11-28 fourth pass, S2: a source census of who names
    the table never converged — barrels, `export *`, `await import()`): every
    `db/matrix_write.ts` door that takes a table refuses `matrix_pending_task`
    (`internal.invariant`, naming `pending_task_store.ts`; coordinates {table, door, owner}) unless
    the call carries the store's CAPABILITY — a `Symbol` the store declares, never exports and
    registers once at load (`registerTableWriteCapability`; a second registration is refused, so
    an impostor registering first makes the store fail to load, loudly). A Symbol is unique by
    identity: a forged one of the same description is refused. Before the store loads nothing is
    registered and every call is refused. Raw SQL on the table outside the writer homes stays
    `sql_confinement_tripwire` T2's.
  - Addendum 2026-11-28 (fifth review): the raw-SQL bulk walks hold no capability, so they
    no longer see the table — the update transforms (`update/transform/{lang,locators,tipos,
    tables}.ts`, move_to_table refuses it as source and target) and
    `scripts/migrate_section_id_locators.ts` walk `BULK_WRITABLE_MATRIX_TABLES`
    (`db/matrix.ts`: `MATRIX_TABLE_ALLOWLIST` minus `CAPABILITY_GUARDED_MATRIX_TABLES`, the
    owner map `matrix_write.ts` reads). Before: a v6→v7 / ontology `move_tld` or a `move_lang`
    rewrote dd1604 rows raw, and a rewritten `section_tipo` left the obligation outside its
    store's `section_tipo = 'dd1604'` reach — never replayed, unreported. The pre-load refusal
    and the impostor-first load failure are gated in a child process (K).
  - Addendum 2026-11-28 (sixth review, S2 — CORRECTS the line above, which said "nothing is
    lost": true of the row's KEYS, false of its VALUES). A replayable row stores its record's
    ADDRESS as values — `dd1609` section_tipo, `dd1610` section_id — and its payload carries
    `target`, the component tipos (`changes[].tipo`, `selfRecompute`, `written`) and the saved /
    removed locators of user sections. Excluding the table from the bulk walks (right: they hold
    no capability) also stopped move_tld / a section move from carrying those values, so a boot
    replay would recompute a record that no longer exists and leave the moved one stale. Since:
    the STORE carries its tasks, in the transform's own transaction
    (`pending_task_store.ts carryPendingTaskAddresses`, rows read `FOR NO KEY UPDATE` — the carry rewrites slots, never the key, per the lock-mode law; the settle's `FOR UPDATE` still waits on it — written through
    its capability inside `withTransaction`, which JOINS the transform's transaction —
    runDefinitionFile always opens one, so a move that rolls back rolls its carry back; a bare
    executor call gets the carry's own; a move naming one of dd1604–dd1618 refused):
    move_tld (`tipo`: every string VALUE equal to the old tipo, never a key, + dd1609),
    changes_in_locators (`section`: every address `{section_tipo, section_id}` /
    `{sectionTipo, sectionId}` of the old tipo → the new one, id + the base — dd1609/dd1610 too;
    the `+= base` of dd1610 was missing even before 0094556a83), move_to_table (`table`: an
    address `{table, sectionTipo}` of the moved section names the new table). Dry runs count and
    report `pending tasks carried (N)`. The row's own `section_tipo = 'dd1604'` is never
    touched. move_lang stays excluded with nothing to carry: a payload holds no lang-keyed value
    (the writer's request langs are values), and every dd1604 slot is lg-nolan.
    `scripts/migrate_section_id_locators.ts` refuses `--table matrix_pending_task` (dd1604
    locators are int-canonical already).
  - Addendum 2026-11-28 (seventh review). THE SETTLE IS FENCED against a carry: a drain
    recomputes the address its payload named when it started, so a transform that carries the
    task meanwhile makes that drain's work stale for the new address. `settlePendingTask(id,
    startedFrom)` reads the row `FOR UPDATE` (a carry holds it until its transform commits) and
    deletes it only when the stored payload still equals `startedFrom` (jsonb equality in SQL);
    otherwise the task stays — `pending`, or `running` from a replay's claim, both replayable —
    the drain counts `observers_obligation_carried_in_flight` and returns `unsettled`, and the
    next replay recomputes the NEW address. Every carry rewrites the payload (a section / table
    move rewrites `target`, a tipo move the tipo values), so the payload alone fences it. The
    live drain fences on the payload its persistEntry wrote; a replay on the payload it loaded.
    Eighth review: the fence is ONE door for every drain outcome —
    `settlePendingTask(id, startedFrom, attempts, done | failed)`, one transaction, the row read
    `FOR UPDATE` (a carry still uncommitted on another connection makes it WAIT, then it sees the
    carried payload; without the lock a READ COMMITTED read saw the stale payload and the delete,
    queued behind the carry's lock, removed the carried row on re-check). Unchanged: a done drain
    deletes, a failed one records its failure under the same lock. CARRIED (done or failed): state
    back to `pending`, attempts back to `attempts - 1` — a carried task is never charged for, failed
    over, or abandoned ('process died') because of work on its old address. The delete stays the
    capability door's plain delete: it runs under the lock the check took, in the same
    transaction, so nothing can carry the row between the two (a payload-predicated delete would
    need a raw DML outside the capability doors).
    The ADDRESS LAW is now a census, not a sentence: every leaf of a payload the ledger writes
    whose value is a planted record's section tipo or id sits in a `{section_tipo, section_id}` /
    `{sectionTipo, sectionId}` node or on a named component-tipo field (`changes[].tipo`,
    `selfRecompute[]`, `written[]`) — a field that names a record in another shape is red until
    the carry learns it.
  - `dd1604` is consultation-only (every user door refuses it); the counter-lane insert doors
    (`insertMatrixRecordWithCounter`, `insertMatrixRecordWithExplicitId`,
    `insertMatrixRecordIfAbsent`) refuse `matrix_pending_task` — no dd1604 id is ever
    allocated through matrix_counter (matrix_activity keeps its pre-existing explicit-id lane:
    the suite corpus plants frozen activity rows at their recorded ids).
  - Migration `0016_matrix_pending_task.sql` creates the table on an existing install
    (v6-migrated databases included: v7's first boot runs the boot lane, like 0010); the seed
    carries it for a fresh one. No GIN, no search-store triggers (a handful of transient rows
    read by address).
- **Stated limits:** a replay re-runs work the dead process may have half done: the
  recompute reads truth and is idempotent; the `refresh_data` clear is TM-guarded (above;
  the probe is second-grained, so a curator write in the save's own second also counts as
  "since" — the conservative side). The high-water rule is PER PROCESS: another live writer
  process on the same database (the MCP stdio server, a CLI script, a rolling restart's old
  process still draining) owns rows at or below a booting server's mark, and the replay can
  drain such a row a second time — two idempotent recomputes, the second clear superseded by
  the first's TM row, one deletion (the loser's settle is a no-op or a counted
  `observers_obligation_settle_failed`); an info-widget recompute writes its TM row twice.
  While an update run owns the boot, the listener binds before the run's schema phase
  applies 0016: in that window (maintenance mode — root only) a transactional observed save
  REFUSES loudly (`internal.invariant` naming 0016) rather than record its obligation in
  memory only; a no-transaction write drains in memory, counted unrecorded (above). A replay guard is rebuilt from the rows that SURVIVED (a settled
  sibling's `verbatim`/`written` marks left with its row): a replayed covered-slot recompute
  of a verbatim undelete whose sibling had already settled stamps the record like a live one.
- **Reason:** a committed write whose derived mirrors silently stay stale is lost integrity of
  stored, searchable relation data — the one failure the post-COMMIT lane exists to avoid.
- **Gate reconciliation:** no parity fixture covers the drain; no re-harvest. Gates:
  `test/unit/durable_observer_obligation_native.test.ts` (A: a REAL child process exits from a
  commit action queued ahead of the ledger's — committed write, stale mirror, pending row;
  the replay recomputes and deletes; B: rollback / savepoint rollback / committed drain leave
  no row, the row visible inside the save transaction; C: failure bound + clean replay
  repairs a planted drift; D: shutdown wait, no page loaded / row claimed once stopping; E: counter-lane and user doors refuse dd1604, no
  matrix_counter row; F: a seed-restored scratch DB with 0016 undone is migrated by the real
  `runBootSchema` and the store round-trips, shape equal to the suite DB's; G: no value stored, the
  unsettled / inline-unrecorded / transactional-refusal edges; J: the real store refusal on a
  missing table (rolled-back rename), its code + coordinates; H: the REAL server — the
  logged mark equals the pre-listen high water, an orphan replayed after listen, a later row
  untouched, SIGTERM waits; I: a group of 201 rows marked whole before page 1 drains; K: every
  table-taking matrix_write door refuses the table without the capability or with a forged one,
  nothing written, the store's writes land; the same refusal in a child before the store loads;
  an impostor-first registration fails the store's load; the door census derived from the parsed
  source (call graph to the table gate, fail closed); move_lang leaves the table alone,
  move_to_table refuses it; L: move_tld, changes_in_locators (+ base) and move_to_table CARRY the
  tasks about the moved section and the replay recomputes the NEW address);
  `test/unit/observer_refresh_data_native.test.ts` (the replayed clear: TM-superseded kept, an
  UNCHANGED stored verdict never clears, the changed twin clears);
  `test/unit/migration_shared_row_tripwire.test.ts` (the new-table exception: every statement
  the seed's own, the exact matrix_activity shape pinned, synthetic offenders red; constraint 4:
  the store declares its capability unexported and lets it out only as a door's last argument);
  `test/unit/migration_content_hash_tripwire.test.ts` (sequence shapes provable compatible).

## Addendum 2026-12-13 — a live peer's rows are its own (RCY-144)

The stated limit "the high-water rule is PER PROCESS … the replay can drain such a row a second
time" is CLOSED. Every process holds a liveness lease (session advisory lock `(17580007,
hashtext(boot id))`, `db/postgres.ts` `holdProcessLiveness` — taken by the boot before the
high-water read and by the first `insertPendingTask` of any other process, released by
`closeDatabasePool`). Rows carry their owner in `data.owner_boot` (`PENDING_TASK_OWNER_KEY`,
stamped at insert and at every claim — no new ontology node). `listReplayableTasks` drops the
rows of another LIVE owner; the claim is `claimPendingTask` — compare-and-set under `FOR UPDATE`
(state still `pending`/`running`, attempts as listed, owner absent / self / dead), for the drain
claim and the abandon alike; a lost claim writes nothing and counts `skipped`
(`ObligationReplayOutcome.skipped`, logged as rows left to their live owner — never as an unclean
stop). A row with no stamp (written before this addendum) keeps the high-water rule alone. No wire
change. Gate: `durable_observer_obligation_native` H (a dead-owner orphan replayed, a LIVE peer's
row below the mark left untouched by the real booting server) and M (probe, list/claim/drain
refused for a held lease and taken once it is free, CAS on attempts/state, two concurrent claims
→ one).

## Addendum 2026-12-16 — the replay probe orders by TM id, not the wall clock (RCZ-078 / RCY-132)

No wire change. Each obligation row now stores `tmSince`: the Time Machine high-water id
(`max(id)`, own transaction's rows included) read when the write records it. The replay's
`refresh_data` probe asks for a TM row of the slot with `id > tmSince`, never
`"timestamp" >= now`. The stamp is a second-truncated `DEDALO_TIMEZONE` wall clock: across a
fall-back DST fold a later curator write read as earlier than the save (the replay cleared it),
and a write in the same second just before the save read as after it (the owed clear was
skipped). A row written before this addendum has no `tmSince` and replays with 0: any TM row of
the slot keeps the value (the conservative side). Limits: a write whose TM id was allocated
before the high-water but committed after it counts as before the save — it was concurrent with
it; an earlier write to the host slot by the SAME transaction in a separate record write counts
as before too (the wall clock skipped it only when both fell in one second). Cost: one PK
backward step per recorded obligation. Gate: `observer_refresh_data_native` — 'the REPLAY probe
orders by TM id' (a fold leg and a same-second leg, both RED on the wall-clock probe), the clear
unit leg without the 1.1 s sleeps; tripwires `store_retention` (the probe's wall-clock exemption
retired), `tm_epoch` / `tm_history_visibility` (the high-water read counted, un-narrowed).
