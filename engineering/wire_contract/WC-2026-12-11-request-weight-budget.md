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
   members in one object), 4 MiB of text (values and keys, UTF-8). The text of an `options` key
   that declares its own budget (`options.image`, `options.images`, `options.history` —
   `OPTIONS_KEY_BUDGETS`) is that budget's, not this one's. The walk applies to the WHOLE body,
   `data` included.
2. Every array reachable from `rqoSchema` declares a maximum: `SCALAR_BOUNDS.listEntries` (2048)
   for sections, `$and`/`$or` children, `filter_by_locators`, `locators`, `get_ddo_map.columns`;
   `pathSteps` (32) for a path; `sqoClauses` (256) for `select`/`order`. Past one:
   `request.invalid_rqo`. (The structural `SERVER_REQUEST_MAX_ARRAY` default, 2000, is the
   tighter of the two out of the box.) The semantic clamps downstream are unchanged
   (`filter_by_locators` is still cut to 1000 with a log line, a term batch to 1000).
3. Declared top-level keys: `locators` (array ≤ 2048), `scope` (identifier), `lang` (`lg-` + 2–8
   lowercase letters; anything else → `request.invalid_rqo`), `mcp_session_id` (label);
   `show|search|choose.get_ddo_map` (`{model, columns ≤ 2048}` or a boolean/null).
4. One work budget per request (1 000 000 units, ALS-carried, opened by the parse door around
   dispatch). Fan-out sites charge it BEFORE the work; past it `request.budget_exceeded` with
   `bound: 'work'`. Nothing partial is served or written.

## Keys a client can no longer send (effectively)

A body past any bound above; a non-code top-level `lang`; an array past its declared maximum.
The vendored client's largest requests are far inside every bound.

## Gates

`test/unit/request_budget_native.test.ts` — shipped defaults; each structural bound refuses
named and admits at the bound; the options carve-out; the walk's cost is O(limit) (1M and 4M
elements alike); THE REAL DOOR: an 8 MiB authenticated body of 4M numbers under `$and`,
`select`, `filter_by_locators`, `data.changed_data` and `source.properties` → `budget_exceeded`
under 1.5 s / 512 MiB RSS (HEAD before: 6.4 s for `$and`); the work budget accumulates, refuses
past it, is per-request under concurrency, memo per request. `test/unit/rqo_scalar_bound_tripwire.test.ts`
— every ZodArray reachable from `rqoSchema` declares a maximum (floor > 10, positive control); no
source reads an undeclared top-level rqo key through a cast (positive control). Mutants
(measured): walk removed from server.ts → door leg red; `.max` dropped from `select` → census red;
an undeclared cast read planted in dd_core_api → census red.
