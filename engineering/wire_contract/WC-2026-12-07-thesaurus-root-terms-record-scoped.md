# WC-2026-12-07-thesaurus-root-terms-record-scoped — the tree-area boot lists only root terms the caller may open

- **Date:** 2026-12-07 (RC deep audit follow-up: a non-admin's area_thesaurus showed a root term
  that could not be opened — `get_node_data` answered `data: null`, the client threw an
  unhandled "API response did not contain a valid result").
- **Decision:** none new — applies the RCX-012 record-scope law (one predicate,
  `security/record_scope.ts` `scopeRecords`) to the one tree door that still skipped it.
- **Shape before (PHP and TS):** `data[0].value[].root_terms` of the area_thesaurus
  `read` (`get_data`) carried every stored root-term locator (`hierarchy45`, or
  `hierarchy59` in the model view) whose SECTION the caller may read. `get_node_data` on such a
  root builds a node only when the RECORD passes the record scope (section grant + projects
  filter + record ACL, `ts_object.ts` `parseChildData`), so a root outside the caller's projects
  was listed and then opened to `data: null`.
- **Shape after (TS):** each root term passes the SAME predicate with the SAME admission (a
  picker's tree-scope targets, as `ts_api` `pickerAdmittedSections`) before it is served
  (`src/core/area/read.ts` `scopeRootTermRecords`, called from `filterHierarchiesByGrant`). A root
  that is no record address (no string `section_tipo`, or a `section_id` that is no safe-integer
  id) is dropped BEFORE the grant split, by the rule `parseChildData` skips it with — counted by
  neither side, so a hierarchy left with only such roots is `droppedByConfig` (AREA_SPEC §5: no
  entry point = configuration), for every principal including root, never an ACL refusal.
  - area_thesaurus: a hierarchy whose addressable roots are ALL out of record scope is STILL
    served, with `root_terms: []`, counted by neither drop counter. It is not refused: the caller
    holds read on its target section, and this entry is the client's only source of the thesaurus
    search panel's sections (`area_thesaurus` `get_sections_selector_data` →
    `render_search` `build_sections_check_boxes`) — dropping it cut search to the in-scope terms
    under an out-of-scope root (RCX-110 withheld ancestors) and turned a picker read into
    `perm.denied`. The renderer already skips a hierarchy with no root. The empty entry says only
    that roots exist which the caller cannot open — a search already shows that (withheld ancestors).
  - area_ontology: UNCHANGED. Only global admins pass its page door (`canAccessOntologyArea`:
    superuser, or a global admin + dd5) and `scopeRecords` leaves global admins unscoped, so a
    record scope there could never drop a root (equivalent mutant, ungateable) — it is not applied.
    Should that door ever admit a non-admin, the scope and its gate land together.
  - Global admins: unscoped inside `scopeRecords`; only the non-address rule applies to them.
- **Client:** `render_area_thesaurus.js` `render_root_term` now catches a refused root (stale or
  racing list): `console.warn` naming the root, its "Loading" placeholder is emptied and removed,
  no unhandled rejection.
- **Reason:** a listed root that cannot be opened is a broken affordance and, for the client, an
  unhandled rejection; the two doors must answer the same question the same way.
- **Gate reconciliation:** `test/unit/thesaurus_root_term_scope_native.test.ts` (zz scratch
  thesaurus `zzrts1`, root 1 in the non-admin's project, root 2 in another: boot lists only root
  1, the all-out-of-scope hierarchy is served with `root_terms: []`, every listed root opens to a
  node; superuser sees both hierarchies, both roots, both open; the prune's counters: all out of
  scope → kept, counted by neither; only non-address roots → `droppedByConfig` for superuser AND
  non-admin; non-address beside an in-scope root → that root kept; non-address beside a
  refused-section root → `refusedByAcl`). Mutants red: the boot's `scopeRootTermRecords` call
  dropped; all-out-of-scope dropped as `refusedByAcl` (2 tests); the address check in
  `filterRootTermsByGrant` reverted to section_tipo-only (3 tests). Client:
  `client/dedalo/test/client/js/test_area_thesaurus_navigate.js` — the REAL `render_root_term`
  with only `ts_object.get_instance` stubbed: build rejects / get_instance rejects → ready
  fulfils, placeholder removed and emptied, one warning; control renders the node. Mutant red:
  the `.catch` removed. `area_hierarchy_pruning` fixture: its non-admin now carries the project of
  its granted root (`test3/1` → `dd153/1`); before, that root was itself out of scope and the
  gate asserted a listed-but-unopenable root. The frozen `area_hierarchy_differential` replays a
  superuser read (unscoped): no fixture change, no re-harvest.
