# WC-2026-11-28-registry-delete-cascade-atomic — the registry-record delete cascade is one transaction

- **Date:** 2026-11-28 (RC delta audit RCD-44, S3).
- **Decision:** DEC-12 (gated: `test/unit/registry_delete_cascade_atomic_native.test.ts` —
  a `hierarchy1` record at an explicit id declaring the scratch TLD `zzrcdff`, its
  `ontology35` row, its `<tld>0` root node and three projected `<tld>0` node records,
  built through the engine's own writers and swept after).
- **Shape before (TS):** `deleteOntologyMain` (`src/core/ontology/ontology_delete.ts`, the
  cascade `delete_door.ts` runs for a `delete_record` of a `hierarchy1` / `ontology35`
  record) was a chain of separate commits: `retractOntology` committed the `dd_ontology`
  purge, the tld's `ontology35` row and each `<tld>0` record were deleted in their own
  transaction, the registry record last; the registry row's tld was read unlocked and no
  teardown row was locked. A failure on record N (a SQL error, a refusal) left nodes
  gone, `ontology35` gone, records 1..N-1 gone and the registry record present — a
  half-uninstalled TLD that Force rebuild refuses as an ontology package.
- **Shape after (TS):** ONE `withTransaction`, in the rebuild's lock order
  (`hierarchy_state.ts` rebuildHierarchy): the registry record `FOR UPDATE` (its tld read
  ONCE, under the lock — a concurrent `hierarchy6` rewrite waits), the admission
  (`assertRegistryCascadeAllowed`), every `<tld>0` record then the tld's `ontology35`
  row(s) `FOR UPDATE` (`lockTldTeardownRows`, section_id order), the tld's projection
  lock; then the teardown and the registry record's delete. Any failure rolls the whole
  cascade back, clears the ontology-derived caches and is re-thrown (the door's
  `dd_core_api.delete` answer is the error it already was; joined to a caller's
  transaction, the rollback is the caller's). Success answers unchanged.
- **Still open (cross-module, not this entry's):** a MULTI-target registry delete
  (`delete_door.ts` cascadeRegistryRecords) runs one such transaction per target, so a
  failure on target K keeps targets 1..K-1 uninstalled (each whole). The admit-all-first
  pass still refuses a refusable target before any cascade. Wrapping the loop in one
  transaction is a delete_door.ts change. RESIDUAL shared with the rebuild (B3):
  `delete_record`'s post-transaction media move / unpublish settle is not undone by a
  rollback; ontology node records carry neither today.
- **Gate reconciliation:** no parity gate replays a registry delete; no fixture change.
