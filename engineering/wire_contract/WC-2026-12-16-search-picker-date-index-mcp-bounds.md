# WC-2026-12-16-search-picker-date-index-mcp-bounds — picker date text, unnamed index leaf, MCP tool bounds

- **Date:** 2026-12-16 (RC deep audit Phase C2 — lane Z3: RCZ-100, RCZ-101, RCZ-024).
- Code: `src/core/search/builders/builder_date.ts` (`parsePlainTextDate`),
  `src/core/search/builders/builder_relation_index.ts`, `src/ai/mcp/registry.ts` (`runTool`),
  `src/ai/mcp/tools/{search,discovery,fields_write}.ts` (input schemas).

## Shape before → after

| Request | Before | After |
|---|---|---|
| plain-text date `q` with a non-comparison prefix (`#12`, `'98`, `(1936`, `€5`) | `engine.uncovered_scope` 503 — the whole search fails | the date clause DROPS (the picker contract `roma` already follows: non-date text contributes nothing to its group) |
| plain-text date `q` `-200` / `<-200` | 503 (prefix `-` not an operator) | year −200 (dd_date years are signed), op `''` / `<` |
| explicit `q_operator` that is not a comparison | 503 | 503 (unchanged — a deliberate API request) |
| relation_index `*` / `!*` leaf whose step omits `section_tipo` | dropped silently (an `$and` "orphans only" widened to the whole section) | renders its row-keyed predicate, same as with a section |
| MCP tool arguments past `SERVER_REQUEST_*` structure bounds (stdio or HTTP bridge) | reached zod and the handler | `request.budget_exceeded`, before zod |
| MCP `order` / filter `and`/`or` past the SQO clause bound; `path` past the path-step bound; `find_or_create` `match`/`set` past the clause bound | accepted | `request.invalid` (zod `.max()`) |

A dropped date clause under `$and` narrows nothing — identical to every other non-date text the
picker sends; a caller who means "no match" for such text sends no date clause.

## Gates

`test/unit/request_inner_fanout_native.test.ts` — RCZ-100 (prefix table + the picker `$or` runs,
the text leaf kept), RCZ-101 (`*`/`!*` with and without `section_tipo`, executed), RCZ-024 (census:
every array of every tool input declares a max; oversized `order` refused; deep filter refused by
the walk; one label resolved once). `test/unit/relation_index_semijoin_native.test.ts` (the
unnamed-section leg now asserts the rendered predicate). `test/unit/builder_shallow_snapshot.test.ts`
(RCZ-101, added 2026-12-17: the `relation_index|nosection` case is a named, counted rewrite — its
expected value is the with-section `*` case's, so it renders the same predicate, never `false`).

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture carries these shapes; no re-harvest.
`test/fixtures/builder_shallow_snapshot.json` (the 2026-09-24 builder snapshot) keeps its
`relation_index|nosection: false` byte-for-byte; the gate rewrites it by name instead of re-capturing it.

## Addendum 2026-12-17 — the `$and` widening is the contract (RCZ-100, owner ruling)

A dropped date clause contributes NOTHING to its group, in every group. Under `$or` that is the
picker's intent: the text matches through its other leaves. Under `$and` it WIDENS the result.
`$and[date '#12', X]` returns every record matching `X`. Before, the whole search failed (503); a
strict reading would return none. The widening is kept deliberately, by the same rule every other
non-date text the picker sends follows; it is not a "no match". A caller who means "no match"
sends no date clause, or an explicit `q_operator`, which still refuses (row 3).

Gate: `test/unit/request_inner_fanout_native.test.ts` — RCZ-100 `$and` leg: `$and[test52 '#12',
test145 '#12']` on test3 builds without the date tipo, keeps the text leaf, and executes.
