# WC-2026-11-30-inverse-emit-ceiling — component_inverse emits at most 500 backlinks per read

- **Date:** 2026-11-30 (RC deep audit, RCX-045; W5).
- **Decision:** DEC-12 (gated: `test/unit/component_inverse_emit_ceiling_native.test.ts` — C a
  target with CEILING + 7 backlinks emits CEILING entries + `entries_total`, U control: a quiet
  target unchanged; mutants: ceiling ignored, total dropped).
- **Shape before (TS):** the component_inverse emit hook (dd1596, the section-info Relations field
  on every real section) read EVERY referencing locator of the row's record — no LIMIT — then
  copied each twice. A record every record points at (a project, a term, a mint) put the whole
  install's locators into one edit response.
- **Shape after (TS):** the hook reads the first `INVERSE_EMIT_CEILING` (500) + 1 backlinks
  (section_id order), emits at most 500 (scoped per requester as before), and when the scan was
  clamped adds `entries_total` = every referencing locator (`countInverseReferenceLocators`, never
  principal-scoped). The client edit view shows "Total: N" under the list; the paginated Relations
  panel (get_relation_list) walks the rest. The unbounded `resolveInverseEntries` stays for the
  export and relation-list readers.
- **Response shape:** additive — `entries_total` (int) on the dd1596 data item ONLY when clamped;
  an unclamped item is byte-identical.
- **Gate reconciliation:** no parity fixture holds a record with more than 500 backlinks; no
  fixture change.

## Addendum 2026-12-13 — a hub's total is a lower bound; every reader bounded (RCY-158)

- **Gate:** `test/unit/inverse_hub_bounded_native.test.ts` (H hub page under the query tap: no
  statement carries more than the page, no breakdown count; U under-cap control; E emission flag;
  L flat cell; X export refusal; mutants recorded in its header).
- **Shape before (TS):** the bounded read and its `entries_total` count both took the breakdown's
  above-cap fallback on a hub (owners > 10,000: a jsonb walk over every owner row, twice per
  reload); the relation_list inverse cell and the two export readers (dedalo_raw grid,
  atoms) read the WHOLE backlink set (`resolveInverseEntries`, no limit).
- **Shape after (TS):** one bounded source, `findInverseReferenceLocatorsBounded`
  (search_related.ts). An index probe (stops at cap + 1) decides: at or under the cap, the page +
  the exact count as before; above it, the page's owners come from the index (distinct owners in
  (section_id, section_tipo) order, LIMIT page) carried into the per-table arms, and the total is
  the cap, flagged a LOWER bound.
  - **dd1596 item:** additive — `entries_total_capped: true` beside `entries_total` when the total
    is a lower bound (a hub); the client shows "Total: N+". Absent otherwise (byte-identical).
  - **relation_list inverse cell (flat value):** clamped like the emission: the first 500 owner
    ids, then ONE closing part `… (N)` (exact total) or `… (N+)` (hub); unclamped cells
    byte-identical.
  - **export (dedalo_raw grid cell, atoms walk):** whole set kept up to `INVERSE_EXPORT_CEILING`
    (10,000 referencing locators); past it the record is REFUSED `export.record_too_large`
    {limit, section_id} before any backlink row is read (never a cut cell).
- **Gate reconciliation:** no parity fixture holds a record with more than 500 backlinks; no
  fixture change.
- **OPEN:** the hub page's owner ordering still reads the hub's index rows (no index serves
  (target, section_id) order — measured 1.5 s on a 1.1M-locator target against 2 × 3.6 s before).
  A `matrix_relation_index (target_section_tipo, target_section_id, section_id, section_tipo)`
  index would make it a LIMITed index scan — a schema decision, proposed, not taken.
