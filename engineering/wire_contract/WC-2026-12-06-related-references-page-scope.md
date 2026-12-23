# WC-2026-12-06-related-references-page-scope — `references`: complete pointers, scoped labels, one page

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-020, RCX-125).
- Code: `src/core/relations/related.ts` `getCalculatedReferencesPage`, `labelPage`;
  `src/core/relations/models/relation_related.ts` `attachReferences`.

## Shape before

`item.references` labelled every inverse (dd467) / closure (dd621) record with no principal,
no record scope and no column grant, unpaged per row; the closure was recomputed per list row.

## Shape after

- Every reference's locator is served (inverse relations always complete); its `label` only
  when the caller's record scope admits that record, built from the show columns the caller
  may read there — otherwise `label: null`.
- At most `RELATED_REFERENCES_PAGE` (100) references per item; when more exist the item
  carries `references_total` (the full count). Per-emission graph + label memos.

## Gates

`test/unit/scope_records_native.test.ts` (B. relation_related references: both pointers and
total 2 for the persona, label only on the in-scope referrer; root labels both). Mutant
(label scope dropped) red.

## Addendum 2026-12-13 — one walk per class (RCY-031)

The "per-emission graph memo" above cached only the IO: the closure WALK still ran once per
list row (N rows over a class of C nodes = O(N·C) on the request thread). Now a per-emission
CLASS memo (`closurePage`, `RelatedClassMemo`) walks each dd621 equivalence class once; a later
member's page is derived from the class (minus itself and its root-only stored targets), so a
list read is O(N + C). The walk itself is linear in frames (one shared DFS output; the c=a loop
visits only the frame's own inverse hits).

- **Wire:** `references` set and `references_total` unchanged. ORDER: the first row of a class
  (and every single-record read) keeps its own walk order; a later row of the same class takes
  the class's expansion order.
- **Gate:** `test/unit/related_class_memo_native.test.ts` (A: raw IO O(N + C); B: derived =
  alone, first member byte-identical; C: chain one frame per node). Mutants: memo ignored (A),
  root-only targets not skipped (A+B), inverse hits not subtracted (B), old c=a slice loop (C).

## Addendum 2026-12-13 — the client reads the page contract (RCY-148)

The wire above shipped server-side only: the client never read `references_total` and drew a
`label: null` reference as a blank row whose button opened a record the viewer may not read.
`render_references` (client `render_edit_component_portal.js`) now ends a clamped page with
`li.references_total` ("N of TOTAL") and renders a `label: null` reference as the existence
cell (section name + section_id, `render_target_existence`) with no opener.

- **Wire:** unchanged (client-side reading only).
- **Gate:** client `test_component_relation_related.js` — *REFERENCES PAGE (RCY-148)*: withheld
  reference has no opener + existence cell; clamped page says "N of TOTAL"; `render_list_after`
  passes the total through; control (complete page) no total.

## Addendum 2026-12-13 (3) — order-free root, symmetric classes only (RCY-031 review fold)

- **Semantic change (multidirectional):** a root's own stored targets are now NEVER returned as
  its references (all marked before any is expanded). Before, a stored target reached first
  through a sibling target's subtree came back or not depending on the stored ORDER (root
  stores [2, 3], 3 stores 2: `[3]` or `[2]`). A stored target that is also an inverse hit of the
  root is still returned (as an inverse hit). Totals shrink by those order accidents only.
- **Class memo:** reused only when every member is the root's section + component — the inverse
  hop is section-bound, so a class spanning sections is one-way (zzA/1 → zzB/9 → zzA/3) and is
  walked per root, never derived. The "set and total unchanged" claim above now holds.
- **Gate:** `related_class_memo_native` D (both stored orders, derived = alone) and E (cross-
  section class not reused). Mutants red: no pre-mark (D), guard dropped (E).

## Addendum 2026-12-17 — strongly connected classes, a reach memo, weighed labels (RCZ-021, RCZ-014)

- **The "list read is O(N + C)" claim above held only for single-section classes.** A dd621
  class that spans sections (hierarchy94 'Equivalent terms' over every toponymy) was walked in
  full per row. Now (`closurePage`):
  - the class memo remembers a walk's class under every member of the ROOT'S STRONGLY
    CONNECTED COMPONENT (the members its own walk reaches exactly), not "same section";
  - a per-emission REACH memo (`RelatedReachMemo`) keeps every expanded node's adjacency: a
    later root already in it derives its class in memory, and a walk that reaches such a node
    splices its remembered reach instead of expanding it. Each node is queried once per
    emission: O(N + C) for N rows over a class of C, whatever its sections.
- **Wire:** `references` SET and `references_total` unchanged (exact). ORDER: a root walked
  before any other row of the emission keeps its walk order; a derived or spliced row takes
  the memo's order.
- **Weight (RCZ-014):** each item's references are on the request budget before the work —
  each graph query (inverse hop, stored read, page query, count, scope probe) 5 units
  (`RELATED_HOP_UNITS`), in-memory reach work 1 unit per 64 nodes, and every label cell this
  emission has not resolved yet 10 units (`RELATED_CELL_UNITS`, the relation_list law), charged
  before the first label. Past the budget: `request.budget_exceeded`, no label resolved.
- **Gates:** `related_class_memo_native` F (one-way into a cross-section ring: raw IO O(N + C),
  totals exact; mutant: no splice), G (strongly connected cross-section class remembered for
  every member; mutant: root class = root alone); E still reds when the root class is every
  member. `related_graph_complete_native` 3 (one unit short → refused, 0 labels; mutant: no
  label charge).

## Addendum 2026-12-23 — what the class memo holds (RDA-016)

A class is kept for the emission only when at least half of its members share it. A row pointing one
way into a class of C terms has a class of its own that no other row can read; N such rows held N
copies of C. The reach graph derives it again with no query. SET, total and order rules unchanged.
Gate: `related_class_memo_native` H (members held O(N + C)); mutant: every class kept → red.
