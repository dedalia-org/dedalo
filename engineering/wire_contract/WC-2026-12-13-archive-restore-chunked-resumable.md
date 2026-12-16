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
  committed nothing leaves no marker; a live owner's marker refuses a second run; the marker is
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

