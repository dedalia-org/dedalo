# WC-2026-12-06-publication-api-v2-resolve-last-match-wins — a non-unique `table.column` resolve target is answered (last match wins) with a `notices` alert, never refused

- **Date:** 2026-12-06 (owner ruling; RC deep audit lane W7). Replaces the interim refusal of
  WC-2026-11-30-publication-api-v2-request-bounds (RCX-115) — see the addenda there and in
  WC-2026-11-30-publication-api-v2-resolve-typed-ids.
- **Code:** `publication/server_api/v2/src/services/resolve.service.ts` (`fetchRowsByIds` →
  `fetchLastMatches`, `raiseNonUniqueMatch`, `ResolveNotice`, `servedNotices`); the doors:
  `src/routes/records.ts`, `src/routes/table-search.ts`, `src/mcp/tools.ts`.

## Shape before

`resolve_relations` with a `table.column` target whose column is neither `section_id` nor a
UNIQUE-indexed column (alone or with `lang`): `400 validation-error` — `resolve_relations target
"<t>.<c>": "<c>" is not a unique key of "<t>"…` — before any statement, on every door.

## Shape after

- **Answered.** Each id resolves to ONE record: the LAST match — the highest `section_id`
  (primary-key order), so the answer is deterministic — with all of that record's language rows
  whose own `<c>` value is that id (a winner's row carrying ANOTHER id's value is not that id's
  answer). A unique column, and `section_id`, behave exactly as before (one statement).
- **Alert.** Every id that matched more than one record adds one entry to a top-level
  `notices` array of the response — `{code:'resolve.non_unique_match', table, column, value,
  matches, kept_section_id, message}` — and one `console.warn` line
  `[resolve] resolve_relations: "<t>.<c>" is not unique — value <v> matched <n> records;
  resolved the last (section_id <k>)`. `notices` is ABSENT (not `[]`) when nothing was raised.
  Doors: REST `GET …/records`, `GET …/records/{id}`, `GET …/search`; MCP `search_records`,
  `get_record`, `fulltext_search` (the JSON text result). A `/batch` sub-result is the route's
  own body, so it carries its own `notices`.
- **Bounds kept (RCX-115).** Two statements, both bounded: a per-id tally (`GROUP BY` the bound
  ids — ≤ `MAX_RESOLVE_ROWS` aggregate rows, declared `'bounded'`, census entry with reason),
  then the winners' rows (`… AND section_id IN (<winners>) ORDER BY section_id LIMIT ids ×
  MAX_RESOLVE_ROWS_PER_ID`), probed like every row read. A low-cardinality column (a published
  boolean) answers one record per id, never the table.
- **Unchanged:** identifier validation of every target (`400` on a malformed name); a missing
  target table is skipped (decoration); inverse resolution and `auto` links (always
  `section_id`).

## Compatibility

A client that handled the `400` now receives `200` with the resolved rows; it should read
`notices` to learn that a relation was ambiguous. Additive key; no client in the repo reads the
old `400` text.

## Gates

- Root, real suite MariaDB: `test/unit/publication_api_v2_result_bounds_native.test.ts` leg N
  (last match per id incl. both language rows, sibling-value row excluded, notice per ambiguous
  id with exact counts/winners, none for an unambiguous id, warning line per id, winners' read
  `LIMIT ids × 32`, probe = read).
- Package: `tests/response-bounds.test.ts` (REST list answered + notices + LIMIT; every door
  serves the notices; a unique target adds no `notices` key), `tests/resolve-ids.test.ts`
  (textual ids bound as strings in the tally), `tests/read-declaration-census.test.ts` (the
  tally's `'bounded'` entry).
- Mutants red: `MIN` for `MAX` (first wins), the refusal restored, notice dropped, warning
  dropped, sibling filter dropped, row LIMIT dropped, each of the six doors' `notices` dropped.
- No parity gate covers v2; no fixture re-harvest.
