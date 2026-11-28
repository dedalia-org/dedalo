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
- **Not gated, deliberately:** the old parent. The move only removes a link the child
  already holds, on the child's record (`moveParent` answers `from_not_found`
  otherwise). Record scope on the new parent is not required either: its record is not
  written; the section grant binds where the term may be attached.
- **Reason:** authorization belongs where the write lands; attaching a term under a node
  changes that node's children, the right its edit form's children component asks.
- **Gate reconciliation:** no parity gate replays `update_parent_data`; no fixture change.
  Client (`ts_object.swap_parent`) unchanged: it already awaits the server and restores the
  tree on a refusal.
