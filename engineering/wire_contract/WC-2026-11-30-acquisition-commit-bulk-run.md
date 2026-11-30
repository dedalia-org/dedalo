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
