# WC-2026-11-30-publication-api-v2-request-bounds — Publication API v2: a size budget (413), POST-only MCP with charged batches, key-only resolve targets, and the error answers that followed

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, W7: RCX-115, RCX-116, RCX-117, RCX-118,
  RCX-264, RCX-266, RCX-268, RCX-270).
- **API version:** ships in Publication API **2.2.0** (was 2.1.0; `API_VERSION`, `package.json` and the OpenAPI `info.version` bumped together — W7 review #18, gate `publication/server_api/v2/tests/version-agreement.test.ts`).
- **Decision:** audit remediation W7 ("v2 gets per-request row, byte and time bounds, and the
  anonymous MCP batch and SSE get caps").
- **Shape before → after** (every door: REST, `/batch` sub-queries, MCP tools):
  - **Response size (RCX-115/118).** No bound on what a request read. → Every result set is
    charged at `db/pool.ts dbExecute` against the request's budget: `MAX_ROWS_PER_REQUEST`
    20,000 rows and `MAX_RESULT_BYTES_PER_REQUEST` 32 MiB (estimated: string lengths + 8 per
    other scalar), one allowance per HTTP request (a `/batch` envelope, an MCP POST). Past
    either: **`413`**, problem `type` `https://dedalo.dev/api/problems/response-too-large`,
    title `Response Too Large` (NEW type; on MCP an `Error: …` result). It is a request stop:
    resolution never swallows it. Once spent, the NEXT statement of the same request is refused
    before it is sent (a `/batch` sibling answers the same 413 inline). Statements already in
    flight concurrently are not interrupted: the bound is per statement read, not streamed.
  - **Resolve targets (RCX-115).** `resolve_relations` `"table.column"` matched any column. →
    The column must be `section_id` or a column with a UNIQUE index (alone or with `lang`,
    `INFORMATION_SCHEMA.STATISTICS`); else **`400`** validation-error naming the target, before
    any statement. A target TABLE that does not exist is skipped as before (the cell is
    returned unresolved). Every resolve statement carries `LIMIT ids × 32`; duplicate ids are sent once.
  - **MCP methods (RCX-117).** GET opened a never-ending standalone `text/event-stream`, DELETE
    reached the transport. → **`405`** problem, `Allow: POST`, before any server is built.
    `text/event-stream` is never compressed/buffered.
  - **MCP batches (RCX-116).** A JSON-RPC array of ≤ 100 messages, 1 rate-limit token, tool calls
    concurrent, no request deadline. → > 20 (`MAX_BATCH_QUERIES`) messages: **`400`**
    validation-error before any call; N messages charge N tokens (`429` as a unit when the
    bucket cannot pay); calls run one at a time inside the POST's `REQUEST_TIMEOUT_MS` deadline
    (a call past it: `Error: The request took too long to process`).
  - **MCP error text (RCX-270).** `Error: <any error's message>` (driver text included). →
    the message only for an ApiError / ZodError; anything else `Error: An unexpected error
    occurred` (message only when `NODE_ENV=development`), logged server-side.
  - **`?lang=` on the record LIST of a lang-less table (RCX-270).** Logged `500` (REST), raw
    MariaDB text (MCP `search_records`/`count_records`). → **`400`** validation-error, the text
    `getRecord` and search already used.
  - **Fulltext search with a > 64-char word in `q` (RCX-266).** `400` when rows matched. →
    `200`; the word is not highlighted. Fragment endpoints' `terms` still `400`.
  - **Malformed percent-escape in a path param (RCX-268).** Logged `500`. → **`400`**
    validation-error `Path parameter "<name>" is not a valid percent-encoded string`; a path that
    matches no route stays `404`.
  - **AV indexation `terms` (RCX-264).** A term was listed when its indexation text contained the
    section_id and tag_id anywhere (across locators, any component/section). → listed only when
    ONE locator carries section_id + component_tipo + tag_id (+ section_tipo when given). Shape
    unchanged; content narrower (correct).
  - **Existence guard (RCX-269).** No wire change: the read paths no longer run `COUNT(*)`
    (only `GET /tables/:table` and MCP `get_schema` do); a table whose count outran the statement
    bound stops answering `504` on its records/search/fragments routes.
- **Compatibility:** none carried. A client paging transcriptions with `SELECT *` past 32 MiB
  must use `fields`/smaller `limit`; a `table.column` resolve on a non-unique column must index
  it or resolve on `section_id`.
- **Gates (all in `publication/server_api/v2/tests/`):** `response-bounds.test.ts` (RCX-115/118),
  `mcp-bounds.test.ts` (RCX-116/117), `schema-existence.test.ts` (RCX-269), `router.test.ts`
  (RCX-268), `integration.test.ts` describes *a lang on a lang-less table…* (RCX-270),
  *highlighting is decoration…* (RCX-266), *av-indexation terms match ONE locator…* (RCX-264).
  No parity gate covers v2; no fixture re-harvest.

## Addendum 2026-12-06 — a non-unique resolve target is answered, not refused

Owner ruling: the RCX-115 refusal (`400 … is not a unique key …`) of a `table.column` target over
a column without a unique index is REPLACED. Each id now resolves to the LAST matching record
(highest `section_id`), and the response carries a `resolve.non_unique_match` entry in a new
top-level `notices` array; a warning is logged. The RCX-115 row bound still holds (ids ×
`MAX_RESOLVE_ROWS_PER_ID`), and the per-id tally is a bounded aggregate. The Compatibility line
above ("must index it or resolve on `section_id`") no longer applies. Full entry:
WC-2026-12-06-publication-api-v2-resolve-last-match-wins.

Addendum (same day, review of 81886cab91): a record key is now the SOLE column of a UNIQUE
index — the "alone or with `lang`" reading above is withdrawn (a `(column, lang)` index lets each
language row name a different record); such a column takes the last-match path. Notices are
deduplicated per (table, column, value), capped at 50 (+1 `resolve.notices_suppressed`), cut at
200 characters and charged to this entry's result budget. Details in
WC-2026-12-06-publication-api-v2-resolve-last-match-wins.
