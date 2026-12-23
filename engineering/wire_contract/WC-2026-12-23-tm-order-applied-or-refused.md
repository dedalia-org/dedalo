# WC-2026-12-23-tm-order-applied-or-refused — a Time Machine read sorts by what is asked, or refuses

**Adopted:** 2026-12-23 · **Area:** `sqo.order` with `sqo.mode: 'tm'` (`src/core/resolve/read_tm.ts`); twin of
WC-2026-12-23-search-leaf-applied-or-refused (RDA-232)

## Shape before

Only `order[0].path[0].component_tipo` was read. No path, a `column`, a `mode`, a second step or a second entry were
ignored: the page came back sorted by `id`, unmarked.

## Shape after

- One path step: a `component_tipo` (a dd15 column, `id`, or `section_id`) or a `column` of the table.
- `component_tipo: 'section_id'` is the list's own Id column: the history row's id, as before. `column: 'section_id'` is
  the table's column: the id of the record the row belongs to.
- Anything else is refused with `search.invalid_sqo`: no path, an empty step, an unknown column, a `mode`, a path of
  several steps, a second sort key (unless it repeats the first or follows `id`, where it can order nothing).
- An unmapped `component_tipo` is refused as before (`engine.uncovered_scope`).
- No `order`: `id`, newest first.

What the client sends is unchanged: the tool and the inspector send `component_tipo: 'id'`; a header sends one step
naming its column.

## Gates

`tm_sort_policy`, `tm_inspector_access_native` (the Value sort).

**Fixture interaction (DEC-14b):** none; no fixture was edited.
