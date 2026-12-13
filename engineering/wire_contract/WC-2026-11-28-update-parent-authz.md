# WC-2026-11-28-update-parent-authz — update_parent_data authorizes the new parent and the moved record

- **Date:** 2026-11-28 (RC delta audit RCD-21, S2).
- **Decision:** DEC-12 (gated: `test/unit/ts_update_parent_authz_native.test.ts` on the
  `zzmov` situation — one real thesaurus section with a `component_filter`, two virtuals
  of it, two personas and two projects).
- **Shape before (TS):** `dd_ts_api` `update_parent_data` required level 2 on
  `source.section_tipo` only. `new_parent_section_tipo/_id` were taken verbatim: no grant
  on the new parent's section, no existence check (a never-existed address is exempt from
  the T1-19 locator-target check, which refuses only DELETED targets), and the moved
  RECORD was never asked for the caller's record scope. A project-scoped editor could
  move a term outside their projects, graft a term into a thesaurus they only read, or
  hang it under an address that holds no record (the term vanished from every tree).
- **Shape after (TS):**
  - before the tree transaction: level 2 on `new_parent_section_tipo` (`403 perm.denied`,
    coordinates `{section_tipo: <new parent section>, required_level: 2}`), then the
    moved record through the record write target gate (`security/record_scope.ts`
    `assertRecordWriteTarget`; `403 perm.out_of_scope`, coordinates `{section_tipo,
    section_id, operation: 'update_parent_data'}`; a non-positive id is refused for every
    caller);
  - inside the tree transaction, after the advisory node locks and BEFORE the child row
    lock: the new parent row is taken `FOR KEY SHARE` to COMMIT
    (`lockMatrixRowsForKeyShare`). Absent — never created, deleted (also by a concurrent
    transaction the move waited on), a section with no matrix table, a non-positive id
    or a missing tipo — answers `404 resource.not_found` (coordinates `{section_tipo,
    section_id, new_parent_section_tipo, new_parent_section_id, action}`), nothing
    written. The lock keeps a concurrent delete of the parent from committing before the
    link (its `FOR UPDATE` waits; its inverse search then strips the new link); the order
    (key share before the owner row) is the save door's pre-lock order, deadlock-free
    against that delete.
- **Not gated, deliberately:** the old parent's own record — the move removes the link
  on the child's record (`moveParent` answers `from_not_found` otherwise). Record scope
  on the new parent is not required either: its record is not written; the section grant
  binds where the term may be attached. (The original entry also called the old parent's
  side link-removal only; that was incomplete — see the addendum: its remaining children
  are renumbered, and those writes ARE gated.)
- **Reason:** authorization belongs where the write lands; attaching a term under a node
  changes that node's children, the right its edit form's children component asks.
- **Gate reconciliation:** no parity gate replays `update_parent_data`; no fixture change.
  Client (`ts_object.swap_parent`) unchanged: it already awaits the server and restores the
  tree on a refusal.

## Addendum 2026-11-28 (RCD-21 review)

Three gaps the first fix left, each now refused before anything is written
(`ts_update_parent_authz_native` legs G, H, I; red before each):

- **Sibling renumber is a write on each sibling.** After the move,
  `recalculateSiblingOrders` renumbers the old parent's remaining children on THEIR
  records. It now hands every sibling whose order actually changes to an `authorize`
  callback after the locked reads and before the first write; `update_parent_data` asks
  level 2 on each sibling section (`403 perm.denied`) and each sibling record inside the
  caller's projects (`403 perm.out_of_scope`, coordinates `{section_tipo, section_id,
  operation: 'update_parent_data'}`) — the RCD-20 `save_order` rule for the same order
  writes. One refusal rolls the move back. Siblings whose order does not change are not
  asked (a move of the last child renumbers nobody).
- **The new parent must be a node whose tree renders the term.** Existence alone let a
  global admin hang a term under any record (a user, a project). Refused before the
  transaction unless the new parent's section has a `component_relation_children` whose
  related parent component (`getRelatedParentTipo`) is the term's own parent component
  AND the two sections share a matrix table — exactly what `getChildren` searches, so the
  write and the read cannot disagree. Refusal: `400 relation.insert_refused`, details
  `{constraint: 'off_target', section_tipo: <new parent section>}`. Not the insert door's
  declared-target set: the thesaurus parent component declares `self`, yet cross-virtual
  parents sharing `matrix_hierarchy` (e.g. one thesaurus nested under another's term) are
  rendered by the tree and exist in heritage data. Probed against the suite DB and the app
  dev copy: every stored tree-parent link passes.
- **add_child's parent must exist.** The node a term is born under is taken `FOR KEY
  SHARE` to COMMIT after its advisory lock and BEFORE the birth (`requireLiveParent`, the
  helper the move uses); absent → `404 resource.not_found` (coordinates `{section_tipo,
  section_id, action: 'add_child'}`), no record minted.

## Addendum 2026-12-11 — a named node is judged before it is probed (RCX-311)

The "Not gated, deliberately" paragraph above held for the new parent's WRITE scope and
still does (its record is not written). It left every probe of the node — the render check,
the unlocked cycle walk, the locked existence check — answering a caller who may not SEE the
node, so `resource.not_found` (missing), `tree.cycle` (an ancestor), success (a term born or
moved under it) and, for `save_order`, `resource.conflict` (it has children) told a
project-scoped editor which ids exist outside their projects and how they hang. Now
`ts_api.ts` `requireNamedNodeVisible` judges every node a tree write NAMES without writing —
`add_child`'s parent, `update_parent_data`'s new parent, `save_order`'s parent — with the
record-scope predicate the tree's read doors apply (RCX-012: section read grant, projects
filter, record ACL; global admins unscoped; a non-positive id is no node for anyone)
BEFORE any probe. Refusal: `403 perm.out_of_scope`, coordinates `{section_tipo, section_id,
operation}` — the same for a hidden and a missing node. A global admin keeps
`resource.not_found` / `tree.cycle`. Behaviour change: a project-scoped editor can no longer
hang a term under a node outside their projects (they could not see it in the tree either).
Gates: `ts_update_parent_authz_native` leg J (and leg B's editor answer), the
`authz_door_matrix_native` add_child row (OUT_OF_SCOPE and ADMIN_ID0 → `perm.out_of_scope`).
