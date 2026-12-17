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

## Addendum 2026-12-11 — a cut search level is described: `level_pagination` (RCY-224)

A tree-search answer cut a level at `TREE_SEARCH_SIBLINGS_PER_LEVEL` (or at the node
budget) and said only `truncated: true`; the client then replaced the ancestor's children
with the partial list and `pagination: null`, so the rest of the level was unreachable
from the search tree. New result key `level_pagination`: for every CUT level, keyed by the
ancestor's `ts_id`, `{ total, limit, offset: 0 }` — `total` the stored children count,
`limit` the leading positions the answer covers (300, fewer when the node budget ran out
inside the level). A level shown whole has no entry; an answer with no cut level carries
`{}`. The hit's own path node may ride past `limit`. Additive key: no consumer breaks.
Code: `src/core/ts_object/search.ts` (`expandSiblings`, `placeSibling`). Gate:
`test/unit/ts_search_bounds_native.test.ts` (S1–S3; also RCX-107's mode-B cap, B1).
CLIENT side NOT in this change (client/dedalo/core/ts_object/js/ts_object.js
`open_search_branches` is held by another lane): it must set the opened level's
`pagination` from `level_pagination[ts_id]` instead of `null`, and say `truncated`.
CLIENT side landed 2026-12-11 (C11): `render_area_thesaurus.js` passes
`{level_pagination, truncated}` to `parse_search_result`; `open_search_branches` sets the
opened level's `pagination` from `level_pagination[ts_id]` (else `null`); a `truncated`
answer publishes a warning (`thesaurus_search_truncated`); "Show more"
(`view_default_edit_ts_object.js` `render_ts_pagination`) drops a child already held by
`ts_id` (the hit past the cut comes back on the next page). Gate: `test_ts_object`
'Cut search level (level_pagination)' (+ a whole-level control).

## Addendum 2026-12-11 — `level_pagination`: scope rule + gate reconciliation (RCY-224 review DE8/DE9)

- **Scope.** A cut level under an ancestor withheld as out of scope (RCX-110
  `withheldNodeData`) gets NO entry: its stored child count is a fact of a record the caller
  cannot read (`get_children_data` on it refuses). `truncated` still says the tree is
  partial. Code: `search.ts` `describeCutLevel` (asks `judgeScope` first).
- **Frozen fixture.** `test/parity/ts_search_differential.test.ts` compares the whole
  `ts_search` object with the PHP capture; that gate is banked red (corpus-bound,
  `engineering/parity_baseline.json`) and now ALSO differs by the additive TS-only keys
  `level_pagination` (this entry) and `truncated` (RCX-109). No fixture re-harvest (none is
  possible; the capture predates both keys). The keys' contract is pinned by
  `test/unit/ts_search_bounds_native.test.ts` S1–S4 (S4: withheld ancestor → no entry,
  superuser control → entry), built on an owned `zztsb*` situation.

## Addendum 2026-12-17 — `get_children_data` mode A judges the PARENT record (RCZ-125)

The DE8 rule above said `get_children_data` refuses an out-of-scope ancestor; it did not —
mode A judged only the parent's SECTION and served the stored `pagination.total` of a
parent outside the caller's projects (a sweep of ids counted every hidden record's
children). The parent is now record-scoped like the nodes it lists (`scopeRecords`, the
picker's targets admitted): a parent the caller may not see answers EXACTLY like a parent
that does not exist — `{ar_children_data: [], pagination: {limit, offset, total: 0}}`
(a client-sent `total` echoed as for a missing one), after the same model check — never a
refusal that would tell the two apart. Code: `ts_api.ts` `childrenComponentPage` →
`parentVisible`, `ts_object.ts` `absentParentChildrenData`. Gate:
`test/unit/ts_api_children_data_native.test.ts` (the out-of-project parent ≡ the missing
one; the in-project control).
