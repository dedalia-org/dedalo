# WC-2026-11-30-acquisition-commit-bulk-run — an acquisition commit is ONE revertable bulk run

- **Date:** 2026-11-30 (RC deep audit, RCX-146; W5).
- **Decision:** DEC-12 (gated: `test/unit/tool_numisdata_acquisition_commit_native.test.ts` (f) —
  the commit's dd800 exists and every TM row of the lot and its Auction carries its id;
  `test/unit/bulk_process_id_tripwire.test.ts` — the derived census of background-runnable tools
  that write records: each mints a run or stands as a reasoned, shrink-only PENDING. Mutants: run
  context without the id, field writer dropping the id, mint removed — all red).
- **Shape before (TS):** `tool_numisdata_acquisition` `commit_lots` and
  `tool_bibliography_acquisition` `commit_publications` created and saved hundreds of records per
  batch (objects, Auctions, Entities, image records; publications, Series, people) with NULL
  `bulk_process_id`. `bulk_revert_process` keys on that column, so a wrong batch could only be
  undone record by record.
- **Shape after (TS):** after validation, the commit mints its dd800 with the shared
  `createBulkProcessRecord` (fail-closed: a failed mint refuses the batch, nothing written), runs
  inside `withLiveBulkRun`, and threads the id into every `createSectionRecord` (birth marker),
  `saveComponentData` and the image-cleanup `deleteRecordsThroughDoor` of the batch.
- **Response shape:** both actions' `data` gains `bulk_process_id` (number) — additive.
- **Open:** `tool_import_files` (background-runnable, writes, mints no run) is PENDING in the
  census, for W11 with its explicit-id headroom wiring (RCX-079). The bibliography commit has no
  behavioural gate (its targets are fixed `rsc` tipos with no test seam); census + code only.
- **Gate reconciliation:** no fixture records these actions; no fixture change.
- **Addendum (same day, W5 review part 1 #5):** a record an `add_new_element` save creates is
  born INTO the save's run. `applyAddNewElement` takes `bulkProcessId` (from saveComponentData's
  request) and forwards it to `createSectionRecord`, which writes the run BIRTH marker. Before,
  the acquisition's face-image records had no marker, and a bulk revert never saw them: a silent
  orphan, and the run's own image-cleanup delete wrote a role-4 twin for a record it never
  marked. Gate `tool_numisdata_acquisition_commit_native` (f): every image record's TM rows carry
  the run id; the revert reports each image. Forwarding mutant red.
  **Open (needs a decision):** the revert still KEEPS the image record (`created_record_kept`,
  reported, not silent). The ingest's media key is a TM-less write-back
  (`persistUploadedMedia`, by design), so the foreign-value precondition reads it as someone
  else's write. Two ways to let the revert remove it:
  - attribute media write-backs on a run-born record to the run (a TM row with the bulk id);
  - have `holdsForeignValue` treat the media key written to a run-born record as run-owned.
- **Addendum (same day, W5 review part 1 I):** the bibliography commit now HAS a behavioural
  gate — its tipos live in ONE object (`lib/domain/targets.ts`), rebound by the zz-only seam
  `withBibliographySeamForTests`. Gate `tool_bibliography_acquisition_commit_native`: one dd800,
  every TM row of publication/person/series carries it, the revert removes all three. The "no
  behavioural gate" open item above is closed.
- **Addendum (same day, W5 review part 1 #13) — the run is minted at the batch's FIRST write.**
  A re-commit whose every item is already imported wrote nothing but still minted a dd800: an
  empty run in the Processes list, attributed to nothing. Both commits now mint through
  `bulk_run_registry.ts withRunMintedOnFirstWrite` — an item calls `ensure()` before its first
  write, outside any transaction (refused inside one: a rollback would orphan the id). A
  publication skips on its unlocked Code lookup; a lot skips when proved imported WITHOUT
  writing (`importedBeforeAnyWrite`: its lot key under an Auction this batch already resolved,
  or its canonical URL) — the locked re-check stays the dedup authority. Such a pre-write skip
  reports `auction_section_id` only as far as the batch resolved it (null when not yet).
  **Response shape:** `bulk_process_id` is `number | null` — null when the batch wrote nothing.
  The clients do not read it. Gates: numisdata (b) and bibliography re-commit (null, dd800 count
  unchanged; eager-mint mutant red); the helper's contract (one mint, live, in-tx refusal; guard
  mutant red).

## Addendum 2026-11-30 (W5 review 3 #7) — the first lot's Auction is found read-only

- **Shape after:** `bulk_process_id: null` now also holds for a re-commit whose lots carry no URL
  key (no source adapter, an ambiguous key, no identifier). The pre-write proof
  (`importedBeforeAnyWrite`) looked the lot up only under an Auction already in the batch cache —
  empty for lot 1 — so lot 1 minted the run before the locked re-check skipped it. On a cache
  miss it now finds the Auction READ-ONLY (`peekExistingAuction`: the company by its picked id or
  exact name, then the Auction by (company, number)); nothing is created before the run.
- **Gate:** `tool_numisdata_acquisition_commit_native` (b) — a re-commit of a lot with no
  identifier is skipped with `bulk_process_id` null (red with the peek removed: a dd800 minted).
- **Addendum (2026-12-06, W11):** the `tool_import_files` Open item is CLOSED — it mints its run
  at the first write (WC-2026-12-06-import-files-bulk-run); the census PENDING list is empty. The
  media-write-back Open item above still stands and now covers its run-born media records too.
- **Addendum (2026-12-06, W11 — owner ruling):** the media-write-back Open item is CLOSED by the
  first remedy: `persistUploadedMedia` writes a Time Machine row attributed to the run
  (`UploadedMediaInput.audit`, required; `holdsForeignValue` unchanged). Both acquisition commits
  pass their run into the ingest (`bulkProcessId: context.bulkProcessId ?? null`). Shape after: a
  run's revert REMOVES the image records the run bore — no longer `created_record_kept`. Gate:
  `tool_numisdata_acquisition_commit_native` (f) — each image's visible media TM row carries the
  run, the revert reports none kept, and the images are gone. Detail and the AV-refresh residual:
  WC-2026-12-06-import-files-bulk-run (owner-ruling addendum).
