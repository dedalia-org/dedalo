# WC-2026-12-13-related-feed-bounded — the text_area persons feeds are bounded; notes once per record

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-130).
- **Decision:** REMEDIATION §0 rule 2 ("bound weight, not count") on the related-reads family.
- **Shape before:** `get_tags_info` (`ar_type` person) and the text_area EDIT emit
  (`related_sections` + `tags_persons`) read EVERY record referencing the host
  (`buildRelatedSections(…, limit:false)`), each × every relation_list column, with
  no page, no total and no notice. `tags_notes` held one entry per note MARK: N
  copies of one `[note-…]` mark = N scope probes, N record reads, N identical entries.
- **Shape after (TS):**
  - the two persons feeds read at most `DEDALO_SEARCH_CLIENT_MAX_LIMIT` (the READ-4
    client-page ceiling) referencing records; when more exist the response carries one
    `search.page_clamped` notice (`details.requested` "limit absent, offset absent",
    `details.applied` "limit <ceiling>, offset 0"). get_tags_info's persons feed reads
    the referencing LOCATORS only (no relation-list cell it never serves);
  - `buildRelatedSections` / `buildRelationList` refuse a window that is not a positive
    integer (`internal.invariant`) — "all records" cannot be asked of either;
  - `tags_notes` holds ONE entry per note record (first mark wins; the client matches
    notes by `section_id`);
  - the work is weighed on the request budget (WC-2026-12-11-request-weight-budget)
    BEFORE it is done: each distinct note 100 units, each related cell 10 units; past the
    budget the request is refused `request.budget_exceeded` (also on `related_search`).
- **Reason:** a host referenced by thousands of records, or a transcription holding
  80k copies of one note mark, made one request run minutes of DB work per viewer.
  The persons modal / print header show a handful of records; the paged `related_search`
  door lists the rest.
- **Gate reconciliation:** `test/unit/related_feed_bounded_native.test.ts` (isolated,
  ceiling pinned to 3). No parity fixture covers these feeds over more than three
  referencing records or duplicate note marks → no fixture change.

## Addendum 2026-12-13 (self-review) — persons feed weighed; tree inverse probe paged

- **Persons feed** (`tags_persons`, edit emit + `get_tags_info`): weighed in two phases, each
  BEFORE its work — every owner record read 10 units (the host's own, already loaded, is
  free), then every distinct person's label 10 units. Past the budget:
  `request.budget_exceeded`, with none of that phase's reads done. Payload unchanged.
- **Weighed before = nothing done:** the gate now spies the doors (note/owner record reads,
  cell resolutions, person labels) and proves each is entered 0 times when the budget is one
  unit short.
- **Thesaurus tree node** (`get_node_data` / `get_children_data`): a
  `component_relation_related` element's one-hop inverse references (`getReferences`, run per
  node per paint) are the FIRST 100 (`RELATED_REFERENCES_PAGE`) by section_id, no longer every
  referencing record. The EQ/BI icon (presence) is unchanged; a non-icon element over a hub
  carries the first page only.
- **Relation-list grid** (`buildRelationList`, the `relation_list` read through
  `read_facade`): charged like the related cells — records × authorized columns × 10 units
  — after the columns are known (ontology only) and BEFORE the hit prefetch and every cell
  resolution. Past the budget: `request.budget_exceeded`, nothing read.
- **Gate:** `related_feed_bounded_native` B (spied: notes, related cells, relation-list grid, persons) +
  `ts_object_related_inverse_icon_native` 7 (hub of 101 referrers → page of 100, icon shown).

## Addendum 2026-12-17 — the tree probe is not the graph hop (RCZ-013)

The self-review addendum above capped `getReferences` and called the tree node builder its one
caller. It was also the related-graph walk's default IO, so every walk lost the holders past
100 with nothing red: the observer related-mode seed (`getStoredWithReferences`), the
equivalence-target expansion, the export column (`getCalculatedReferences`) and the dd621
`references_total`. Now the walk reads the COMPLETE same-section hop (`readInverseHop`, charged
5 units per query on the request budget; the walk's 50 000-node wall refuses an oversized
class loudly). `getReferences` keeps the first page for the tree icon only.

- **Wire:** tree node payload unchanged. Observer mirrors, exports and `references_total` over
  a hub of more than 100 holders are complete again (the pre-RCY-130 values).
- **Gate:** `related_graph_complete_native` 1–2 (a 121-holder dd467 / dd621 hub: seed, export
  and closure total read every holder; the tree probe one page). Mutant: the walk's IO =
  `getReferences` → red.
