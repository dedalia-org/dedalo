# WC-2026-12-06-emission-budget — one read emits at most 200 000 data items; past it the request is refused

- **Date:** 2026-12-06 (RC deep audit — RCX-021; lane W1).
- Code: `src/core/resolve/emission_budget.ts` (`EMISSION_ITEM_BUDGET`, `emissionItemBudget`,
  `emissionBudgetRefusal`); `src/core/resolve/component_data.ts` `armEmissionBudget` (called by
  the `EmissionContext` constructor). Error code `request.read_too_large` (registry + labels).
- Related: WC-2026-11-30-publication-api-v2-request-bounds (the map bound), RCX-021.

## Shape before

A client `show.ddo_map` was bounded in SIZE, but the data it fans out to was not: rows ×
locators × children multiplied without limit inside one response array, so one read could
grow the process until it died.

## Shape after

The response's data array refuses its 200 001st item: the read fails with
`request.read_too_large` (HTTP 400, `details.cap`), nothing partial is served. The bound is
on emitted items, not on the map, so any map shape is admitted while it stays under it. Time
Machine forks share the parent's armed array (one budget per response). The guard is a
non-enumerable own `push` — invisible to JSON and structuredClone.

## Keys a client can no longer send (effectively)

A `show.ddo_map` / page size whose emission exceeds 200 000 items. The vendored client's
largest list pages emit far less.

## Gates

`test/unit/emission_budget_native.test.ts` (zzemb situation S → portal P → T, 20 locators,
30 rows; budget spied to 500): bare context refuses item 200 001; a fork shares the budget;
the guard is invisible to serialisation; 1 row served (control), duplicate children add no
items, 30 rows refused, 10 rows served. Mutants (measured): no arming → 3 red.
