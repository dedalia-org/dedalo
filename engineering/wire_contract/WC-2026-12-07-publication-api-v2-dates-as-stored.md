# WC-2026-12-07-publication-api-v2-dates-as-stored — Publication API v2: temporal columns served as their stored text

- **Date:** 2026-12-07 (TODO-106, reported from a live install: `eventos.fecha=1984-00-00` → 500).
- **Decision:** every row projection of the API reads a `DATE` / `DATETIME` / `TIMESTAMP` column as
  `CAST(<col> AS CHAR) AS <col>` (`publication/server_api/v2/src/db/query-builder.ts`
  `projectedColumn`; the types come from the cached column lookup through
  `schema.service.withTableProjection`). Cause: Bun.sql (mariadb adapter) reads a zero or partial
  date as an Invalid Date — no instant and no text left to recover — and `db/pool.ts`
  `normalizeValues` threw `RangeError` on `toISOString()`. The engine's own diffusion writes such
  values for every year-only / month-only date (`src/diffusion/parsers/parser_date.ts`
  `formatDdDate`: month/day `?? 0`), so they are heritage data, not corruption: `null` was rejected
  because it would erase them.
- **Shape before → after** (records list/get, `resolve_relations` targets, fulltext search rows;
  REST, `/batch`, MCP):
  - `1984-00-00`, `1984-05-00`, `0000-00-00` (and DATETIME/TIMESTAMP zero dates): whole request
    `500 internal-error` (a `/batch` sub-query `status:500`; a resolution `500
    relation-resolution-failed`) → `200`, the value as stored (`"1984-00-00"`,
    `"2011-00-00 00:00:00"`).
  - valid `DATE` `1947-03-17`: `"1947-03-17T00:00:00.000Z"` → `"1947-03-17"`.
  - valid `DATETIME` / `TIMESTAMP`: `"1947-03-17T10:11:12.000Z"` (the naive value labelled UTC) →
    `"1947-03-17 10:11:12"` (fractional seconds as the column stores them).
  - `NULL` → `null` (unchanged).
- **Also:** `ORDER BY` in `executeQuery` is table-qualified (`` `t`.`col` ``): a bare name binds to
  the select alias (the CAST text), the qualified one sorts by the stored column. WHERE filters
  never saw the alias. Same order, the column's index usable.
- **Compatibility:** none carried. A client that parsed the ISO string with `new Date()` still
  parses a valid `YYYY-MM-DD` (as UTC midnight, as before); a partial date must be read as text.
- **Gate:** `test/unit/publication_api_v2_dates_native.test.ts` (real driver, suite MariaDB:
  explicit field, mixed list with every shape + sort both ways, date filter, whole row, resolution
  in stored order, batch). Red on the unfixed source (5/6). `test/integration/publication_api_v2_smoke.test.ts`
  re-pinned: its engine-published DATE/DATETIME now serve the stored text (was the driver's ISO instant). No parity gate covers v2; no fixture
  re-harvest.
