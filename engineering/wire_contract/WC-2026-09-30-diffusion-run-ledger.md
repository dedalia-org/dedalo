# WC-2026-09-30-diffusion-run-ledger — a resumed publication run publishes what an uninterrupted one does

- **Date:** 2026-09-30, adopted with the change that closes audit row DIFF-1
  (audit 2026-09-26, closure plan Step 6).
- **Decision:** DEC-12 (lands with its gates:
  `test/unit/diffusion_resume_ledger_native.test.ts` — runner level —,
  `test/unit/diffusion_frontier_replay.test.ts` — the replay at every cut of a
  real resolution, the manifest SQL against a Set replay —, and the csv/json
  legs of `test/unit/diffusion_file_writers.test.ts`).

## Shape before (TS, to 2026-09-29)

The job row's `checkpoint` was `{cursor, run_started_at, processed}` — the
PRIMARY keyset position and nothing else. The relation FRONTIER (records the
primaries queued, drained after them), the set of records already used, the
queue-time publishable overrides (PHP's snapshot, see below) and the list of files the run wrote lived only
in the runner's memory. A resumed runner therefore:

- restarted the primaries after the cursor with an EMPTY frontier — a run that
  died after its primaries never published their linked records;
- consolidated (`diffusion_md.zip`, the rdf/xml merged document + zip) from the
  RESUMED session's files only — or not at all;
- for csv/json, finalized a fresh temp — the published "complete" snapshot lost
  every row written before the crash;
- reported counts of the resumed session only.
A cancel called `close()`: a cancelled run consolidated its partial work over
the last complete archive. The docs claimed a byte-identical resume keystone.

## Shape after

- **The run ledger** — `dedalo_ts_diffusion_job_ledger` (seam:
  `<jobs table>_ledger`), `(job_id, batch_seq, ord)` keyed, `ON DELETE
  CASCADE` with the job. Each committed batch appends, in its own fenced unit
  (WC-2026-09-30-diffusion-target-fence), the resolver's frontier transitions
  (`queue`/`open`/`used`, `section_id` as jsonb — 940101 ≠ '940101') and the
  writer's per-record artifacts (`wrote`/`removed`), together with the
  checkpoint. A completed run clears it; a cancelled or failed run keeps it (an
  admin requeue resumes).
- **Checkpoint v2** — `{v: 2, cursor, run_started_at, processed, batch_seq,
  writer, errors}`. `cursor` is only the primary keyset position; `writer` is
  the writer session's own resumable state (its counters AND its summary error
  lines); `errors` is the run's error lines so far (capped at 50, deduplicated),
  committed with the batch that produced them — a resumed run still ends
  "Partial success" for what the batches before the crash reported (the
  first-invocation dd1758 retry debt included). A non-empty checkpoint WITHOUT `v: 2`
  restarts the run from zero (its `run_started_at` is kept) — a pre-ledger
  checkpoint cannot say what the run already published.
- **Resume** replays the ledger into the exact frontier / used state (a key
  half-drained finishes first), restarts the primaries after the cursor, and
  reopens the writer from `writer`: summaries count the WHOLE run.
- **No queue-time publishable decision — a deliberate divergence from PHP.**
  PHP's `dd_diffusion_api::$publishable_overrides` snapshots, at queue time, the
  gate the drain would evaluate anyway (in TS: the target section's table-node
  `is_publishable`, else the record's own publication value), and the drain
  obeyed the snapshot. Replayed on resume it is days old (a cancelled job's
  ledger lives until the purge; an admin requeue resumes it), and since the
  snapshot is only ever "publish" it fails OPEN: a record a curator unpublished
  while the run was down was republished to the public site. TS carries no
  snapshot — in-run or in the ledger (the ledger has no `publishable` column) —
  and the drain asks the gate against the record as it is when drained. Within
  one run nothing observable changes (the drain reads the record through the
  run's own memo); across a resume, the record's CURRENT flag wins. Gate:
  diffusion_resume_ledger_native "stale publish" (red with a replayed
  queue-time "publish").
- **The ledger readers page** (keyset for the frontier, server-side cursors for
  the manifest and the removed ids; default page 5000 rows). Gate:
  diffusion_frontier_replay (d) — every reader at page sizes 1/2/3/7 and at the
  default page over a ledger several pages long, one batch alone larger than a
  page — equals the in-memory replay.
- **Close** consolidates the run's MANIFEST (a Set replay of its artifact
  events, first write after the last removal) — never a session's memory. A
  manifest record whose file is gone is a summary error line ("Partial
  success"), skipped — never a crash (gated per consolidating writer:
  diffusion_file_writers, diffusion_rdfxml_writers "file is GONE").
- **A job-scoped session keeps O(batch) memory.** Its artifact events live
  until the runner takes them into the ledger; only a session opened WITHOUT a
  job keeps a history (the stand-in manifest of a hand-driven close), and a
  job-scoped session refuses a close without the ledger's context (typed
  `internal.invariant`).
- **Cancel** never consolidates: the session releases its handles, the result
  carries the counts so far, the published archive is untouched.
- **dd1758** `published` rows are written in the batch's unit and are FATAL on
  failure (a published record without its row would never be unpublished on
  delete): exactly one row per committed publishable primary, crash or not.
- **csv / json** stream onto a JOB-scoped partial `<final>.part-<jobId>`;
  `checkpoint()` fsyncs it and records its durable length; a resumed session
  truncates it back to that length (`resumed`), and a partial that is gone or
  short answers `restart_required` (the runner resets the run). This contract
  is gated at WRITER level only: the plan compiler cannot reach csv/json today
  (`plan/formats.ts` KNOWN_FORMATS is the PHP validate set).
- `DEDALO_DIFFUSION_BATCH_RECORDS` is now honoured by the runner (read at run
  start; gated: the resume legs assert the crashed attempt committed batches).
- The batch TAIL (dd1758 rows, ledger append, progress, checkpoint) commits
  with its batch or not at all — gated by crashes INSIDE the tail (a test
  trigger at the ledger append, and at the checkpoint UPDATE).

## Why

A publication run is the public face of the archive: a resume that silently
drops the linked records, or an archive that lists a third of the run, is a
wrong public record with a green job row.

## Addendum 2026-10-01 — what the ledger records is on disk first

The ledger turned each writer effect into a RECORD: a batch's `wrote` /
`removed` events and its checkpoint commit WAL-durably, and the close's
`clearRunLedger` + `finishJob('completed')` erase the means to resume. The
files behind them were only in the page cache (temp + rename, no fsync), so a
power cut (never a process kill — the page cache outlives the process) could
leave a "completed" run with empty or missing record files, a resurrected
unlink, or a truncated snapshot whose only durable copy — the fsynced partial —
had already been unlinked. Now (`src/core/files/durable.ts`):

- every per-record file (markdown, xml, rdf) is fsynced before its rename, and
  the batch's directory — renames AND unlinks — is fsynced once in
  `checkpoint()` (`WriterRunLog.barrier`), before the runner appends the events;
  a target directory a run creates is made durable in its parent at
  `ensureSchema()`;
- a csv/json partial's directory entry is fsynced at its first checkpoint (the
  checkpoint names its bytes);
- a close returns only with every artifact durable: the filtered snapshot is
  fsynced, renamed over the final path and the directory fsynced BEFORE the
  partial is unlinked (a failed filter leaves no temp); the no-filter rename,
  the archive (`createZip`) and the merged document (`StreamedMergeOutput`)
  fsync their bytes and their directory. All on numeric descriptors.

Gate: `test/unit/diffusion_file_writers.test.ts` "what survives a power cut" —
a page-cache model over the real `node:fs` calls
(`test/helpers/power_loss_model.ts`: bytes durable once fsynced after the last
write, an entry once its directory is fsynced after the change; what it did not
see is never proven), asserting at each `checkpoint()` / close resolution that
every event the ledger will commit, and every published artifact, survives —
and that the partial is never unlinked before the snapshot replacing it is.
Mutation-verified per fsync. Wire shape unchanged; no fixture interaction.

## Addendum 2026-12-13 — the target ledger follows the target (owner decision)

- **Shape before:** a batch's unit committed ALL or nothing: target I/O, dd1758 rows, run
  ledger, progress, checkpoint. The target I/O itself commits apart (MariaDB autocommit, file
  writes), so a tail crash after it rolled back the dd1758 rows of a publication / removal that
  stood — a live record with no 'published' row, an owed runner debt never superseded, a removal
  with no 'unpublished'/pending row — and a 'failed' job is resumed only by an admin requeue.
- **Shape after (owner, 2026-12-13: "Yes, ledger follows target"):** once the unit wrote the
  target, the dd1758 rows of what it committed (removal rows, 'published' rows,
  supersedeOwedUnpublishesOnPublish) are written FIRST, then the run state (run ledger,
  progress, checkpoint) runs under a SAVEPOINT. A failing run-state statement rolls back to it;
  the unit commits the target ledger under the target lock; the run fails. The run state of
  the crashed batch still commits NOTHING, so a requeued resume repeats the batch: its
  'published' row may be written twice (accepted). A failing dd1758 insert (before the
  savepoint) still fails the whole unit — nothing of the batch commits.
- **Gates:** `diffusion_resume_ledger_native` "tail — a crash at the RUN-LEDGER append /
  CHECKPOINT … commits nothing of its run state; its target ledger stands" (the crashed
  batch's 'published' row present after the crash, present twice after the resume), "a
  failing dd1758 insert … nothing of it commits" unchanged; `diffusion_runner_native` "the
  TARGET LEDGER follows the target …" (sql: tail fails after writeRows → 'published' rows,
  supersede done, a later delete settle removes the record). Mutants: ledger back in the tail
  3 red, no savepoint 7 red.
- **Review fold (same day):** a unit that cannot COMMIT at all after writing the target (its own
  supersede / 'published' insert / removal failing, the connection lost) replays its publication
  ledger like its removal ledger (`runner.ts` `PublicationLedger`, `replayTargetLedgers`, in a
  fenced unit of its own), only for the records still present under the lock (one deleted since
  was handled by its delete door). Gates: `diffusion_runner_native` "the TARGET LEDGER, review:
  a unit that cannot COMMIT …" (first supersede throws → 'published' rows + supersede replayed)
  and "… ledgers only the records still present". Mutants: publication not kept 1, presence
  ignored 1. The 'failing dd1758 insert … nothing of it commits' leg of the resume gate still
  holds: the replay meets the same refused insert, is logged, and commits nothing.
- **Review round 2 fold (same day):**
  - #2 — a replay supersedes only the debt that existed when the unit wrote: the unit reads
    `latestDiffusionActivityRowId()` under the lock BEFORE touching the target
    (`PublicationLedger.debtUpTo`); the replay passes it as `supersedeOwedUnpublishesOnPublish`
    `upToRowId`, so a runner debt another job ledgered in the gap between the rollback and the
    replay stays owed. The in-unit supersede stays unbounded (same lock, no gap).
  - #3 — a write that THROWS (writeRows / writeGraphs) may stand in part (a per-record file
    before the failing one, a COMMIT whose answer was lost): the runner asks the writer what the
    target HOLDS (`WriterSession.holds` — MariaDB `SELECT DISTINCT section_id`, file writers a
    regular per-record file) and ledgers exactly that (replayed after the rollback). A writer
    that cannot be asked, or a probe that fails, ledgers nothing, loudly — never a 'published'
    row or a supersede for a record the target may not hold.
  - Gates: `diffusion_runner_native` "review round 2 #2" (debt before the bound superseded, the
    gap's debt still owed) and "#3" ×2 (lost COMMIT answer → rows + 'published' + supersede;
    failure before COMMIT → nothing); `diffusion_consolidated_withdrawn_native` "a file writer
    says which records the target holds"; `diffusion_resume_ledger_native` crash 1 (an obstacle
    DIRECTORY at the record's name is not held). Mutants: replay unbounded 1, failed write
    ledgers nothing 1, ledgers everything 2, sql holds = all 1, markdown holds = existsSync 1.
- **Review round 2, second review fold (same day):**
  - F1 — what a FAILED write left on the target (`holds`) is ledgered 'published' but NEVER settles
    debt (`PublicationLedger.supersede: false`): the target may hold an EARLIER run's row/file
    there (or a dead generation's), and settling would keep it public with nothing owed. Cost: a
    lost-COMMIT republish keeps its debt, so the retry may withdraw the fresh copy — an
    over-withdrawal the next publication heals.
  - F5 — a BOUNDED supersede (the replay) settles the runner's rows only: a delete door's
    dead-generation row commits outside the target lock, so no row-id bound read under the lock
    orders it; it stays owed (over-withdrawal at worst).
  - Gates: `diffusion_runner_native` "#3" ×3 (lost COMMIT, before COMMIT, before COMMIT over a
    STALE row: 'published' as held, debt never settled) and "F5" (bounded 0, unbounded control
    1). Mutants: held supersedes 2, bounded keeps dead generations 1.
