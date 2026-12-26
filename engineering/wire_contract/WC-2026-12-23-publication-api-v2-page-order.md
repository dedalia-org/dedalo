# WC-2026-12-23-publication-api-v2-page-order — a page is ordered to the last row

- **Date:** 2026-12-23 (RC deep audit phase C2, fix lane S3: RDA-510).
- **Code:** `publication/server_api/v2/src/db/query-builder.ts` (`pageOrder`), `src/services/search.service.ts`.

## Shape before

Rows that tie on `sort` (or on `relevance`) came back in an order each statement chose for itself: walking the pages repeated some rows and never returned others.

## Shape after

Every paged statement ends in `section_id`, `lang`, ascending: those the table has and the caller did not name.

## Compatibility

The same rows; only the order among ties is now fixed.

## Gates

- Package: `tests/integration.test.ts`.
