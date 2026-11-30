# WC-2026-11-30-archive-restore-observed — an archive restore reaches what observes it

- **Date:** 2026-11-30 (RC deep audit, RCX-052).
- **Decision:** DEC-12 (gated: `test/unit/archive_restore_observers_native.test.ts` — a restored
  birth and a restored overwrite each recompute the observing term's mirror; mutants: no
  declaration, an overwrite declaring no changes).
- **Shape before (TS):** `restore.ts` `writeRecordRow` declared `observed: none` ("PENDING") on
  every row. Records in the destination that observe a restored record (a mirror, an info widget,
  a copy law outside the archive) kept their pre-restore value until an operator ran the
  observer reconcile; nothing said so.
- **Shape after (TS):** `restoredObservation` — a new row declares a `birth` of the archived
  columns (`verbatim`: the archive's own stamps are kept); an overwritten row a `replace`, each
  key's live value (read under the row lock before the write) against the archived one. The
  post-COMMIT cascade recomputes the observers exactly as after the Time Machine's whole-record
  restore. The restored row's own bytes are still the archive's (the lossless passthrough is
  unchanged); its own covered slots are not recomputed (`selfRecompute: []`).
- **Response shape:** unchanged (`RestoreOutcome`). Observing records may change after a restore.
- **Gate reconciliation:** `write_obligations_tripwire` PENDING hash of `writeRecordRow`
  re-pinned (still past the chokepoint for its bytes). No fixture change.
