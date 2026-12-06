# WC-2026-12-05-search-references-leaf — the `references` SQO filter leaf; relation_list's "open related records" pins its window by it

- **Date:** 2026-12-05 (RC deep audit, review S2 of lane W3's slices — `audits/2026-11-29_rc_deep/followups/w3_slices_review_712d168dc7_e74fb9889a.md` §1).
- **Decision:** DEC-12 (gated: `test/unit/search_references_leaf_native.test.ts`, the client suite
  `client/dedalo/test/client/js/test_relation_list_open_related.js`, case E of
  `test/unit/client_open_window_guard.test.ts`).
- **Shape before (TS):**
  - The relation_list header click ("open the related records of this section") ran
    `relation_list.get_related_records`: a completeness read of `get_relation_list` for that
    section — EVERY page at the client ceiling — only to collect the ids, then
    `open_records_in_window` pinned the window with ONE leaf
    `{ q: ["<id>,<id>,…"], path: [{ component_tipo: "section_id", model: "component_section_id" }] }`.
    The request grew with the number of referencing records; for a heavily cited record
    (≈ 9.4k six-digit ids) the CSV passed the 64 KiB search-value bound
    (WC-2026-12-05-search-value-bounds) → HTTP 400 `request.invalid_rqo` (`search.invalid_sqo`
    at the sanitize walk): the window did not open, for exactly the records where it matters.
  - No filter form for "the records that link TO X" (only its forward twin `referenced_by`,
    WC-2026-10-30-search-referenced-by-leaf).
- **Shape after (TS):**
  - **Leaf** (any position inside `sqo.filter` `$and`/`$or`, also inside a `referenced_by`
    source's filter; the leaf object holds EXACTLY one key):

    ```json
    { "references": {
        "locators": [ { "section_tipo": "test3", "section_id": 1 } ],
        "op": "OR"
    } }
    ```

    Meaning, inside T's SQO filter: the T rows that HOLD a locator pointing at any of the
    targets — exactly the owner question of the relation_list panel (`get_relation_list`,
    `mode: related` + `filter_by_locators`) with the owning sections narrowed to T.
  - **Strict schema** (`concepts/sqo.ts referencesBodySchema` / `referencesTargetSchema`, no
    passthrough): `locators` 1..`CLIENT_MAX_LOCATOR_PINS` (1000) — one more is REFUSED, never
    truncated (unlike the `filter_by_locators` clamp: a dropped target narrows the window in
    silence); each locator EXACTLY `{ section_tipo, section_id }`, the id an integer ≥ 0 (JSON
    number or decimal string ≤ 10 digits); `op` only `"OR"`. Deliberately narrower than the
    planned shape (`from_component_tipo?`, `type?`): those are narrowings the panel cannot
    ask, each a different question with its own disclosure analysis, and no producer sends
    them — refused, not ignored. Validated at `sanitizeClientSqo` / the relation_targets source
    gate (`assertReferencesTree`) and again at conform (server-built SQOs).
  - **Compiled shape (ONE derivation):**
    `((t.section_tipo, t.section_id) IN (SELECT r.section_tipo, r.section_id FROM
    matrix_relation_index r WHERE (<locator clauses>) AND r.section_tipo IN (<T's sections>)
    GROUP BY r.section_tipo, r.section_id)) IS TRUE` — the SELECT is
    `search_related.ts inverseReferencesOwnerSql`, the same function the panel's page, count and
    past-the-page probe build their question from (values as named tokens `_RFn<i>_`), so the
    window's rows are the panel's rows by construction. ANDed into T's own scoped search: T's
    read gate, record ACL, pagination and `full_count` are the outer assembler's. The index
    must cover every relation-capable table (`requireInverseReferenceIndex`, the panel's own
    loud requirement).
  - **Disclosure = the panel's.** Read ≥ 1 on every target's section, else `perm.denied` (the
    panel's host gate, `readableRelationListHost`); owners are T rows under T's read gate and the
    assembler's per-record predicate (the panel's `rowScopeFor`: owner-section grant +
    `buildRowsInScopeSql`). No component key on either side: the panel lists an owner whatever
    component stores the locator, and so does the leaf.
  - **Not budgeted** like `referenced_by` (no `carriesReferencedBy`): no source-set expansion,
    one probe of the index's target columns bounded by X's edge count — the statement the
    panel already runs unbudgeted.
  - **Time Machine:** refused with `engine.uncovered_scope` anywhere in a TM read's filter
    (`assertNoTmReferencedBy` / `conformTmFilter`), as `referenced_by` is: the index names live
    records, not log snapshots; pathless the leaf would widen the list.
  - **Client:** the relation_list header click calls
    `relation_list.open_related_records(section_tipo, target_window)` →
    `open_filtered_window({ filter: build_related_records_filter(host) })`
    (`client/dedalo/core/relation_list/js/related_records_filter.js`) = `{ $and: [ { references:
    { locators: [ { section_tipo: host.section_tipo, section_id: host.section_id } ] } } ] }` —
    the locator the panel's own `sqo.filter_by_locators` sends. The request is the same size
    whatever the related set. `get_related_records` and `util.js open_records_in_window` (its
    only caller) are REMOVED. Window reuse (null → recycled, ALT → a fresh target) and the
    refused-popup `false` are unchanged. `search_utils.is_filter_empty` counts the leaf as an
    active clause.
  - **Typed refusals** (pre-registered codes, no registry change): `request.invalid_options`
    (400, malformed leaf, a key beside `references`, an unknown key, a narrowing key, a non-integer
    id, no locator, `op: AND`, more than 1000 locators); `perm.denied` (403, no read on a target's
    section); `engine.uncovered_scope` (503, TM read); the index-coverage refusal of
    `requireRelationIndex`.
- **Reason:** the window must be pinned by a bounded SERVER-SIDE reference to "the records of S
  that link to X", never by an id list: the list grew without bound and the search-value cap
  (which stays) refused it.
- **Gate reconciliation:** TS-only; additive (a new filter form) plus a client flow change. No
  parity fixture records the header click's id read or a `references` leaf; no re-harvest. Gate
  legs: the client's filter is constant while the related set grows (N → N+K owners built at
  runtime), and the window read over it (every page + full_count) equals the panel's
  `get_relation_list` read row for row at both sizes, for a second referencing section and for a
  distractor target; the dummy-build + plain-read session inheritance shows the same set;
  validation refusals; a project-scoped editor's and a global admin's window each equal their own
  panel; no target-section read → `perm.denied`.
