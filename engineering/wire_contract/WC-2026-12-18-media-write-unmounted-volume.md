# WC-2026-12-18-media-write-unmounted-volume — a media write on an unmounted volume is refused

- **Date:** 2026-12-18 (RC Phase C, sibling of RCZ-175).

## Shape before

A write door created its own folders with a recursive mkdir. On the bare mount point an unmounted
volume leaves, an upload answered success, the file landed on the system disk, and the root no
longer looked empty to the readers that ask whether it is mounted.

## Shape after

- The upload endpoint, the ingest, the derivatives, the vector envelope, the CSV import tool's file
  actions, the media marker store (apply, reconcile, rebuild) and the published-files writers refuse
  with the existing code `media.not_configured` (503, label `error_media_not_configured`; the
  reason and the remedy go to the server log, as for every `operator` code). Nothing is written. No new code, key, marker file or default.
- The judge is `media/type_folders.ts unmountedMediaReason`: the root holds none of the media type
  folders, or the file's own type folder holds none of its quality folders.
- The CSV tool's file LISTING is refused too: it creates the user's import folder.
- An archive restore with media to copy refuses before the ontology and the rows.
  If the volume goes while the rows are written, the copy refuses and the same restore resumes.
- The upload endpoint no longer answers `media.upload_rejected` (400) for a server fault: an
  `unavailable` error keeps its own code and status, and every refusal is logged with its request id.
  The upload client re-sends a part on 502/503/504 unless our envelope says `retryable: false`, so
  this refusal is shown after one attempt; a proxy's 503 is re-sent as before.
- The question is asked at each write and withdrawal, not only when a run opens.
- An unpublish keeps its pending entry and is retried: "no file there" on a bare mount point is not
  a withdrawn file. In a run it is reported as not fully unpublished.
- A SQL publication still publishes its rows. Markers it could not write are now an error line of
  the run (before: the server log only). A marker store that was only busy (`diffusion.target_busy`)
  is not: `dbs/` was written and the next reconcile opens the media.
- A cancelled or failed run's result carries `errors` too, `[]` when nothing was reported: its
  committed batches are published. Cancelled while queued, or failed because
  its runner could not be started, it carries what its earlier attempts left.
  A run whose runner was lost carries what its last committed batch had reported, and no `errors` key
  when that was nothing (the batch it died in told nobody). The report panel's "errors were not kept"
  note follows the missing key, so it now shows only there.
- The run's lines and the writer's share the 50 a job row holds, half each when both overflow.
- A file run whose volume goes before its close ends `failed` with its checkpoint and run ledger
  kept, never `completed` with "nothing to consolidate".
- The public-tier scan does not compare the stores of an unmounted volume: `detail.unreachable`
  lists `media marker store` / `published files`. The MariaDB tables are compared as before.
- The media-index rebuild and reconcile answer `media.not_configured` instead of
  `media.operation_failed` or an "in sync" report.
- Unchanged: login and its `.publication/auth` markers, the boot pass
  (WC-2026-11-30-media-tree-boot-never-from-nothing), every read of a file, and the
  `DEDALO_DIFFUSION_FILES_ROOT` override outside the media root, which is not judged.

## Compatibility

A media root no installer ever provisioned is refused until it is: run the installer, or create
one type folder and restart. Until then its file unpublishes stay pending, its SQL runs report the
missing markers, and the media-index reconcile and rebuild fail.

## Fixture interaction (DEC-14b)

None. Gates: `media_tree_provision_native` "media write doors" (unpublish, open run, reconcile,
rebuild and scan included), `media_upload_endpoint` (the wire), `diffusion_runner_native` (the SQL
run's error lines), `client_upload_transport`,
`diffusion_consolidated_withdrawn_native` (the close), `diffusion_unpublish_identity_native` (the scan still
compares MariaDB), `raw_roundtrip_native` (restore), `rag_image_source`,
`test_media_root_tripwire` RULE 9.
