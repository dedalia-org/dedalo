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

## Addendum 2026-12-06 — the frozen parity gate projects the divergence

`test/parity/relation_index_get_data_differential.test.ts` replays a PHP body whose offset-0
pool begins with rsc205/1 — the MIN(section_id) record, not a pointer of the term — so the
gate went red with this change (caught by the CI-image parity tier, not the unit run). The
PHP side only is projected: `dropNonPointerSeedRows` drops pool rows whose record is not
among the index item's entries, with the dropped count PINNED per case (offset 0: 3 = one
record × 3 columns; offset 2: 0). The frozen fixture is untouched.
