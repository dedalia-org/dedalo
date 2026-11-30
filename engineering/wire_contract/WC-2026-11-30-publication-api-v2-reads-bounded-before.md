# WC-2026-11-30-publication-api-v2-reads-bounded-before — Publication API v2: a row read is measured and refused BEFORE it is sent; av-indexation terms match in SQL

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, W7 review of 2b81fe9749..5187eb29d3: #5, #7;
  amends WC-2026-11-30-publication-api-v2-request-bounds).
- **API version:** ships in Publication API **2.2.0** (was 2.1.0; `API_VERSION`, `package.json` and the OpenAPI `info.version` bumped together — W7 review #18, gate `publication/server_api/v2/tests/version-agreement.test.ts`).
- **Decision:** W7 review — "bound the read before it happens"; "do the exact match in SQL".
- **Shape before → after:**
  - **Oversized page (#5).** The 413 of the request-bounds entry came only after the whole result
    set was in the API's memory (`limit=1000` of 500 KB transcriptions: ~500 MB read, then 413).
    → Every row read (`db/pool.ts dbExecute` with a `{ columns }` declaration; a declaration is
    required at every call) is first sent as a result-size PROBE (`db/result-probe.ts`: `COUNT(*)`
    and the summed character length of the read's own projection, over the read's own WHERE /
    ORDER BY / LIMIT). When it would carry the request past its rows or bytes budget the answer is
    the SAME **`413`** `response-too-large`, and the read is never sent. Status, problem type and
    limits unchanged; what changed is that the refused data never leaves the database.
  - **Query budget (#5).** The probe is a statement the database runs and is charged as one: a
    row read now costs **2** of the request's `MAX_QUERIES_PER_REQUEST` (500) statements (the
    limit is unchanged). A `resolve_relations` fan-out reaches its `429` after half as many reads.
  - **`/av-indexation-fragment` `terms` (#7).** Matched app-side over at most 500 coarse LIKE
    candidates read WITH their whole `indexation` cells: a popular term's megabytes counted
    against the 32 MiB budget (a fragment request could answer 413), a match past the 500th
    candidate was dropped silently (no ORDER BY), and a publication writing ids as JSON numbers
    never passed the string-only LIKE. → One statement matches ONE locator on every key
    (section_id, component_tipo, tag_id, section_tipo when given) with JSON_TABLE in MariaDB,
    every key compared as text (numbers and strings alike); only `term_id`/`term` come back,
    ordered by `term_id`, at most 10. A cell that is not a JSON array matches nothing.
- **Compatibility:** none carried. Requires MariaDB ≥ 10.6 (JSON_TABLE); the engine targets 12.
- **Gates:** `publication/server_api/v2/tests/response-bounds.test.ts` *the oversized read is NEVER
  SENT* (the seam receives the probes and records every statement; mutant — probe call removed —
  red); `test/unit/publication_api_v2_result_bounds_native.test.ts` on the suite MariaDB through
  the API's REAL pool: P (probe = the read's exact estimate, multibyte text), B (1 MB budget: 40 ×
  50 000-char page refused 413 with < 20 KB shipped by the server, measured by `Bytes_sent`; 10
  rows served), T (exact one-locator match, numbers and strings, RCX-264 traps, two matches
  ordered after 600 large coarse candidates). Mutants red: probe off, size measured as a constant,
  each key dropped from the match, the JSON-array guard dropped.

## Addendum 2026-11-30 — one projection for the read and its probe (W7 review 2 of 8d128d5a2c^..57c90405ad: #2, #3, #4, #11, #13)

- **Shape before → after:**
  - **`?fields=title,title` (#4).** A repeated field was a duplicate column of the probe's derived
    table (MariaDB errno 1060) → `500`. → Each named field is projected ONCE (first occurrence
    order); the answer is the same as `?fields=title`.
  - **Fulltext search on a table with its own `relevance` column (#11).** Was a `500` (the same
    duplicate column). → Served; the table's own `relevance` column is not projected and the
    MATCH score stands under `relevance` — what a `SELECT *, … AS relevance` row already answered
    when it did not fail (the later value won).
  - **Whole-table reads (records list / record / resolve targets / fulltext).** Built as an
    EXPLICIT column list from the 30 s cached column lookup, never `SELECT *`, so the probe
    measures exactly what is read (#3). A column DROPPED inside that window makes the probe fail
    (errno 1054) before any row is read; the lookup is refreshed and the read rebuilt ONCE
    (served, not a 500). A column ADDED inside the window is answered once the entry expires (at
    most 30 s later) — never read unmeasured.
  - **`/fragments` and `/av-fragments` (#13).** Their `LIMIT 1` record read was declared
    `'bounded'` and never probed (one row can be a 50 MB transcription). → Probed like every row
    read; `/av-fragments` now reads only the transcription (under either published name), the
    media `image` and the video — the answer is unchanged. Each costs one more statement of the
    request's query budget.
  - A row read whose rows carry other columns than its probe measured fails closed (`500`, never
    a silent pass); a declaration repeating a name is refused before anything is sent.
- **Gates:** `test/unit/publication_api_v2_result_bounds_native.test.ts` legs F (fulltext with an
  own `relevance` column), A (AV indexation join, AV fragment, text fragment), R (resolve
  targets), S (column dropped and added inside the TTL), D (repeated field) — each probe paired
  with ITS read through a recording seam on the real pool, rows and size agreeing; package
  `tests/response-bounds.test.ts` (repeated declaration refused unsent, mismatched read fails
  closed, explicit projection, repeated field served); `tests/read-declaration-census.test.ts`
  (every `'bounded'` site enumerated with its reason). Mutants red: own-`relevance` filter
  dropped, the 1054 refresh dropped, field dedupe dropped, each LIMIT 1 read back to `'bounded'`,
  both pool checks dropped.
