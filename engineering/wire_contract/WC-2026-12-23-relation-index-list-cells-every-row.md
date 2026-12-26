# WC-2026-12-23-relation-index-list-cells-every-row — every list row carries the cells of its own pointers

**Adopted:** 2026-12-23 (RDA-587) · **Area:** section list read, a `component_relation_index` column without a
`request_config` (`src/core/relations/models/relation_index.ts`)

## Shape before (PHP, and TS until this entry)

The `related_list` cells of a pointing section were emitted for the first row that had a pointer from that section. Every
later row sent its index item (entries, total) and no cell, so the client drew its columns empty; which rows were empty
changed with the sort and the page. PHP did it by accident (a shared section instance).

## Shape after

- Each row emits the cells of its own page's pointers, each pointer once per row, stamped with that row
  (`row_section_id`). Two rows pointed at by one record each carry its cells.
- The context seed (WC-2026-12-06-relation-index-context-seed) is still asked once per section per read.
- Withheld pointers stay existence-only entries with no cell. The `get_data` door is unchanged.

## Gates

`relation_index_context_native` ("rows pointed at from the SAME section each carry their own cells").

**Fixture interaction (DEC-14b):** none; no fixture was edited.
