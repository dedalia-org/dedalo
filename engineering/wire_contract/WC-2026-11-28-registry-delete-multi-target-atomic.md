# WC-2026-11-28-registry-delete-multi-target-atomic — a multi-target registry delete is one transaction

- **Date:** 2026-11-28 (RC delta audit RCD-44 residual — the "Still open" of
  WC-2026-11-28-registry-delete-cascade-atomic).
- **Decision:** DEC-12 (gated: `test/unit/registry_delete_multi_target_atomic_native.test.ts`
  — two `hierarchy1` records at explicit ids declaring the scratch TLDs `zzrcmta` /
  `zzrcmtb`, each tld's `ontology35` row, `<tld>0` root and one projected node record, and
  a third `hierarchy1` record with no tld; built through the engine's writers, swept after).
- **Shape before (TS):** `delete_door.ts` cascadeRegistryRecords admitted every target,
  then ran one `deleteOntologyMain` transaction PER target. A failure admission cannot see
  (a target with an unresolvable tld → `ok:false`, a record delete that throws, a SQL
  error) at target K left targets 1..K-1 committed — TLDs uninstalled, registry records
  gone — and answered `record.delete_failed`. A target id listed twice was cascaded, then
  failed on its second pass (record already gone) after the rest committed.
- **Shape after (TS):** the door calls `deleteOntologyMains(sectionTipo, targets, …)`
  ONCE: one `withTransaction` for every target (ids de-duplicated, ascending). Order: all
  targets' registry rows and teardown rows locked first (`hierarchy1` rows `FOR UPDATE`
  ascending id; then per distinct tld, ascending, its `<tld>0` rows then its `ontology35`
  rows — an `ontology35` caller reads its tlds unlocked, locks, re-reads under the lock,
  retried ×3 then `resource.conflict`), every target admitted, then the projection locks
  of every tld, and only then each target's teardown + its registry record's delete. Any
  failure rolls back every target; an unresolvable tld on any target answers `ok:false`
  with nothing written (the door: `record.delete_failed`, `coordinates.section_id` = the
  comma-joined target list). Success answers `deleted` = the de-duplicated targets.
  `deleteOntologyMain` (single target) is `deleteOntologyMains` of one id.
- **Gate:** M1 door `[A, tld-less]` → `record.delete_failed`, A byte-identical (red
  before: A uninstalled). M2 injected failure at target 2's first `<tld>0` delete, after
  target 1's whole teardown ran → both byte-identical. M3 the same for `ontology35`
  callers. M4 target 2's registry row and `<tld>0` record are `55P03` before target 1's
  first delete returns. M5/M6 controls (door: both uninstalled, duplicate id deleted
  once; ontology35: hierarchy1 stays). Mutations red: per-target transactions (M1–M4),
  teardown rows locked for the first tld only (M4), unresolvable tld skipped (M1),
  `hierarchy1` rows read unlocked (M4), door `deleted` not de-duplicated (M5).
- **Gate reconciliation:** no parity gate replays a registry delete; no fixture change.
