# WC-2026-12-07-publication-api-v2-fulltext-column-resolved — Publication API v2: an omitted search/fragments `column` is resolved from the table, never the suite name `transcription`

- **Date:** 2026-12-07 (TODO-110).
- **Decision:** `publication/server_api/v2/src/services/search.service.ts` `resolveTextColumn`
  replaces the `transcription` default (`validators.ts` `fulltextQuerySchema`/`fragmentsQuerySchema`,
  MCP `count_records`/`fulltext_search`/`get_text_fragment`, `textFragments`): a publication names
  its text column by ontology tipo (`audiovisual.rsc36`), so a suite name failed every real
  publication with a 400 blaming a column the caller never sent. Omitted `column`: the configured
  `AV_TRANSCRIPTION_COLUMN`, then `transcription`, when it has its own FULLTEXT index; else the
  SOLE single-column FULLTEXT column (`schema.service.ts` `fulltextColumns`, INFORMATION_SCHEMA
  STATISTICS, cached 30 s like the column lookup); several → 400; none → 422. Text fragments (JS
  scan, no index) then fall back to a preferred name that merely exists.
- **Shape before → after** (REST search + text fragments, MCP):
  - omitted `column`, table without `transcription`: `400 validation-error` `Unknown column
    "transcription"…` → `200` on the resolved column, or `422`
    `https://dedalo.dev/api/problems/fulltext-not-configured` (title `Fulltext Not Configured`,
    member `table`; `detail` names the table only), or `400 validation-error` listing
    `fulltext_columns` when several FULLTEXT columns and none preferred.
  - explicit unknown `column`: `detail` `… Pass ?column= with a FULLTEXT-indexed text column` →
    `Unknown column "<c>" in table "<t>"; FULLTEXT-indexed columns: <list|none>`, plus member
    `fulltext_columns: string[]` (table order). MCP carries the `detail` sentence.
  - `GET /{db}/tables/{table}` (and MCP `get_schema` with a table): each column gains
    `fulltext: boolean` — whether it has its own FULLTEXT index (what `?column=` of search may
    name). The `/tables` listing is unchanged.
- **Unchanged:** an explicit existing `column` is not pre-checked for an index (errno 1191 → 400
  as before); AV fragments' own transcription handling (TODO-108); `/batch` routes neither path.
- **Compatibility:** a client relying on the implicit `transcription` default on a table that has
  `transcription` FULLTEXT-indexed gets the same column. `detail` is prose, never contract; the
  new members, the `fulltext` flag and the 422 type are additive.
- **Gate:** `publication/server_api/v2/tests/fulltext-column.test.ts` (publication whose
  transcription is `audiovisual.rsc36`, no `transcription` column: omitted-column search and
  fragments use rsc36, sole-FULLTEXT default, MCP, no-text table → 422 without "transcription",
  explicit unknown → 400 with `fulltext_columns`, ambiguous → 400, schema `fulltext` flag;
  `__setTestDbExecute` seam). No parity gate covers v2; no fixture re-harvest.
