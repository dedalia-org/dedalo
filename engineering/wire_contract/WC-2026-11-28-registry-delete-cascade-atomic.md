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

## Addendum 2026-11-28 — one global lock order (ontology35 caller)

- **Shape before:** an `ontology35` caller locked ITS OWN row first (`FOR UPDATE`, tld
  read under it), then the `<tld>0` rows, then the tld's `ontology35` rows. The rebuild
  (`hierarchy_state.ts` lockAndAdmitRebuild) and the `hierarchy1` cascade lock the
  `hierarchy1` row, the `<tld>0` rows, THEN the `ontology35` rows. A thesaurus TLD is
  normally declared by one record of each registry and both doors are admitted (the
  sole-declarer check is per registry), so an `ontology35` cascade concurrent with a
  rebuild / `hierarchy1` cascade of the same tld was a cycle: Postgres aborted one side
  with 40P01. No data harm (whole rollback), but the "rebuild's order" claim was false
  for this caller.
- **Shape after:** ONE global order for every tld teardown — `hierarchy1` row →
  `<tld>0` rows → `ontology35` rows → projection lock. An `ontology35` caller reads its
  tld unlocked, locks the teardown rows (its own row among the `ontology35` ones),
  re-reads the tld under that lock; a tld that moved in between is retried (3 attempts),
  then refused `resource.conflict`, nothing written. A missing/unsafe tld answers
  `ok:false` with nothing locked or written. `hierarchy1` caller unchanged.
- **Gate:** `registry_delete_cascade_atomic_native` B1 (ontology35 caller, failure on its
  last delete → byte-identical), B2 (control: hierarchy1 stays), B3 (a holder in the
  rebuild's order takes the `ontology35` row while the cascade waits; both succeed —
  red before: cascade 40P01). Mutations red (B3): ontology35 branch dropped (caller row
  first), teardown-row lock dropped from the ontology35 branch. Not mutation-pinned: the
  re-read/retry (a tld moving between the unlocked read and the lock has no
  deterministic seam).
- **Gate reconciliation:** no parity gate; no fixture change.

## Addendum 2026-11-28 — multi-target "Still open" closed

- The multi-target residual above is closed by
  WC-2026-11-28-registry-delete-multi-target-atomic: the door runs every target in ONE
  `deleteOntologyMains` transaction (all rows locked, every target admitted before the
  first write), so a failure at target K rolls 1..K-1 back.
