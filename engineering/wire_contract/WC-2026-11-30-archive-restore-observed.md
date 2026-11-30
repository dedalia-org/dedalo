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

## Addendum 2026-11-30 (W5 review G+H) — the before-image is locked; covered slots are recomputed

- **Erratum.** The entry above said the live value was "read under the row lock". It was not:
  only a `dd128` row was locked (judgeUsersRow); every other section read its before-image
  unlocked, so a save committing between that read and the write was absent from it — the key
  it added and the restore removes was never declared removed, and its observers kept a
  referencer the restored row no longer names.
- **Shape after:** every overwritten row is locked (`liveColumnsLocked` →
  `lockMatrixRowsForUpdate`) BEFORE its before-image is read; the users rules judge that same
  image. And "its own covered slots are not recomputed (`selfRecompute: []`)" is reversed: a
  mirror is derived state (the archive's copy is whoever referenced the record THEN), so every
  covered slot either image carries ∪ every one the section declares
  (`record_write.ts wholeRowCoveredSlots`, the chokepoint birth's own set) is `selfRecompute`
  for a birth AND a replace, and a replace no longer declares those keys as edges. The row's
  bytes are still the archive's at COMMIT; the mirror converges on truth right after.
- **Gate:** `archive_restore_observers_native` L (a held-row writer commits mid-restore; red on
  the unlocked read) and C (a phantom planted in the term's mirror before the extract is gone
  after an overwrite AND a birth; red with `selfRecompute: []`). Activity rows swept + counted 0.
  `write_obligations_tripwire` PENDING hash re-pinned (`7e3e50dd7499a506`).
- **Response shape:** unchanged.

## Addendum 2026-11-30 (W5 review 3 #1) — an overwrite keeps the LIVE covered units

- **Erratum to the G+H addendum.** "The row's bytes are still the archive's at COMMIT" was the
  defect: an overwrite stored the archive's mirror, so the post-COMMIT recompute read the
  ARCHIVE bag as its `existing`, saw no drift for a live→archive removal (live {A,B}, archive
  {A}, truth {A}), wrote nothing and emitted no hop — the mirror's own observers (a
  mirror-of-mirror) never heard that B left. Reverse case: an archive phantom was served
  between COMMIT and the drain.
- **Shape after:** the overwrite branch pins every covered unit to its LIVE image — main AND its
  frames — before the write, through the chokepoint replace's own primitive
  (`record_write.ts pinCoveredObserverSlots`, now exported). Those slots stay `selfRecompute`
  and out of `changes`; the recompute's `existing` is the live unit, so its hop carries the true
  dropped set. The restore's TM row records the bytes stored (the pinned relation). A birth is
  unchanged (no live unit; the archive's mirror is recomputed from truth).
- **Gate:** `archive_restore_observers_native` M (scratch TLD `zzmmo`: term mirror observed by
  the referencer's back-view; overwrite whose archive mirror lacks B → B leaves the mirror AND
  its back-view; red without the pin). `write_obligations_tripwire` PENDING hash re-pinned.
- **Response shape:** unchanged.

## Addendum 2026-11-30 (W5 review 4 #1/#2) — the pinned unit's `_hi` index is re-derived in the same write

- **Erratum to the review-3 addendum.** Pinning the live covered unit into `relation` left
  `relation_search` the archive's bytes: an `autocomplete_hi` mirror stored the live value beside
  the archive's ancestor index, and a no-drift recompute never repairs the index (only the
  reconcile sweep's `repairIndex` does) — a broader-term search missed the record.
- **Shape after:** the overwrite re-derives the index after the pin, exactly as the chokepoint
  replace does (`record_write.ts rederiveHiIndex`, now exported; base = the archive's index, its
  `_hi` keys re-derived from the written relation). The TM row records both stored columns.
- **Gate:** `archive_restore_observers_native` H (archive with a stale `_hi` back-view mirror and
  no index; after the overwrite the stored index equals the live one — the broader term indexed;
  red without the re-derive).
