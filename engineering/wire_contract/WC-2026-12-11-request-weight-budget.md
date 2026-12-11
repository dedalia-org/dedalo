# WC-2026-12-11-request-weight-budget — every API request is bounded by its weight before validation and before work

- **Date:** 2026-12-11 (RC delta re-audit Phase C, workstream C3 — owner ruling E2; RCY-021, RCY-001).
- Code: `src/core/api/request_budget.ts` (`assertRequestStructure`, `RequestBudget`,
  `runWithRequestBudget`, `chargeRequestBudget`, `memoizedInRequest`); the parse door in
  `src/server.ts`; the array bounds in `src/core/concepts/{rqo,sqo,ddo,scalar_bounds}.ts`;
  catalog keys `SERVER_REQUEST_{MAX_NODES,MAX_DEPTH,MAX_ARRAY,MAX_STRING_BYTES,WORK_UNITS}`
  (`src/config/catalog/server.ts`). Error code `request.budget_exceeded` (registry + labels).
- Related: WC-2026-12-05-api-json-body-cap (the BYTE cap this extends), WC-2026-09-05-preauth-intake-bounds
  (the scalar bounds), WC-2026-12-06-emission-budget (the response item budget).

## Shape before

The parse door bounded a body's BYTES and then validated whatever those bytes held. No wire array
declared a maximum and the SQO node ceiling ran AFTER validation, so one 8 MiB body of 4M numbers
under `sqo.filter.$and` cost ~6.4 s and gigabytes of memory before it was refused with
`request.invalid_rqo`. Top-level keys a handler read (`lang`, `locators`, `scope`,
`mcp_session_id`) rode through `.passthrough()` undeclared, with no bound at all.

## Shape after

1. Before validation the parsed body is walked once and refused with
   `request.budget_exceeded` (HTTP 400, `details: {bound, limit}`, `bound` ∈
   `nodes|depth|array|string_bytes`) past: 10 000 values, depth 64, 2 000 items in one list (or
   members in one object), 4 MiB of text (values and keys, UTF-8). The walk bounds the STRUCTURE
   the schema types; the two opaque PAYLOAD bags — `data` (a save's values) and the values of
   `options` (each api class's own parameters) — are checked for depth only, their size bounded by
   the body byte cap and the options budgets. Charged even there: the `options` key count and key
   names, and the length of `data.changed_data`.
2. Every array reachable from `rqoSchema` declares a maximum: `SCALAR_BOUNDS.listEntries` (2048)
   for sections, `$and`/`$or` children, `filter_by_locators`, `locators`, `get_ddo_map.columns`;
   `pathSteps` (32) for a path; `sqoClauses` (256) for `select`/`order`. Past one:
   `request.invalid_rqo`. (The structural `SERVER_REQUEST_MAX_ARRAY` default, 2000, is the
   tighter of the two out of the box.) The semantic clamps downstream are unchanged
   (`filter_by_locators` is still cut to 1000 with a log line, a term batch to 1000).
3. Declared top-level keys: `locators` (array ≤ 2048), `scope` (identifier), `lang` (`lg-` + 2–8
   lowercase letters; anything else → `request.invalid_rqo`); `mcp_session_id`, `process_id`,
   `update_rate` declared WITHOUT a type — their handler answers a wrong type with its own contract
   (`mcp.session_invalid`, the terminal SSE chunk), unchanged; `show|search|choose.get_ddo_map`
   (`{model, columns ≤ 2048}` or a boolean/null).
4. One work budget per request (1 000 000 units, ALS-carried, opened by the parse door around
   dispatch; a background job the request submits leaves it). The charging sites: every save door
   (one unit per change + one per item of an array value), the temporal literal id mint (one per
   item), a `get_ddo_map` directive (target sections × distinct columns), every fresh ddo build of
   a client ddo_map (one), a parent's configured-target build (1000, memoized per request). Past it
   `request.budget_exceeded` with `bound: 'work'`, before the work. Nothing partial is served or
   written.
5. A client ddo_map's REPEATED columns (same tipo, parent and mode) are one column: their plain
   section lists are united (distinct, first-seen order); a repeat that cannot be merged is dropped
   as `repeated column`. A `get_ddo_map` directive's merged ddo names its DISTINCT sections — one
   section stays a string (it was an array repeating the section once per repeated column).

## Keys a client can no longer send (effectively)

A body past any bound above; a non-code top-level `lang`; an array past its declared maximum.
The vendored client's largest requests pass: a profile's whole permission matrix (~12 000
entries), a 5 000-child `save_order`, a 5 MiB transcription (all payload). The graph view's term
read (`build_graph_data.js` `fetch_section_terms`) now sends its locators in batches of the
server's `MAX_TERM_LOCATORS` (1000): sent whole, a graph past 1000 nodes was half-labelled, and
past the array bound not labelled at all.

## Gates

`test/unit/request_budget_native.test.ts` — shipped defaults; each structural bound refuses
named and admits at the bound; the payload bags (depth only; options key count/names and the
changed_data length charged); the engine's largest bodies pass; options budgets are own keys; the walk's cost is O(limit) (1M and 4M
elements alike); THE REAL DOOR: an 8 MiB authenticated body of 4M numbers under `$and`,
`select`, `filter_by_locators`, `data.changed_data` and `source.properties` → `budget_exceeded`
under 1.5 s / 512 MiB RSS (HEAD before: 6.4 s for `$and`); the work budget accumulates, refuses
past it, is per-request under concurrency, memo per request, detached work leaves it; a dead
session's refused body is `auth.not_logged`; the WORK bound through the real door (a 4M-item
save value → `bound: 'work'`). `test/unit/request_fanout_linear_native.test.ts` — the charging
sites are linear (N vs 4N) and charged. `test/unit/client_section_terms_batch.test.ts` — the
graph term read is batched. `test/unit/rqo_scalar_bound_tripwire.test.ts`
— every ZodArray reachable from `rqoSchema` declares a maximum (floor > 10, positive control); no
source reads an undeclared top-level rqo key in any spelling (`rqo.k`, `rqo['k']`, inline cast,
cast alias, destructuring; positive control each). Mutants
(measured): walk removed from server.ts → door leg red; `.max` dropped from `select` → census red;
an undeclared cast read planted in dd_core_api → census red.

## Addendum — 2026-12-11, same day (review of b3a148626a)

The first cut charged `data` and every `options` value against the structural bounds and so
refused the engine's own client (a profile's permission matrix, a large `save_order`, a long
transcription); declared `mcp_session_id` as a string (a stale MCP client's `null` became
`request.invalid_rqo` instead of `mcp.session_invalid`); left detached jobs inside the submitting
request's budget; looked options budgets up through `Object.prototype` (`options.constructor`
escaped the text bound); and shipped the work budget with no charging site. Points 1, 3, 4 and 5
above are the corrected contract.
