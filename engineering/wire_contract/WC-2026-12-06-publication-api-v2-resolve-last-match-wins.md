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

## Addendum 2026-12-06 — review of 81886cab91: bounded alerts, collation-true winners, single-column keys

- **Alerts are bounded (S2-1).** `notices` holds at most ONE entry per (table, column, value) per
  response, whatever the rows, columns or nesting levels that met it; a repeat merges the larger
  `matches` and logs nothing. Past `MAX_RESOLVE_NOTICES` (50) distinct entries, the rest are
  counted in ONE trailing `{code:'resolve.notices_suppressed', suppressed, message}` entry and
  ONE log line — at most 51 entries and 51 `console.warn` lines per response. `value` is cut at
  `MAX_NOTICE_VALUE_CHARS` (200 characters, then `…`) in the notice and the log. Each NEW entry
  is charged to the request's result budget as a row (`chargeResult`), so notices cannot carry a
  response past its 413 bound.
- **Winners under the column's collation (S2-2).** The winners' read pairs record and value IN
  SQL: `… FROM t JOIN (SELECT <c> AS match_value, MAX(section_id) AS kept_section_id … GROUP BY
  <c>) w ON t.section_id = w.kept_section_id AND t.<c> = w.match_value ORDER BY section_id, lang
  LIMIT ids × 32` — the same equality as the tally, so a group whose spellings differ byte for
  byte (`abc`/`ABC`/`ábc` on a `_ci`/`_ai` collation) returns its winner (the JS byte filter that
  dropped it is gone). `notices[].value` of such a group is the spelling the database picks among
  equals. The order is now total: `section_id`, then `lang` (review #12).
- **Record key = the SOLE column of a UNIQUE index (#3).** A `UNIQUE (<c>, lang)` index no longer
  counts as a key: each language row may carry the value for a different record, so such a
  column takes the tally path (last match + alert) instead of returning several records per id
  silently.
- **Gates added.** Package `tests/response-bounds.test.ts`: K rows / one value → 1 notice + 1
  warning; 60 distinct values → exactly 50 + 1 entries and 51 lines; 300-char value cut in
  notice and log; charge per new entry, none per repeat, merged count; (c, lang) unique is not a
  key; a unique single-column target resolves EXISTING ids with no tally and no notice (#7);
  a nested dotted-key target alerts into the same sink (#8/#11). `tests/resolve-ids.test.ts`: a
  numeric-looking id meets its text rows only when bound as a string (#9). Root leg N: the
  `ábc` winner of a 4-spelling collation group, the (term, lang)-unique table answered with an
  alert, the order asserted as returned.
- **Mutants red:** dedupe dropped, cap dropped, truncation dropped, charge dropped, merge dropped,
  lang-composite key restored (package + root), always-tally, nested sink `[]`, ids bound as
  numbers (both coercion sites), first-wins (package + root), the JS byte filter restored (root:
  the `ábc` row lost), `lang DESC` order, no notice, no LIMIT.

## Addendum 2026-12-06 — review 2 of 4f3b978f96 (S3 only)

- **OpenAPI:** `ResolveNotice` is a `oneOf` with a `discriminator` on `code`, matching the TS
  union — `NonUniqueMatchNotice` (requires code, table, column, value, matches,
  kept_section_id, message) and `NoticesSuppressed` (requires code, suppressed, message).
- **Alert identity uses the tally's equality (#4).** The tally also selects
  `MD5(WEIGHT_STRING(<c>)) AS match_key` (the group's collation weight). That key, not the bytes
  of the spelling, deduplicates alerts across statements. A column with no weight (NULL, a
  non-string type) keys on its FULL value, never the 200-character cut (#3). Wire shape
  unchanged.
- **Gates:** package — suppressed entry charged exactly once (50 → 51 → 51 rows, #2); two
  300-character values sharing the cut are two alerts (#3); one equality key with two spellings
  makes one alert with the merged count, another key makes another (#4). Root leg N — `abc` and
  `ÁBC` in two cells make one alert (4 matches, 43); an INT target (`year`) is tallied and
  alerted (1984 → 60).
- **Mutants red (package):** summary uncharged, identity on the cut value, identity on the
  bytes. Root does NOT discriminate the bytes mutant: MariaDB returns the same representative
  spelling for a group in every statement, so it checks the result only.

## Addendum 2026-12-23 — a long text column is a target again (RDA-418)

A security wave had made a `table.column` target on a TEXT column a `400`, against this entry. It is
answered like any other column. Gate: `tests/sec7_s3_pubapi_hardening.test.ts`.
