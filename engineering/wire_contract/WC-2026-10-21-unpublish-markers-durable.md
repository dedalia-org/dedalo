# WC-2026-10-21-unpublish-markers-durable — a record-delete target is confirmed only once its media markers are withdrawn and durable

- **Date:** 2026-10-21 (W4 cross-diffusion:r3, review-diff finding "Media-access marker
  unlinks on the unpublish path are not made durable (no directory fsync), unlike the
  files-unlink door the same change hardened"). Amends the S2-31 media_index port and
  `WC-2026-09-30-diffusion-target-fence` (the delete door's outcome per target).
- **Decision:** DEC-12 (gated: `test/unit/media_index_marker_durability_native.test.ts`).
- **Shape before (TS, = old engine delete_handler.ts:129-141):** the MariaDB delete executor
  (`executeSqlDeleteTargets`, the record-delete settle and the retry drains through
  `deleteDiffusionRecord`) confirmed a target (`deleted: ['<db>|<table>']` → dd1758
  `unpublished`) as soon as its rows were gone; the marker withdrawal ran after, its failure
  only logged. The marker store's writes (`dbs/<db>/<table>/K`, `pub/K`) had no fsync: a power
  cut could bring an unlinked marker back, the boot reconcile re-derived `pub/K` from it, and
  the withdrawn record's media was anonymously readable again with dd1758 saying
  `unpublished` — nothing retried it.
- **Shape after (TS):** every marker door flushes ONE directory barrier (core/files/durable.ts)
  before it answers — applyTableState, the reconcile apply, the rebuild's diff-sync and its
  stale-table sweep — and the pub/ transition seam hears a flip only after that flush. The
  delete executor confirms a target only once applyTableState returned (markers gone and
  durable). A withdrawal that throws leaves the target OUT of `deleted`, with
  `'<db>|<table>: media markers not withdrawn (<reason>) — the unpublish stays pending for the
  retry queue'` in `errors`: the dd1758 row stays `pending`, and the retry re-runs the
  idempotent DELETE and the withdrawal. The publish side is unchanged (a failed marker
  publish is logged, fail-closed, never failing the run).
- **Reason:** "unpublished" over media the web server still serves is a false record of a
  withdrawal — the one fact a heritage archive's public tier must not get wrong.
- **Gate reconciliation:** TS-only (the delete door's per-target outcome has no oracle shape;
  no re-harvest). `media_index_marker_durability_native` (a)-(e) on a temp marker store and
  the suite MariaDB (a never-created table, errno 1146): durability measured at each door's
  answer by a page-cache model of the store's calls and the directory fsyncs after them; (c)
  pins the pending outcome.

## Addendum 2026-12-13 — the runner's removal rows outlive a failed unit (RCY-244 residue)

- **Shape before:** the runner's `removeOrLedgerDebt` wrote the removal's dd1758 rows
  (`unpublish_pending` for an unconfirmed removal, `unpublished` for a proved one) INSIDE the
  fenced unit, while the removal itself committed on the target apart from it (MariaDB
  autocommit, a file unlink). A unit that threw AFTER the removal (a tail statement, the
  COMMIT) rolled the rows back; the run ended `failed` (terminal, no resume) and no row was
  left for the retry drain.
- **Shape after:** each removal's `RemovalLedger` is kept by the runner before its rows are
  written. (1) Once a unit removed something, its TAIL runs under a SAVEPOINT: a failing tail
  statement rolls back to it and the unit still COMMITS the removal's rows while it holds the
  target lock, then the run fails — the rows are ordered before any later publish of the
  record (whose supersede settles them). (2) A unit that cannot commit (connection lost,
  COMMIT refused, the ledger write itself failing) gets its ledgers written by
  `replayRemovalLedgers` in a fenced unit of their own (lease re-read: a revoked runner writes
  nothing and the new epoch repeats the batch; target lock taken), failure logged, the unit's
  error rethrown. `unpublished` stays idempotent; a lost-COMMIT-answer replay may add a
  second `unpublish_pending` row — harmless, never a lost one. A crash mid-unit is covered by
  the resume.
- **Review 2026-12-13:** after a caught tail failure the unit takes a fresh savepoint as a
  health probe: refused in an aborted transaction (25P02) → the unit throws and (2) runs,
  never a COMMIT that Postgres silently turns into a ROLLBACK. The replay's fence reports a
  busy target on the job row (no shouldStop: a cancel must not drop the debt). NOT changed:
  the PUBLISH side's `published` rows stay in the tail (DIFF-1 pins the unit as atomic —
  `diffusion_resume_ledger_native` "a crash at the CHECKPOINT … commits nothing of it" —
  and a requeued resume repeats the batch); a failing tail therefore still loses them while
  `writeRows` stands — an owner decision, not taken here.
- **Residual (2) only:** between the rollback and the replay's unit, another job on the same
  target may republish the record; the replayed runner debt then postdates that publish's
  supersede and the retry drain removes the republished record (over-withdrawal, healed by
  the next publication) — chosen over losing a debt whose record may still be public.
- **Gate:** `diffusion_runner_native` › `RCY-244: a unit that fails at its tail|ledger …` ×3
  (tail → pending debt and confirmed `unpublished`, written once by the unit; ledger → pending
  debt by the replay), + aborted-unit leg (undo lost, tail failed in SQL → the probe makes
  the unit throw, the replay writes the debt), on the suite MariaDB through `runJob`. Mutants:
  no savepoint 2, no replay 1, ledger not kept 3, no probe 1.
