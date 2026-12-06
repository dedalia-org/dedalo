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
