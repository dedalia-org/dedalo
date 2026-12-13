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
