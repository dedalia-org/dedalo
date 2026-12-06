# WC-2026-11-30-publication-api-v2-resolve-typed-ids — Publication API v2: relation ids are typed by their match column

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, W7 follow-up of RCX-115 — parent review).
- **Decision:** the resolver's ids carry the TYPE of the column they are matched against
  (`publication/server_api/v2/src/services/resolve.service.ts relationIdsOf`).
- **Shape before → after** (`resolve_relations`, REST and MCP alike):
  - **`table.column` target on a textual key** (a thesaurus `term_id` such as `"es1_23"`). Every
    cell entry went through `Number()`; a textual id became `NaN` and was dropped, so the
    column was NEVER resolved (the cell came back as published). → entries are bound as
    strings and the column resolves to the matching rows.
  - **`section_id` target** (the default). Entries that are not integers (`"x"`, `7.5`, `null`)
    were coerced (`NaN` bound, or a truncated match). → only integers (number or decimal text,
    negatives included) are bound; a cell with none is returned as published, no statement.
  - **`auto` (link) cells** whose `section_id` is not an integer were bound as `NaN`. → the cell
    is not a link: returned as published.
- **Unchanged:** a `table.column` target must still be `section_id` or a UNIQUE-indexed column
  (`400` otherwise, before any statement — WC-2026-11-30-publication-api-v2-request-bounds);
  a missing target table is skipped.
- **Compatibility:** none carried; a client that saw a textual-key column come back unresolved
  now receives the rows it asked for.
- **Gate:** `publication/server_api/v2/tests/resolve-ids.test.ts` (textual key resolves and binds
  strings; section_id binds integers only; no-integer cell untouched; auto non-integer kept;
  non-unique textual column still `400`). No parity gate covers v2; no fixture re-harvest.

## Addendum 2026-12-06 — the "Unchanged" 400 is gone

The non-unique `table.column` target is no longer refused: the last match wins, with a
`notices` alert (WC-2026-12-06-publication-api-v2-resolve-last-match-wins). The ids it tallies
are typed by this entry's rule (textual ids bound as strings); the gate's non-unique leg now
asserts that binding instead of the `400`. (Review of 81886cab91 #9: that assertion could not fail — the leg now
resolves a numeric-looking id `1984` against two TEXT rows, which a numeric bind meets in no
row, and asserts the resolved record, the notice and the string binds.)
