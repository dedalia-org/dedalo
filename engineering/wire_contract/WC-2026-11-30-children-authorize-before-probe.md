# WC-2026-11-30-children-authorize-before-probe — a children write-through judges each named child before probing it

- **Date:** 2026-11-30 (RC deep audit, RCX-311; W5). Amends the component_relation_children
  write-through (`src/core/relations/children_write.ts` saveRelationChildren).
- **Decision:** DEC-12 (gated: `test/unit/save_parent_link_authz_native.test.ts` leg I — a caller
  without write on the child's section naming a MISSING, an EXISTING and an ANCESTOR record gets
  the same `perm.denied`, nothing written, no TM row; control: the superuser still gets the silent
  no-op and `tree.cycle`. Old body red: the missing child was served).
- **Shape before (TS):** the joining children were probed for existence (a missing one: silent
  no-op, the save answers ok) and ancestry (`tree.cycle`) BEFORE `authorizeRecordAccess` ran on
  them, so three answers (ok / `tree.cycle` / `perm.*`) told an unauthorized caller whether an
  arbitrary record existed and whether it was an ancestor of the host.
- **Shape after (TS):** every newly named child (and every leaving one) is authorized first;
  only an authorized child is probed. An unauthorized caller gets the write door's refusal
  (`perm.denied` / `perm.out_of_scope`) whatever the record's state; an authorized one sees the
  unchanged silent skip and `tree.cycle`.
- **Response shape:** unchanged for authorized callers; an unauthorized caller naming a missing
  record now receives the refusal instead of `ok`.
- **Gate reconciliation:** no fixture holds this write; no fixture change.
