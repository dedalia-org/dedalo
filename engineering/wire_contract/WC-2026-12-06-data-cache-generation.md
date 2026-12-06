# WC-2026-12-06-data-cache-generation — a cached read that overlaps a record write is served, never memoized

- **Date:** 2026-12-06 (RC deep audit — RCX-271; lane W1).
- Code: `src/core/section_record/save_event.ts` (`currentSectionDataGeneration`,
  `mayMemoizeDataReadAt`, bump in `notifySectionDataListeners`);
  `src/core/relations/request_config/explicit.ts` (hierarchy types, ontology sections),
  `presets.ts` (active presets).
- Related: RCD-45 ontology generation (`mayMemoizeAt`), whose data-side twin this is.

## Shape before

Data-listener caches cleared on a record write, but a read in flight across the clear stored
its pre-write answer AFTER the clear — stale until the next write. A read inside an open
transaction (uncommitted state) was memoized too.

## Shape after

The reader captures the data generation before its first await and memoizes only when no
transaction is open and the generation is unchanged. The answer is still served. No wire
shape changes; only staleness.

## Keys a client can no longer send

None.

## Gates

`test/unit/data_cache_generation_native.test.ts`: the bump; raced reads of hierarchy1,
ontology35, dd1244 are served but re-read; a presets read inside a transaction is re-read
after it. Mutants (measured): no bump → bump + hierarchy1 + dd1244 legs red (ontology35 is
double-held by the ontology generation); presets unguarded → its raced + transaction legs red.
