# WC-2026-12-23-ddinfo-reader-scope — what a scoped reader's breadcrumb holds (RDA-125/126/179/181)

**Adopted:** 2026-12-23 · **Area:** `ddinfo` items (`src/core/resolve/dd_info.ts`)

## Shape before

SEC7-088 made the ancestor walk ask the reader's grants, with no entry here. It could serve a chain cut at a refused
ancestor and still close it with the hierarchy's name, so a partial chain read as a whole one. Each row and column
walked it again: about four statements per ancestor, none charged.

## Shape after

- `value` holds only ancestors the reader may read, closest first. It is empty when the reader holds no grant on the
  target's section, or its record is out of scope; it stops at the first ancestor refused.
- The hierarchy's label closes only a chain that reached its root, for a reader who may read the registry
  (`hierarchy1`: `hierarchy5`, `hierarchy53`).
- One read judges and reads each ancestor once, whatever number of rows show it, charged 5 units at `dd_info.node`.
- An administrator's chain is unchanged.

A picker of a user with no grant on the thesaurus therefore shows its terms without ancestors: the behaviour since
SEC7-088, kept (owner question open).

## Gates

`ts_node_children_affordance_bound_native`, `request_fanout_linear_native`, `sec7_s3_wave1_authz_read_native`,
`request_budget_native` (site census).

**Fixture interaction (DEC-14b):** none; no fixture was edited.
