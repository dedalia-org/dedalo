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
    (10,000 referencing locators); past it the record is REFUSED `export.inverse_too_large`
    {limit, section_id} before any backlink row is read (never a cut cell).
- **Gate reconciliation:** no parity fixture holds a record with more than 500 backlinks; no
  fixture change.
- **OPEN:** the hub page's owner ordering still reads the hub's index rows (no index serves
  (target, section_id) order — measured 1.5 s on a 1.1M-locator target against 2 × 3.6 s before).
  A `matrix_relation_index (target_section_tipo, target_section_id, section_id, section_tipo)`
  index would make it a LIMITed index scan — a schema decision, proposed, not taken.

## Addendum 2026-12-13 (2) — own refusal code, race-free read (RCY-158 review fold)

- The export refusal now has its OWN code, `export.inverse_too_large` {limit, section_id}
  (label `error_export_inverse_too_large`): `export.record_too_large` is the operator's
  per-record CHARACTER bound (DEDALO_EXPORT_RECORD_MAX_CHARS), and its label told the user to
  ask for a setting that does not govern this — the 10,000 here counts LOCATORS and is an engine
  constant.
- The whole-set read takes CEILING + 1 rows and refuses past CEILING: a locator written between
  the probe and the read can no longer be silently cut.
- Gate legs (`inverse_hub_bounded_native`): X asserts the new code; X2 (probe passes, read
  returns CEILING + 1) refuses; L2 (under the cap, clamped) ends with the exact `… (N)`.
- OPEN, owner decision: the refusal aborts the whole export run on one hub record (never a cut
  cell); a per-cell marker instead is a format decision.

## Addendum 2026-12-13 (3) — owner rulings: abort and name the record; the index is C4's

- **Abort, name the record** (owner): the whole export is still refused. The refusal now names
  what the user needs in order to narrow the export: `export.inverse_too_large` {limit,
  section_id, **section**, **field**}. `section` is the record's section label and `field` is
  the component_inverse's label, both in the interface language (`termByTipo`). The
  coordinates add `component_tipo` (log only). `resolveInverseEntries` now takes the
  component's tipo (the export grid cell and the atoms walk pass the column's own). Label
  `error_export_inverse_too_large` (master + 17 catalogs) names the section, the id and the
  field. Docs: `component_inverse.md`, `exporting_data.md` (what a backlinks column contains).
  Gate `inverse_hub_bounded_native` X asserts the four details, X2 the field. Mutants red:
  details unnamed (2), field labelled from the section (2). The previous addendum's OPEN
  (abort vs a marker) is closed.
- **Online index** (owner): the `matrix_relation_index (target_section_tipo, target_section_id,
  section_id, section_tipo)` index of the OPEN above is ADOPTED. C4 builds it in the 7.0.0
  migration set (`CREATE INDEX CONCURRENTLY`, next to E9). This entry takes no schema change.

## Addendum 2026-12-17 — the FORWARD relation_list cell clamped the same way (RCZ-018)

- **Gate:** `test/unit/relation_forward_cell_bounded_native.test.ts` (a portal of CEILING + 5
  locators: 1 the flat cell is 500 target parts + `… (505)`; 2 the cell is weighed 500 ×
  `RELATED_CELL_UNITS` on the request budget before any target resolves — one unit short refused
  `request.budget_exceeded`, exact served; 3 `targetCeiling: false` keeps every target). Mutants:
  window removed (1, 2 red), charge removed (2 red).
- **Shape before (TS):** a relation_list column over a FORWARD relation (portal, autocomplete,
  computed relation_index) resolved EVERY stored locator of the cell — each a cell resolution at
  the target — unweighed; one record holding thousands of locators made one list row as heavy as
  the whole install.
- **Shape after (TS):** the same law as the inverse cell — the first 500 targets, then ONE
  closing part `… (N)` (exact count of the stored locators) or `… (N+)` when the source is the
  computed relation index (read at CEILING + 1, a lower bound). Under the cap, byte-identical.
  The export readers (atoms walk) pass `targetCeiling: false`: an export cell is the data, never
  a cut cell.
- **Gate reconciliation:** no parity fixture holds a cell with more than 500 locators; no fixture
  change.

## Addendum 2026-12-17 — the component_relation_index readers bounded the same way (RCZ-110)

- **Gate:** `test/unit/relation_index_hub_bounded_native.test.ts` (scratch hub `zzrih`, 30
  owners in two sections, the `ownerCap` seam): W the window at an offset is the page in the
  breakdown order, total a flagged lower bound, pointing sections exact, no statement wider than
  offset + page, no owner count; N narrowed to one owner section (the hub test narrowed too);
  U under the cap exact; R `readRelationIndexData` of a hub page reads a page and counts nothing.
  Census `inverse_read_bound_census`: a breakdown read with only a `limit` is NO LONGER `bounded`
  (a hub refusal must precede it); the two hub-bounded doors are censused. Mutants: readers back
  on the plain breakdown + count (R), hub branch removed (W, N, R), hub offset dropped (W, R),
  hub section narrowing dropped (N).
- **Shape before (TS):** the index item of a thesaurus term (edit emission, own-config emission,
  the get_data page door, the context seed probe, the host-gate section list) read its page
  through the plain breakdown and then COUNTED every owner grouped by section. Past the owner cap
  both took the above-cap statements over every owner row of the hub — every paint, every page
  turn.
- **Shape after (TS):** one door, `search_related.findInverseReferenceWindowBounded` (page at an
  offset, narrowed to the index's target sections; owner total; pointing sections). Under the cap:
  byte-identical (same page, exact owner total, same section set). Above it: the page's owners
  come from the index alone; `pagination.total` is the cap (or offset + page when that is larger) —
  a LOWER bound, not flagged on the wire (the client paginator shows that many; no `N+`). The
  pointing-section set stays exact (distinct owner sections of the index rows).
- **OPEN:** a wire flag for the index paginator's lower bound (`total_is_lower_bound`, client
  `N+`) — not added here; the hub owner ordering still reads the hub's index rows (the adopted
  index above serves it).
- **Gate reconciliation:** no parity fixture holds an index over 10,000 owners; no fixture change.

## Addendum 2026-12-17 — review-diff fold of RCZ-018 / RCZ-110

- **The forward-cell window is OPT-IN (supersedes "every interactive reader" as the default).**
  `CellValueResolveOptions.targetCeiling` now defaults to `false` (every target): a value that
  may be WRITTEN — a diffusion term label (`getTermByLocator`), an export cell, any reader that
  never opted in — is the data, never `… (N)`. The relation_list panel rows, Referencias
  (`related_sections.ts`) and related labels (`related.ts labelOfReference`) pass
  `INTERACTIVE_TARGET_CEILING` (= 500); their wire is unchanged. Under the RCZ-018 default the
  window had also cut published term labels composed of a relation over 500 targets. OPEN
  (tree lane): interactive term labels (`ts_object/term_resolver.ts cellOptsOf`) do not yet
  thread the window, so they resolve every target. Gate `relation_forward_cell_bounded_native`
  legs 3 (no opt-in = every target), 4 (the panel shows the window), 5 (export walk outcome).
  Mutants: default back to the window → 3; the panel's opt-in dropped → 4.
- **A hub index total never strands a page (supersedes "pagination.total is the cap").** The hub
  branch counts DISTINCT owners up to cap + 1 (index only): at or under the cap the total is
  EXACT (a hub of few owners holding many locators each), above it a lower bound =
  max(cap, offset + page shown, + 1 while the page came back full) — so the vanilla paginator,
  which stops at `total`, always offers the page after a full one and walks every owner past the
  cap. Still not flagged on the wire (OPEN as above). Both hub-bounded doors clamp their page to
  [1, cap] (`hubWindowLimit`). Gate `relation_index_hub_bounded_native` legs P (a paginator
  walks all 30 owners past a cap of 8) and O (3 owners × 4 locators under a locator cap of 11 →
  exact 3). Mutants: lookahead dropped → W, P, R; owner count dropped → O.
- **Pass 2 (same day).** The hub page reads ONE lookahead row: the `+ 1` rides only while a
  next page exists, so the total settles EXACTLY on the last page and the paginator never
  asks a page past the end (an empty page there carried no pagination to settle it). Gate leg
  P asserts no empty page and the settled total. The forward-cell opt-ins of Referencias
  (`related_sections.ts cellEntry`) and related labels (`related.ts labelOfReference`) are
  gated (legs 4b, 4c; mutants: each opt-in dropped → red).
- **Pass 3 (same day).** The emission graph memo (`related.ts memoizedGraphIO`) forwards the
  walk's `wall` and keys by it — it had dropped it, so every emission walk of a
  MULTIDIRECTIONAL related read a hub hop unbounded. Gate: `related_closure_bounds_native`
  drives both real IO doors under a spy on the DB read (walled read = wall + 1, bidirectional
  = complete). Mutants: wall not forwarded / not in the key → red.
  A page derived from a known class (`memberPage` → `rootOnlyStoredKeys`) reads its root hop
  walled too — the memo entry the walk left, no second read (pass 4; gate: the same file's
  known-class leg, mutant: the wall dropped there → red).
- **Owner ruling 2026-12-18.** A BIDIRECTIONAL hop is never refused by count (inverse relations
  stay complete) and is charged by WEIGHT: `readInverseHop` charges its rows at the reach weight
  (`related.inverse_rows`, ceil(rows / RELATED_REACH_NODES_PER_UNIT)), so a hub hop the request
  cannot afford answers `request.budget_exceeded`. Gate: `related_closure_bounds_native` (a hop
  past the node wall: complete, spent difference = the row weight, a small budget refused);
  mutant: the row charge skipped for complete hops → red.
- **2026-12-22: no offset ceiling (Phase C2 re-audit, G1-R1-relations-resolvers-1).** SEC7-024
  (56c1c11e8d, fa8cf91be3) answered an offset past the owner cap (10 000) with an empty window,
  while `pagination.total` went on offering the page: the indexations past it could not be
  reached. The hub page now skips INSIDE the index (a running count over the owners), so at most a
  page of owners reaches the process whatever the offset, and every offset is served. A
  negative, fractional or unsafe offset is still refused at the door. A page past the end reports
  the cap, never the offset, as its lower bound. Gate `relation_index_hub_bounded_native` legs W,
  D, M, P, G.

## Addendum 2026-12-23 — the index total counts LOCATORS (RDA-037; supersedes every "owner total" above)

- **Before:** `findInverseReferenceWindowBounded` paged locators and reported owners. A term cited by
  12 tags of one interview: 10 entries, `pagination.total: 1`, no paginator, two citations nobody
  could reach. Contradicted WC-2026-11-11-relation-index-related-list-context (the total carries
  every pointing locator, readable or not).
- **After:** the total is in locators in both branches. Under the owner cap: the page's end when it
  came back short, else `countInverseReferenceLocators`. Above it: the count the page's own index
  statement already makes, so the hub total is EXACT and no longer grows while paging; only a page
  past the end, with no row to carry it, reports the cap as a lower bound. `sections` stay the
  distinct owner sections. This closes the OPEN of a wire flag for the paginator's lower bound.
- **Gate:** `relation_index_hub_bounded_native` O (3 owners × 4 locators, both branches, four page
  sizes: a paginator that stops at the total sees all 12), O2 (the item), W, N, P, R. Red on the
  previous search_related.ts.
- **Gate reconciliation:** no frozen fixture holds an index with two locators of one owner past a page.
