# WC-2026-12-06-indexation-grid-column-gate — an indexation grid shows only the columns the caller may read

- **Date:** 2026-12-06 (RC deep audit — RCX-122; lane W1).
- Code: `src/core/section/indexation_grid.ts` (`GridContext.columnGate`,
  `gridColumnReadable`, `indexationColumnGate`).
- Related: the section read's per-ddo authorization (STEP 11, `ddoIsAuthorized`).

## Shape before

Grid head and non-quote row columns read section_top / indexing-record components with no
per-component grant and followed portal locators into sections the caller could not read.

## Shape after

Every grid column passes `ddoIsAuthorized` at the column's own section, as in the section
read; a column that fails is omitted (not an error). The quoted `text_area`
(`mode:'indexation_list'`) keeps its own quote gate. Portal children inherit their parent's
grant, as in the section read (which does not project-scope portal targets either).

## Keys a client can no longer send (effectively)

None new: a request is answered with fewer columns.

## Gates

`test/unit/indexation_grid_read_door_native.test.ts` (f) — persona PORTAL_DENIED (no grant on
the top portal test6837): no fragments, no test6837 column; control persona has both.
Mutant (gate off) → red.
