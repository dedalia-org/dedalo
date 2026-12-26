# WC-2026-12-23-publication-api-v2-list-fields-keep-lang — `fields` keeps `lang` on every record door

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-821, lane M).
- **Code:** `publication/server_api/v2/` `src/services/records.service.ts` (`withLangField`).

## Shape before

The manual says that `fields` always answers `lang` on a table that has it. The single record did; the record list, its `/batch` form and the MCP `search_records` did not, so two language rows could not be told apart.

## Shape after

All of them add `lang` after the columns named in `fields`, when the table has that column and `fields` does not name it.

## Compatibility

Additive: one more key per row.

## Gates

Package: `tests/integration.test.ts`. Root: `publication_api_v2_dates_native`, `publication_api_v2_result_bounds_native` (leg D).
