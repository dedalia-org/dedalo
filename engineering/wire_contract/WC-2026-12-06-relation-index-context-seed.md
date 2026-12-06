# WC-2026-12-06-relation-index-context-seed — relation_index context comes from an in-scope POINTER, never MIN(section_id)

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-126).
- Code: `src/core/relations/models/relation_index.ts` `contextSeedId`;
  `src/core/resolve/relation_index.ts` (`getRepresentativeSectionId` removed).

## Shape before

Each pointing section's column context and an extra row came from its `MIN(section_id)`
record — a record that need not point at the host and may be outside the reader's projects;
its related_list content was emitted.

## Shape after

The seed is the first of the section's pointers (≤ `CONTEXT_SEED_PROBE` = 50 probed) the
reader's scope admits; no extra row is emitted. A page's cells are only the pointers.

## Gates

`test/unit/relation_index_get_data_linear_native.test.ts` (A: 12 cells, no representative; C:
the seeds lead, MIN record absent; D: pool = pointers),
`test/unit/relation_index_context_native.test.ts` (Gate B page 2).
