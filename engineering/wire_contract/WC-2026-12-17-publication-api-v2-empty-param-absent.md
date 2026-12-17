# WC-2026-12-17-publication-api-v2-empty-param-absent — Publication API v2: an EMPTY request parameter is an ABSENT one, at every door

- **Date:** 2026-12-17 (Phase C re-audit, Z6: RCZ-202 — the RCY-350 empty-value class, which the
  environment already followed, applied to the request doors).
- **Decision:** none new — the RCY-350 rule ("absent or empty = default") extended from the
  environment to the request parameters.
- **Shape before → after** (REST query strings, `/batch` `params`, MCP tool arguments):
  - `?limit=` (also whitespace only, `"limit": ""`): `z.coerce.number()` read '' as `0`, so the
    request was the count-only `limit=0` → `200` with `data: []` and no `Link`. → The parameter is
    dropped before any field schema runs: the default page (`limit` 100, `offset` 0).
  - `?tag_id=` on `/{db}/av-indexation-fragment`: tag `0` → `404` `Tag 0 has no index-in/index-out
    marks`. → absent: the whole transcription (or the `tc_in`/`tc_out` window).
  - Every other parameter, empty: the answer its absence gives — a required one (`q`, `terms`,
    `section_id`) its `400` "is required" instead of a format error; `lang=`, `fields=`,
    `column=`, `resolve_relations=` the default.
  - Unchanged: a real `0` (`?limit=0`) is still count-only; `filter[...]` values are read
    separately (an empty filter value is a value).
- **Reason:** a public website's search form that submits an empty page-size field got a silent
  "no results" for a query that matches rows.
- **Gate reconciliation:** `publication/server_api/v2/tests/empty-params.test.ts` — a census of
  every `BOUNDED_PARAMETERS` name through each door schema ('' and '  ' = absent), the defaults
  restored, and the wire through the HTTP chain, `/batch` and MCP. No parity gate covers v2's
  request parsing; no re-harvest.
