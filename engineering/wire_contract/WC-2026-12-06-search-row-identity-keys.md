# WC-2026-12-06-search-row-identity-keys — search leaves key the ROW: its scope, its identity, its table, its domain

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-128, RCX-129, RCX-130, RCX-131, RCX-277,
  RCX-278, RCX-279, RCX-280, RCX-281, RCX-282, RCX-283, RCX-284, RCX-285).
- Code: `src/core/search/conform.ts` (`duplicateAggregateOpts`, `joinAliasOf`,
  `locatorIdsFitInt4`, `fromTable`), `src/core/search/deep_path.ts` (leaf tokens),
  `src/core/search/sql_assembler.ts` (`bindBranchTable`, `pushRootUserExclusion`,
  `composeLocatorWhere`, order column), `src/core/search/identifier_gate.ts`
  (`ORDER_COLUMNS`), `src/core/search/builders/{builder_string,builder_json,
  builder_relation_children,builder_relation_index,builder_number,builder_date,
  builder_relation,types}.ts`, `src/core/search/record_position.ts`.

## Shapes before → after

| Finding | Before | After |
|---|---|---|
| RCX-128/131 | shallow `'!!'` aggregate (string, json) read EVERY record of the table: a visible record was a "duplicate" of a hidden other-project one (exact-value oracle) | the aggregate carries the caller's record predicate for the leaf section, shallow as deep (`aggAcl`; the hop-ACL named tokens now bind on a shallow leaf too) |
| RCX-129 | an order step `column` accepted any jsonb data column (`string`, `number`, `misc`…): rows ranked by hidden components | `ORDER_COLUMNS` = `id`, `section_id`, `section_tipo`; anything else → 400 `search.invalid_sqo` |
| RCX-130 | children scan matched the child's parent locator on `section_id` only (fr1/5 "had children" because es1/5 did) | `AND elem->>'section_tipo' = <row>.section_tipo` |
| RCX-281 | relation_index `*`/`!*`: `<row>.section_id [NOT] IN (ids of the DECLARED section)` | `[NOT] EXISTS (… ri.type = dd96 AND ri.target_section_tipo = <row>.section_tipo AND ri.target_section_id = <row>.section_id)` — a semi/anti-join on `matrix_relation_index_type_idx` |
| RCX-278 | multi-table UNION: only the main FROM was swapped per branch; a later branch's `'!!'`/children leaf read the FIRST table | a shallow leaf names its own table `__dd_branch_table__` (`BRANCH_TABLE_TOKEN`), bound per branch (main search and row sets) |
| RCX-279 | root user `dd128/-1` hidden only when Users was the FIRST section | multi-section: `NOT (<row>.section_tipo = 'dd128' AND <row>.section_id <= 0)`; single-section unchanged |
| RCX-277 | `filter_by_locators` pin / `format:'relation'` leaf id bound unchecked | an id outside int4 (or not an integer) → that pin/locator is FALSE, nothing bound |
| RCX-280 | date object `year` of 400 digits → `Infinity` in the jsonpath literal (42601, 500); TM / Activity relation twin `JSON.parse` of a bad q → SyntaxError (500) | year outside ±9 999 999 999 or not an integer → 400 `search.invalid_sqo`; the twins refuse with the same typed `request.invalid` as every relation leaf |
| RCX-282 | number leaf cast every stored value `(elem->>'value')::numeric`: one PHP-era `"12,5"` 22P02'd every number filter on the component | only a JSON number casts (`CASE WHEN jsonb_typeof(...) = 'number'`), a non-array slot iterates as empty — non-numeric items just do not match |
| RCX-283 | TM / Activity `::date` bound: year unpadded (`3-02-01` = 2003), unbounded (`6000000-01-01` 22008, `-44-…` 22007), day upper bound via `Date.UTC` (year 25 → 1925) | year zero-padded to 4 digits; outside 1..5 874 896 → 400 `search.invalid_sqo`; `setUTCFullYear` |
| RCX-284 | deep-link stored-offset probe ran outside `DEEP_LINK_POSITION_BUDGET_MS` (up to the 60 s pool ceiling at page boot) | probe + numbering scan share ONE deadline; out of budget → no position (reported) |
| RCX-285 | join alias = the raw path chain; past 63 bytes two hops truncated to one name (42712) | `<j\|o>_<depth>_<sha256 prefix 16>` — same path, same alias, bounded length |

## Gates

`test/unit/scope_records_native.test.ts` §C (non-admin persona + root: `'!!'` string/json,
order column, children / index identity, UNION branch table, root user, int4, 7-step alias),
`test/unit/builder_shallow_snapshot.test.ts` (named, counted rewrites for the children /
index / TM-activity refusal / number / padded TM-date shapes; RCX-282 real-row leg),
`test/unit/search_date_builder.test.ts` (RCX-280/283), `test/unit/relation_search_builders.test.ts`
+ `test/unit/relation_index_semijoin_native.test.ts` (index shape), `test/unit/search_order_id.test.ts`
(order column message), `test/unit/start_deep_link_navigation_native.test.ts` (probe in budget,
query tap: no pooled statement). Mutants red: 15.
