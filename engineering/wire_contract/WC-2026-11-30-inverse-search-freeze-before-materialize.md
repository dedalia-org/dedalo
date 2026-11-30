# WC-2026-11-30-inverse-search-freeze-before-materialize — law (c) decides the >2000 freeze before it materializes the referencers

- **Date:** 2026-11-30 (RC deep audit, RCX-255; W5). Amends the big-result freeze of
  `src/core/section/record/observers.ts` (PHP :2087 parity) and
  WC-2026-08-02-observer-references-limit-not-honoured.
- **Decision:** DEC-12 (gated: `test/unit/observer_seed_native.test.ts` freeze case — 2100 referencers:
  the LOCKED compute's search returns 2001 rows (spy on `findInverseReferences`), the write is refused
  (`refusedBigResult`, counter +1), nothing persisted, no TM row; the unlocked dry run still reports
  the full law (`after` 2100). Mutant `limit: false` under the lock → red, 2100 rows read).
- **Shape before (TS):** under the target row lock (`FOR NO KEY UPDATE`), inside the saving HTTP
  request — or a read-level external refresh — law (c) ran the inverse search with `limit: false`,
  mapped every referencer into `desired`, merged and applied the save rules, and only then refused
  above 2000.
- **Shape after (TS):** under the lock the search is bounded at 2001 (`EXTERNAL_REFERENCES_FREEZE+1`,
  now in `external_laws/types.ts`); above 2000 the compute returns `overFreeze` with no desired set,
  and the kernel refuses unread (`refuseUnmaterializedFreeze`: same log class + counter). At or below
  2000 the bounded answer is the whole answer, so no locator is ever omitted. The unlocked dry-run
  diagnostic stays uncapped.
- **Response shape:** a locked recompute refused by the freeze now reports `changed: false`,
  `after == before` (the referencers were not counted past 2001) with `refusedBigResult: true` —
  before, `changed: true` and the full `after`. The refresh door's `frozen` notice is unchanged.
- **Gate reconciliation:** no fixture holds a frozen target; no fixture change.
