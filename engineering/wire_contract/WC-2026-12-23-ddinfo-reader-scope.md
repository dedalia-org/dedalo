# WC-2026-12-23-ddinfo-reader-scope — what a scoped reader's breadcrumb holds (RDA-125/126/179/181)

**Adopted:** 2026-12-23 · **Area:** `ddinfo` items (`src/core/resolve/dd_info.ts`)

## Shape before

SEC7-088 made the ancestor walk ask the reader's grants, with no entry here. It could serve a chain cut at a refused
ancestor and still close it with the hierarchy's name, so a partial chain read as a whole one. Each row and column
walked it again: about four statements per ancestor, none charged.

## Shape after

- `value` holds the ancestors' labels, closest first, and stops at the first one refused. The start: a target whose
  section the reader may read, or one this same answer served them a value of (a picker, whose user holds no grant on
  the thesaurus); its record must be in their scope. Otherwise it is empty.
- **An ancestor in a thesaurus record (`matrix_hierarchy`) asks no section or component grant** (owner decision
  2026-12-23, RDA-179): its term, and the parent link the walk follows. The record's own scope is still asked
  (projects, the user's record list `dd478`, a positive id), and secret values are still redacted.
- An ancestor in any other table still asks its section, term component and parent component grants.
- The hierarchy's label is an ancestor label of the same chain: it asks no registry grant, only the scope of the
  `hierarchy1` record. It closes only a chain that reached its root, never a cut one.
- Labels only: no id or other field of an ancestor is served, and no search, tree or read door is wider.
- One read judges and reads each ancestor once, whatever number of rows show it, charged 5 units at `dd_info.node`.
- An administrator's chain is unchanged.

A picker of a user with no grant on the thesaurus therefore shows where each term belongs. A hierarchy that is
inactive is not a case of this walk: it was never asked here.

## Gates

`ts_node_children_affordance_bound_native`, `request_fanout_linear_native`, `sec7_s3_wave1_authz_read_native`,
`subdatum_permission_native` (h, the picker's search), `request_budget_native` (site census).

**Fixture interaction (DEC-14b):** none; no fixture was edited.
