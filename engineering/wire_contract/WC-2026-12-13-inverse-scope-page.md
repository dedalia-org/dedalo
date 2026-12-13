# WC-2026-12-13-inverse-scope-page — the inverse record-scope boundary, asked of the page; never a ranking oracle

- **Date:** 2026-12-13 (RC deep audit delta — lane C1: RCY-149, RCY-151).
- Amends: WC-2026-12-06-relation-children-content-scope (the boundary is asked of the page).
- Code: `src/core/relations/relation_core.ts` (`currentRecordWithholding`, `RecordWithholding`,
  `scopedPortalPage`, `ExpandPortalOptions.withheldRecords`), `src/core/relations/registry.ts`
  (`RelationEmitContext.withheldRecords` replaces the precomputed `existenceOnlyRecords`),
  `src/core/relations/models/portal.ts`, `src/core/relations/models/relation_children.ts`
  (`withheldChildren`).

CLASS: an inverse expansion whose record-scope boundary is computed over the WHOLE computed set
(weight) and before the view order (oracle). Sites: expandPortal — the one place an inverse page is
ranked, paged and marked; its only boundary supplier today is relation_children (both doors: the
section-read resolver and read.ts `childrenWithholdingOption`). The boundary is ONE function
(`currentRecordWithholding`: scopeRecords — section grant + projects + record ACL), so the next
inverse engine to adopt it (relation_index, RCY-033 — open) cannot re-derive it.

## Shape before → after

| Case | Before | After |
|---|---|---|
| children, no view order | `scopeRecords` over EVERY computed child per emission (ceil(n/200) statements for a page of 10) | asked of the emitted PAGE only — one probe of ≤ limit locators; the marking of that page unchanged |
| children under a client `sqo.view_order` | the withheld children were ranked with the rest — a withheld record's column content decided its position (an order oracle) | the ADMITTED are ranked; the withheld follow in STORED order; `paginated_key` stays the stored index |
| admin / internal read | unscoped | unchanged |

Wire: entries, totals, the `existence_only` record marker — unchanged; only the POSITION of a
withheld child under a view order changes (after the admitted ones).

## Gates

`test/unit/inverse_scope_page_native.test.ts` — the boundary asked of the page only (300
children, page 10 → 10 asked); a view order never hands a withheld record to the ranker; stored
`paginated_key`. Mutants red: scope-all, rank-all (×2). `scope_records_native` §B "relation_children
content" stays green through the moved boundary; mutant `withheldRecords` not forwarded in
expandPortal → its two legs red.
