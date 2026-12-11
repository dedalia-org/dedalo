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

## Addendum 2026-12-11 (same day) — review of f1b5a49046

- Point 4 restated. A relation_children `q` STRING that decodes to more than one locator gets
  `engine.uncovered_scope` (503), the same as the array form. Before, it was bound verbatim and
  answered `ok: true`: an empty set for `=`, and every parent that has children for `!=`.
- Point 6 completed. The identity tail of an explicit order is decided on the clause KEYS, not on
  a substring of the joined text. A hop's `<alias>_section_id_order` is not the row's
  `section_id`, so it gets the `section_id ASC` tail: a single hop `section_id` order pages as a
  partition. Every multi-section order also ends with `section_tipo ASC` unless it already names
  `section_tipo`. That covers an explicit `section_id`/`id` order and a component order whose
  rows tie (NULL included). Sections sharing a table share ids, so `(key, section_id)` alone could
  serve a record on two pages and skip another. Single-section SQL is unchanged (WC-046).
- RCY-038 (read side). A date column's sort key is typed like the number sort's. A JSON number
  `start.time`, or a numeric string (the legacy spelling), sorts as `numeric`; anything else
  is NULL and sorts last. Before, `::bigint` failed the whole sorted list (22P02/22003) for
  every user once one record stored a fractional or out-of-range time. The save-side bound on
  the date fields belongs to the save door's owner (C4).
- Gates (added): `search_order_identity_native`
  - every RCY-155 leg has a floor (cross-section ties in its window);
  - the all-ties leg orders on a component no record holds, and asserts that;
  - a hop-`section_id` paging leg;
  - the main+hop `id` leg checks both keys;
  - a date sort over fractional, huge, non-numeric and string times (RCY-038).

  `request_fanout_linear_native`: the explicit `from_component` key is memoized.
  `request_budget_native` leg 6: every `chargeRequestBudget(` call is counted, and an unreadable
  label is red. `search_bounds_linear_native`: the number `!=` build is timed inside the numeric
  domain, and its refusal past the domain separately.

## Addendum 2026-12-11 (same day) — review of be5a9c467d

- Correction to the previous addendum's last sentence. The `section_tipo` tail never applies to
  single-section SQL, and a single-section structural order stays WC-046-shaped (no NULLS LAST,
  no tail). A hop column order is the exception: it gains the `section_id ASC` tail.
- Gates (added):
  - `relation_search_builders`: a q STRING decoding to several locators answers
    `engine.uncovered_scope` under every operator (point 4 restated).
  - `search_order_identity_native`: a multi-section `section_id DESC` order breaks every
    cross-section tie `section_tipo ASC`, an outcome the plan's own order cannot satisfy.
    The RCY-038 scratch ids are derived past the corpus and swept before, with a zero-residue
    check.
  - `search_bounds_linear_native`: the number `!=` refusal is timed on inputs entirely past the
    domain, so the input grows ×4. `NUMERIC_INTEGER_DIGITS` is exported, not copied.
  - `request_budget_native` leg 6: an optional call and an aliased binding are seen.
