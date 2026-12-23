# WC-2026-12-06-relation-children-content-scope — computed children keep every entry; content only for children in the viewer's scope

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-274).
- Code: `src/core/relations/models/relation_children.ts` (`withheldChildren`),
  `src/core/section/read.ts` (`childrenWithholdingOption`, direct get_data door),
  `src/core/relations/relation_core.ts` (`existenceOnlyRecords`, `existenceRecordKey`,
  `isExistenceOnly`), `src/core/relations/registry.ts`, `src/core/relations/models/portal.ts`,
  `src/core/relations/models/relation_index.ts` (`withholdUnreadableSections`, shared with the
  index's D9 rule; `emittedIndexNode` exported).

## Shape before → after

| Door | Before | After |
|---|---|---|
| section read (relation_children resolver) and direct `get_data` of a `component_relation_children` | every computed child expanded its child ddos (term, labels, nested portals) whatever the viewer's grant or projects | every child stays an entry and counts in `pagination.total` (owner rule: inverse relations always complete). A child `scopeRecords` does not admit (section grant + projects + record ACL) expands NO child cell; a child in a section the viewer cannot read also marks that section `existence_only` in the node's sqo (the index's D9 cell). Global admins and internal reads unchanged |

## Gates

`test/unit/scope_records_native.test.ts` §B "relation_children content (RCX-274)": persona vs
root, children in project / out of project / in the unreadable section, both doors (direct
get_data, section edit read). Mutants red: children-door-getdata, children-door-resolver,
children-records.

## Addendum 2026-12-06 — the CLIENT half (review fold, S2)

A withheld child in a section the viewer CAN read had no client marker: its section's sqo item
is not `existence_only`, so the client drew a cell-less row with an open-record pencil whose
read is refused. Now the RECORD carries its own marker:

| Where | After |
|---|---|
| server — the portal item's `entries` (relation_core.ts `markedExistenceEntries`, both doors) | a locator whose RECORD is withheld (`existenceOnlyRecords`) carries `existence_only: true` on itself; the expansion loop keeps the unmarked page. A whole unreadable SECTION keeps the sqo marker (D9) — its entries are marked too, being withheld records |
| client — `render_edit_component_portal.js` `unreadable_target(self, tipo, locator)`, `render_target_existence(…, locator)`, `has_unreadable_target` (reads `self.data.entries`), `render_column_id`; `view_line_edit_portal.js` `render_column_id`; `component_portal.js` `edit_record_handler` | a marked locator renders the existence cell (section label + section_id) and NO opener, exactly as a marked section; `edit_record_handler` refuses it as a backstop. Readable siblings unchanged |

Gates: `scope_records_native` §B — the marked entries are exactly the withheld records at both
doors, and the node sqo marks the unreadable section only (root: neither);
`client/dedalo/test/client/js/test_portal_target_access.js` "a withheld RECORD (locator marker,
readable section)" — existence cell, no opener in both views, the existence column, the handler
backstop. Mutants red: entry-marker (server), client-pencil.

## Addendum 2026-12-23 — the export

A `component_relation_children` column exports a withheld child as its address
(`<section name> <section_id>`), the same line the edit form shows
(`WC-2026-11-09-export-frontier-fanout`, addendum 2026-12-23). Gate:
`tool_export_inverse_native`.
