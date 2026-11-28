# WC-2026-11-28-publication-statement-timeout — publication API v2 statements carry a MariaDB time limit

- **Date:** 2026-11-28 (RCD-26, rc delta audit 2026-11-27).
- **Decision:** none new — a time bound must stop the database, not only the client's wait.
- **Shape before (PHP):** no PHP counterpart (v2 is TS-native). `dbExecute`
  (`publication/server_api/v2/src/db/pool.ts`) sent every statement bare. `REQUEST_TIMEOUT_MS`
  answered `504` through a `Promise.race` that cannot cancel the handler: the statement kept
  running on its pooled connection, and the abandoned handler kept issuing statements. The MCP
  endpoint, exempt from the race, had no time bound at all. The docs (`mcp.md`, `deployment.md`,
  `security.md`) claimed a per-query DB timeout that did not exist.
- **Shape after (TS):** every statement is sent as `SET STATEMENT max_statement_time=<s> FOR <sql>`
  with the smaller of the new `DB_STATEMENT_TIMEOUT_MS` (default `10000`, `0` disables) and what is
  left of the request's `REQUEST_TIMEOUT_MS` deadline (`src/security/request-deadline.ts`, an ALS
  scope opened by `raceWithTimeout`; a `/batch` shares it). Once the deadline has passed no further
  statement is sent (`TimeoutError`). MariaDB errno 1969 (`ER_STATEMENT_TIMEOUT`) maps to the same
  `504` `timeout` problem+json (detail `A database statement exceeded its time limit`), not a `500`.
  On MCP a killed statement fails the tool call the same way. No other status, header or body
  changes; fast statements return identical rows.
- **Reason:** anonymous slow reads (FULLTEXT, unindexed `LIKE`, `CAST` ranges) or MCP tool calls
  could hold pooled connections past their `504`, or indefinitely, and exhaust the pool.
- **Gate reconciliation:** `publication/server_api/v2/tests/statement-timeout.test.ts` (DB-less:
  bound composition, SQL form, errno mapping, no statement after the deadline, MCP bounded) and
  `test/unit/publication_api_v2_statement_timeout_native.test.ts` (real driver on the suite
  MariaDB, pool of 1: killed statement → `504` and the connection free at once, both via the
  per-statement limit and via the request deadline). No parity gate covers v2; no fixture change,
  no re-harvest.
