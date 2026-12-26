# WC-2026-12-23-publication-api-v2-long-relation-notice — a relation cut at 50 records says so

- **Date:** 2026-12-23 (RC deep audit phase C2 re-audit: RDA-788, RDA-803, lane M).
- **Code:** `publication/server_api/v2/` `src/services/resolve.service.ts` (`boundedCells`, `raiseTruncated`), `src/services/search.service.ts` (`iterateAvSources`), `src/services/av-indexation.service.ts` (`getSpeakers`).

## Shape before

`resolve_relations` kept the first 50 ids of a cell and the answer said nothing. The audiovisual fragments of an interview read its first 50 tapes, and an indexation fragment listed its first 50 speakers, equally silent.

## Shape after

- `notices` carries one `{ code: "resolve.truncated", column, records, omitted, message }` per relation path: `records` cells had more than 50 distinct records, `omitted` were left out in all. Nested relations use the dotted path.
- `/av-indexation-fragment` and the MCP tool `get_av_indexation_fragment` can now carry `notices`: the same entry, with `column: "speakers"`.
- The tapes past the 50th are added to `section_ids` of `fragments.scan_truncated` (its `message` names the third bound). Not when `max_occurrences` was reached for every term before the last tape read: nothing asked for is missing then.

## Compatibility

The limit is the same 50, and the rows are the same. A client that switches on `notices[].code` meets one new code.

## Gates

Package: `tests/resolve-order.test.ts`, `tests/search-decoration.test.ts` (REST and MCP), `tests/integration.test.ts` (speakers).
