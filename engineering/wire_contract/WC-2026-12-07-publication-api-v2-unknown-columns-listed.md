# WC-2026-12-07-publication-api-v2-unknown-columns-listed — Publication API v2: an unknown-column 400 lists every unknown name and the table's columns

- **Date:** 2026-12-07 (TODO-111).
- **Decision:** `publication/server_api/v2/src/services/records.service.ts` `assertColumnsExist`
  checks EVERY name in `fields`, `filter` and `sort` (record + list doors) before throwing, and
  throws ONE `ValidationError` carrying `unknown_columns` (deduped, first-seen order) and
  `valid_columns` (the table's columns in table order, from the cached column lookup — no new
  query). The 400 is KEPT rather than v1's silent ignore: dropping a requested column would render
  as blanks with no signal to the client (silent scope narrowing); the lists make a stale client
  column list fixable in one round trip.
- **Shape before → after** (REST record/list, `/batch` sub-query, MCP `get_record`/`list_records`/
  `count_records`): `400 validation-error`, `detail` `Unknown column "<first>" in table "<t>"` →
  `detail` `Unknown column(s) "<a>", "<b>" in table "<t>"` plus top-level problem members
  `unknown_columns: string[]`, `valid_columns: string[]`. MCP carries only the `detail` sentence.
  `/batch` sub-queries render through `dispatch`, so the members arrive in `results[].problem`; the
  batch's own hand-built problem (path refusals) now also spreads `extensions`.
- **Unchanged:** status `400`, `type` `validation-error`; the fulltext search `column` refusal
  (`search.service.ts`) keeps its own message.
- **Compatibility:** a client matching the old `detail` prose exactly breaks (`detail` is prose,
  never contract); the new members are additive.
- **Gate:** `publication/server_api/v2/tests/unknown-columns.test.ts` (record, list with
  fields+filter+sort unknowns, all-valid success, `POST /batch` mixed valid+bad sub-queries, MCP
  sentence; `__setTestDbExecute` seam). No parity gate covers v2; no fixture re-harvest.
