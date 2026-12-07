# WC-2026-12-07-publication-api-v2-resolve-keeps-order — Publication API v2: resolved relations keep the stored order

- **Date:** 2026-12-07 (TODO-107; live report on `web_maternidades_robadas`, `casos/6.eventos`).
- **Decision:** `resolve_relations` rebuilds each resolved cell by walking the cell's own ids and
  emitting the fetched rows that match (`publication/server_api/v2/src/services/resolve.service.ts`
  `resolveCells`). The read is batched: one column across every row of the page, in `IN()` reads of
  at most `MAX_RESOLVE_ROWS` distinct ids each (the per-statement width is unchanged).
- **Shape before → after** (`resolve_relations` incl. dotted nested keys and `auto` links; REST and MCP):
  - **order**: database order (effectively `section_id` ascending) → the stored order of the cell.
  - **without `lang`**: every variant of an id sits at that id's position (fetch order within it).
  - **duplicate id** (`5`, `"5"`, `{section_id:5}`): resolved once, at its FIRST position — as before
    (the statement already bound each id once), now explicit and gated.
  - **missing id**: absent, the rest in order — as before.
  - **text match key** (`table.column`): a row meets its id exactly, else case/accent/trailing-space
    folded (MariaDB's default collations) — so a row `IN()` returned spelled differently is placed,
    not dropped. Within one cell a row appears once even when two ids are collation-equal.
- **Result budget (RCX-115/118):** unchanged in meaning — it bounds what the response CARRIES. A
  read charges each fetched row once; a row placed under several cells is charged again per extra
  copy at its deep weight (its resolved children included), so a page of cells naming the same ids
  still answers `413` past the row/byte limits, exactly as when each cell read its own rows.
- **Unchanged:** `resolve_inverse_relations` (already one read per locator, in locator order);
  a cell that is not a relation stays raw; a failing read leaves the column raw (now for the whole
  column on the page — one table, one projection, failing alike).
- **Compatibility:** none carried; a client that re-sorted by `section_id` keeps working.
- **Gate:** `publication/server_api/v2/tests/resolve-order.test.ts` (non-ascending repro, duplicate +
  missing ids, multi-language without `lang`, nested order, one read per column, chunked batch);
  `tests/resolve-ids.test.ts` (one batched bind; collation-folded and binary text keys) and
  `tests/response-bounds.test.ts` (copies charged: shared ids still `413`, never over-charged). No parity gate covers v2; no fixture re-harvest.

## Addendum 2026-12-07 — a failing read no longer leaves the column raw (TODO-109)

The **Unchanged** clause "a failing read leaves the column raw" is superseded by
`WC-2026-12-07-publication-api-v2-resolve-failures-propagate`: a read that fails on an existing
table fails the request (`500` `relation-resolution-failed`); a target table the caller named
that does not exist is a `400`; an `auto` link to an unpublished table resolves to `[]`.
