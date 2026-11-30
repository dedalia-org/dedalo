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
