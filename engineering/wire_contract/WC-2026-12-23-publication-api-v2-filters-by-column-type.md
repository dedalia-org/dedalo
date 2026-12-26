# WC-2026-12-23-publication-api-v2-filters-by-column-type — a filter value is read by the type of its column

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-438, RDA-440, RDA-495, RDA-559).
- **Code:** `publication/server_api/v2/src/utils/filter-operands.ts` (`comparisonPredicate`), `src/utils/query-params.ts` (`buildWhere`), `src/db/query-builder.ts` (`columnTypes`), `src/services/{records,batch}.service.ts`.

## Shape before

- `filter[f]=true` on a numeric column was cast to `0`: the false rows, under a `200`.
- A year against a `date` column (`filter[date][gte]=1936&filter[date][lte]=1939`, the manual's own example) matched nothing.
- A numeric range on a text column read every cell without a number as `0`.
- An array given to `in`/`not_in` in a `/batch` became several ANDed filters, so it matched nothing.
- 25 filters plus `lang` were refused as 26.

## Shape after

- **Numeric column:** `true`/`false` are `1`/`0`; any other value that is not a number is a `400`.
- **`date`/`datetime`/`timestamp` column:** a range operand may be a year or a month and stands for the whole period (`gte`/`lt` from its start, `lte`/`gt` from its end; partial dates inside their year); a day is a period on a `datetime`. Equality needs a whole date. Anything else is a `400` naming the form expected.
- **Any other column:** text; a plain number in a range compares as a number, only with the cells that begin with one.
- **`/batch`:** an array under `in`/`not_in` is one list.
- The 25-filter bound counts the caller's filters only.
- The same on REST, `/batch` and the MCP `filters`.

## Compatibility

A value a typed column cannot hold answered `200` with rows MariaDB had coerced to; it now answers `400`.

## Gates

- Package: `tests/query-params.test.ts`, `tests/integration.test.ts`, `tests/batch-contract.test.ts` (each red without the fix).
- Root, suite MariaDB: `test/unit/publication_api_v2_dates_native.test.ts` (`FILTER_CASES`: the ids MariaDB itself answers).
