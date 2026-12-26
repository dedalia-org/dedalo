# WC-2026-12-26-publication-api-v2-restricted-passages — Publication API v2: passages of a restricted term are blanked in every answer

- **Date:** 2026-12-26 (pre-RC1 item 6: v1 blanks them, v2 served them).
- **Setting:** `RESTRICTED_TERMS` (comma-separated `term_id`s; empty = off, and then nothing below
  applies and no statement changes). One key for v1's `TERM_ID_RESTRICTED` (whose passages are
  blanked) and `AR_RESTRICTED_TERMS` (terms not listed): a term of the list does both. A malformed
  value stops the boot.
- **Code:** `publication/server_api/v2/src/restricted/` (`passages.ts` which passages and
  whose text a cell is, `blank.ts` the text, `guard.ts` rows and SQL, `withheld.ts` the records a question
  leaves out, `word-search.ts` a search word by word); the door is `src/db/pool.ts` `dbExecute`, whose row reads now
  declare their `table`; `hiddenCells` (`src/db/query-builder.ts`) guards every WHERE / ORDER BY.
- **Shape before → after, with the setting on:**
  - any text cell (records, `fields`, resolved and inverse relations, search rows, `/batch`, MCP):
    the words of a restricted passage → `***` and spaces, same length; time-code and page marks
    kept whole, other passages' marks with a blank label and data, HTML tags without attributes, and as
    many characters the timeline counts as before (the rest: `<wbr …/>`, `&#42;`, U+1F7B6);
  - a parsed JSON cell: every string and name in it, or `null` when a passage runs across its strings;
  - whose passages: the record's own only in `AV_MEDIA_TABLE`.`AV_TRANSCRIPTION_COLUMN`; in every other
    column every restricted tag number;
  - `fragments`, `av-fragments`, search previews, `av-indexation-fragment.transcription`: cut from
    that blanked text; `position`, `page`, `tc_in`, `tc_out` unchanged. A restricted `tag_id`
    answers `200` with a blank passage; an absent one is still `404`;
  - `av-indexation-fragment.terms`: a restricted term is not listed;
  - `filter[col]`, `sort`, `search`, `count`: a record with a cell holding a restricted passage meets no
    condition on that column (`is_null` / `is_not_null` excepted) and sorts as NULL, so it leaves those
    results and totals, for words of its public part too. It is named by key, read beforehand: `CASE WHEN COALESCE(section_id IN (…), TRUE) THEN FALSE ELSE <condition> END`, or `TRUE` for
    over 20,000 keys and for a table without `section_id`;
  - `search` on such a column: one `MATCH` a word, joined in SQL; same records as the query whole, but for
    the forms listed in `word-search.ts` (`ß` in a phrase, `+d’art`, a word excluded and optional, a required
    word that is not indexed beside a group). `>`,
    `<`, `~`, `@n`, an empty phrase or group, `-` before words joined by punctuation → `400`;
  - a question while a table's withheld records are being read (one scan a table, a job of the process,
    at most every 30 s; the last list answers up to 10 min while the passages are the same; in
    `AV_TRANSCRIPTION_COLUMN` every record with a restricted locator is withheld, listed or not) → after 5 s
    `503` `restricted-records-not-ready`, member `table`, header `Retry-After: 10`;
  - header `X-Response-Time`: not sent;
  - `relevance` on a column with restricted passages: InnoDB's score → the number of occurrences of
    the searched words in the row's text (the score's idf counts the withheld rows).
- **Unknown passages:** a term no thesaurus table publishes, or an indexation that does not parse →
  every indexed passage of that database is blanked; a failed read → `5xx`, never cached.
- **Exact terms:** a narrower term is not included (as v1); a published term with an empty indexation
  restricts nothing.
- **What the time still tells:** the index lookup of each searched word, before the records are left out. No
  difference beyond noise was measured (100,000 rows: 17 ms hidden or absent, 41-43 ms for `+W +common`;
  eight tapes of 0.9 MB: 1 ms; before, 29 against 0.2 ms for a word and 47 against 2 ms for a phrase).
- **Divergence from v1:** v1 blanks only the last fragment of a record with several, only for one
  term, and searches the raw text. None of the three is copied.
- **Compatibility:** off by default. An operator of v1 with restricted terms must copy them; an
  existing `v2.env` is never rewritten, so the line is added by hand.
- **Gate:** `test/unit/publication_api_v2_restricted_native.test.ts` (real MariaDB: two publications
  that differ only in the hidden words answer every request alike, with a control leg);
  `publication/server_api/v2/tests/restricted-passages.test.ts` (every route and MCP tool
  enumerated), `tests/restricted-blanking.test.ts`, `tests/read-declaration-census.test.ts` (no
  statement past the door, no unguarded condition), `tests/config.test.ts`.
