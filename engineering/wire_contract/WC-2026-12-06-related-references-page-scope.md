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
