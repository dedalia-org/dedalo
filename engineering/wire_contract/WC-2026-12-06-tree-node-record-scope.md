# WC-2026-12-06-tree-node-record-scope — tree nodes pass the record-scope predicate; tree reads are bounded

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-012, RCX-107, RCX-109, RCX-110).
- Code: `src/core/ts_object/ts_object.ts` (`parseChildData` scopes the addressed children,
  `buildNodeData` asserts admission, `withheldNodeData`), `src/core/ts_object/ts_api.ts`
  (`pickerAdmittedSections`, `boundedClientChildren`), `src/core/ts_object/search.ts`
  (bounded expansion, `truncated`), `src/core/area/read.ts`.

## Shape before

`get_node_data` / `get_children_data` built nodes from raw record reads: a section reader got
the term and node data of records outside their projects, and a child in a section they
cannot read. Mode B accepted an unbounded client `children` list. Tree search built every
ancestor's full sibling list once per hit (no cap) and emitted out-of-scope ancestors and
siblings.

## Shape after

- Children: scoped through `scopeRecords` (picker reads admit the writer-chain target
  sections — owner decision (i)); out-of-scope children are PRUNED from `ar_children_data`.
  `pagination.total` stays the stored count (inverse relations always complete).
- `get_node_data` on an out-of-scope or missing record → `data: null`.
- Mode B `children`: an array of at most `CLIENT_MAX_LIMIT` distinct entries, else
  `request.invalid_options`.
- Tree search: siblings per level ≤ 300 (`TREE_SEARCH_SIBLINGS_PER_LEVEL`, the path node
  always kept), whole answer ≤ 5000 nodes (`TREE_SEARCH_MAX_NODES`); each ancestor expanded
  once; an out-of-scope ancestor on a hit's path is a withheld node (`ar_elements: []`,
  `permissions: 0`); new result key `truncated: boolean`.

## Gates

`test/unit/subdatum_permission_native.test.ts` (mode A: a child in an unreadable section is
pruned — expectation changed deliberately), `test/unit/ts_api_children_data_native.test.ts`,
the emitter probe in `test/unit/scope_records_native.test.ts`.

## Addendum 2026-12-11 — a granted parent's children page under a picker is judged per node (RCY-069)

Mode A of `get_children_data` trimmed scope-only children only when the PARENT was itself
admitted by the picker scope. A parent read by the principal's own grant, requested WITH a
verified `source.caller`, passed the picker's targets to the record scope (LEG 1) but served
its scope-only children whole (every `section_list_thesaurus` element). Now one rule for
every node door: whenever a verified picker is declared, each child of the page is judged —
pruned when neither granted nor targeted, trimmed to the writer config when scope-only
(`ts_api.ts` `childrenComponentPage` → `scopedChildrenPage`). Pages without a caller are
unchanged. No fixture re-harvest (the frozen store holds no picker reads). Gate:
`subdatum_permission_native` 'mode A on a GRANTED parent WITH the picker caller'.
