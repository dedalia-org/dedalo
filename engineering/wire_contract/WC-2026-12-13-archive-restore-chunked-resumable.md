# WC-2026-12-13-archive-restore-chunked-resumable — the archive restore streams, commits per chunk and resumes

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4 — RCY-308 S3 / RCX-182; owner ruling
  2026-12-10, option (b): commit per section or per N rows with a resumable marker, dd128 in one
  transaction).
- **Decision:** DEC-12 (gated: `test/unit/archive_structural_sections_native.test.ts` C1–C3).
- Code: `src/core/archive/manifest.ts` `archiveRecordLines` (streamed NDJSON), `sha256File` (1 MiB
  steps); `src/core/archive/restore.ts` (`indexArchive`, `planLocators`/`censusLine`,
  `refuseUnderivedMediaPaths`, THE TRANSACTION GRANULARITY: `RESTORE_CHUNK_ROWS`, the
  `archive_restore` marker, `writeSections`, `settleStoppedRun`); `src/core/archive/extract.ts`
  (records appended + hashed per batch, media copied per batch);
  `src/core/section_record/pending_task_store.ts` `listPendingTasksOfKind`,
  `rewritePendingTaskPayload`.

## Shape before

Extract held a section's whole NDJSON text and every record's media column; verify and restore read
each records file whole (a string plus a parsed copy) and hashed media whole; the restore wrote every
row of every section in ONE transaction. A catalogue-scale section died OOM (or past V8's string
limit) and a restore that fitted held row locks and WAL for the whole archive.

## Shape after

- Every records file is streamed a line at a time in every pass; digests in 1 MiB steps. Kept across
  passes: the archived ids, the distinct external addresses, the manifest's lists.
- Ordinary sections commit every 500 rows; `matrix_users` / `matrix_profiles` sections commit whole
  (§3l judged on the final image). Each transaction advances a dd1604 `archive_restore` Pending task
  (payload: `manifest_sha256`, `section_index`, `lines_done` — counts only), so a stopped restore is
  resumed by restoring the same archive again: committed rows are skipped, not "existing". A run that
  committed nothing leaves no marker (except one stopped on a record created since its plan: its
  marker stays and the next run refuses that record too, RDA-945); a live owner's marker refuses a second run; the marker is
  deleted after the media copy.
- `verifyArchive` is async. The outcome carries `resumed` (`{section_index, lines_done}` or null).

## Operator-visible change

A restore that fails inside the rows is no longer all-or-nothing: the committed batches stay and the
CLI says so; re-running the same restore completes it. Refusals at plan time still write nothing.

## Gate reconciliation

No wire or parity fixture change.

## Addendum 2026-12-16 (RCZ-260) — a stopped run's dropped references are reported

The skipped-reference tally (`skipped_references`, WC-2026-12-13-archive-restore-skips-tools-registry)
was logged only on the success path, and a resumed run never re-reads the rows a stopped run
committed — so a tool grant dropped in a committed chunk (or a committed security section) was
reported nowhere. Now: (1) the stopped run logs the drops of its COMMITTED rows (the tally as of the
last commit — a rolled-back chunk's drops are not claimed) beside the stop message
(`stopped run, committed rows: dropped …`); (2) the marker payload gains `drops` — the committed
tally in a CARRIED form, `{remapped, dropped, dropped_unlisted, targets: [[section_tipo, archived
id | null, name | null, locators, first_holder]]}` (tuples, never `{section_tipo, section_id}`
nodes: the pending-task store's address law would read the ARCHIVE installation's id as a record
here); (3) the run that resumes seeds its outcome's `skipped_references` from it, so its report
lists the stopped run's drops with its own. A marker without `drops` reads as an empty tally.
Gate: `archive_structural_sections_native` C4. Mutants red: no stop-path log; no seed on resume.

## Addendum 2026-12-16 (RCZ-245) — the archived id range is reserved; a resume never overwrites a record born since

Shape before: births raised the section counter one row at a time and the chunk commit released its
lock, so a counter-driven create between chunks took the next archived id; the next chunk's birth
died on a unique violation, and the resume — with `--on-existing-record overwrite`, the flags the stop
message tells the operator to repeat — classed the user's new record as existing and replaced it with
the archived one (silent identity corruption, counted as `records.overwritten`).
Shape after (`restore.ts reserveArchivedIds`, `refuseBornSince`, `refuseForeignRecord`):
- before the first row, each section's counter is raised to its highest pending archived id (one
  committed statement, `matrix_write.ts raiseSectionCounterTo` — the explicit-id door's own lock,
  floor seed, ceiling; raise-only), then the pending ids are asked again;
- a birth uses `insertMatrixRecordIfAbsent`: an occupied id is `archive.refused` naming the record
  (the chunk rolls back), never a unique violation;
- the marker payload gains `existing` — the FIRST run's planned existing records, `{<section_tipo>:
  [[from, to], …]}` id ranges, carried by every advance; a resume refuses (`archive.refused`, whatever
  `onExistingRecord`) any pending id it finds existing that is not in it. A marker without `existing`
  reads as none (pre-release shape: no TS-era compat).
Gate: `archive_structural_sections_native` C5 (stop after chunk 1 → a create is born above the range;
an explicit-id record planted at a pending id → the overwrite resume refuses naming it, row
unchanged; moved away → resume completes, the user's record untouched). C2's planted marker now
carries `existing`. Mutants red: no raise (C5: born inside the range); no resume check (C5: the
planted record overwritten).

