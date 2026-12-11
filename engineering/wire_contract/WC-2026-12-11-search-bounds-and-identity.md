# WC-2026-12-11-search-bounds-and-identity — a search answers what it names, in a total order, or refuses typed

- **Date:** 2026-12-11 (RC delta re-audit Phase C, workstream C3; RCY-010, RCY-129, RCY-153, RCY-154,
  RCY-155, RCY-156, RCY-157).
- Code: `src/core/concepts/sqo.ts` (`sanitizeClientSqo` / `getSectionTipos` section dedupe),
  `src/core/search/conform.ts` (per-search key memo, `search.root_key` / `search.relation_leaf`
  charges), `src/core/api/request_budget.ts` (`memoizedForOwner`),
  `src/core/search/builders/{builder_date,builder_number,builder_relation_children,builder_relation}.ts`,
  `src/core/search/sql_assembler.ts` (`hopColumnPath`, `pushDirectColumnOrder`, `identityShape`).
- Related: WC-2026-12-11-request-weight-budget (the work budget these sites charge).

## Shape before

- A client SQO's `section_tipo` list kept its repeats; every repeat multiplied the per-section key
  work (grant reads, refusal lines) per leaf and per locator.
- A Time Machine / Activity date naming a day its month lacks (2025-02-30) or a day-precision year
  past 275760 rendered an invalid `::date` literal (`'0NaN-NaN-NaN'`): 22008 → internal 500.
- A number q past Postgres' `numeric` domain (> 131072 integer or > 16383 fraction digits) was
  bound as `::numeric`: 22003 → internal 500.
- A `component_relation_children` q STRING containing `{` was bound verbatim as `_Q2_::jsonb`:
  malformed JSON → 22P02 → internal 500.
- An order path whose last step names `section_id` / `id` past a relation hop (the
  `component_tipo` shortcut or the `column` form) sorted by the MAIN row's column; a hop `id`
  beside a main `id` emitted two `AS id` columns → 42702 → internal 500.
- A multi-section search without joins defaulted to `ORDER BY section_id`: sections sharing a table
  share ids, so LIMIT/OFFSET pages repeated one record and skipped another.

## Shape after

1. `section_tipo` is DISTINCT, first-seen order, at the client door (the SQO echoed back is the
   deduped one) and in `getSectionTipos` for server-built SQOs. The relation-component and explicit
   `from_component_tipo` verdicts are asked once per (search, hop, section[, component]) — one
   `[frontier] REFUSED` line per section, not per locator. Each relation leaf charges
   locators × keyed sections (`search.relation_leaf`) and each root key its mains
   (`search.root_key`) to the request work budget before the work.
2. A full date naming a day its month does not have → `search.invalid_sqo`. Day bounds use integer
   calendar arithmetic through the timestamp domain's last year (5874896).
3. A number q past the `numeric` domain → `search.invalid_sqo` ("too many digits").
4. A relation_children q string is decoded first; malformed or non-locator JSON →
   `request.invalid`. A well-formed locator string binds re-encoded (client `id` stripped).
5. A structural column past a hop sorts by the HOP row's column, projected as
   `<hop alias>_<column>_order` (the `column` form rides the join chain and its keys like the
   shortcut).
6. A multi-section search without joins defaults to `ORDER BY section_id, section_tipo` (the
   joined branch already did): pages are a partition.

Gates: `test/unit/request_fanout_linear_native.test.ts` (RCY-010 legs),
`test/unit/search_date_builder.test.ts` (RCY-129/153), `test/unit/search_number_open_between_native.test.ts`
(RCY-156), `test/unit/relation_search_builders.test.ts` (RCY-157),
`test/unit/search_order_identity_native.test.ts` (RCY-154/155).
