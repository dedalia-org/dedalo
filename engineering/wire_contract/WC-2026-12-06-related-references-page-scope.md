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
