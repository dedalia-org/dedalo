# WC-2026-12-23-sibling-order-slots — a new or moved child takes a free order slot (RDA-167/178)

**Adopted:** 2026-12-23 · **Area:** tree order (`src/core/relations/children.ts`, `parent.ts`), amends
WC-2026-12-20-save-order-scoped-slots

## Shape before

`add_child` and a move gave the child `descriptor count + 1`. With a deleted, non-descriptor or hidden sibling that slot
was already taken, and `save_order` then refused a scoped editor (`resource.conflict`). It also read slots without the
fallbacks the tree displays by, so it refused every scoped editor on a branch ordered before v7.

## Shape after

- The new order value is one past the highest slot of ALL the parent's children, and never below their count + 1. The
  numbers are therefore not always consecutive.
- Renumbering a parent's children covers all of them, non-descriptors included.
- `save_order` reads a slot by the rule the tree is drawn with.

## Gates

`ts_save_order_section_binding_native` (K, L), `sibling_order_write_native`, `parent_hierarchy_write_native`,
`tree_parent_lost_update_native`.

**Fixture interaction (DEC-14b):** none; no fixture was edited.
