# WC-2026-11-28-write-scope-inverse-frames — the agent/MCP write allowlist bounds the inverse-reference rewrite and the dataframe delete policy

- **Date:** 2026-11-28 (RCD-30 sibling sinks).
- **Decision:** none new — closes the two sinks WC-2026-11-28-write-scope-duplicate-frames listed
  as STILL UNSCOPED. With this entry four doors that write a record the request does not name
  ask the write-section scope (`src/core/security/write_section_scope.ts`), inside the
  caller's transaction: children write-through, duplicate re-mint, inverse-reference rewrite,
  dataframe delete policy (first level). NOT bounded (no decision taken): observer propagation
  (`observers.ts` persistObserverMirrorKeys / persistObserverResaveKeys write derived keys into
  other sections), and the nested post-commit frame cascade (below).
  Code: `src/core/section/record/delete_record.ts removeAllInverseReferences` calls
  `assertSectionInWriteScope(group.ownerSection, …)` per rewritten owner (relation-column holders,
  before its locked read); `src/core/relations/dataframe.ts assertFrameTargetWriteGrant` calls
  `assertSectionInWriteScope(sectionTipo, …)` per target section before the level-2 grant check,
  i.e. before anything is queued on the commit lane.
- **Doors:** `dedalo_delete_record` (owner rewrite + the deleted record's own frames),
  `dedalo_save_component` remove/clear on a dataframe-bearing main or slot, and every caller
  running `deleteSectionRecord` / `deleteSectionData` / a component save inside a scope (stdio
  MCP, HTTP bridge, agent loop, change-plan apply — all through `runTool`).
- **Shape before:** allowlist `[C]`: deleting a C record stripped the locator (relation key, TM
  pair, modified stamps) from a host in excluded section A; answered ok. Allowlist `[A]` (or
  `[A, C]`): removing a framed main item, or deleting the host, emptied the `delete_target` frame
  target in excluded section B after commit; answered ok.
- **Shape after:** both refuse `perm.section_not_writable` (403, `coordinates.section_tipo` = the
  unlisted section) inside the caller's transaction: nothing rewritten, nothing removed, nothing
  queued. A delete whose owner rewrite cascades into an owner's frames needs the frame section
  too. Unset allowlist, all sections listed, the human API: unchanged. A NESTED frame cascade run
  after commit (a wiped target's own `delete_target` frames) that hits the scope is logged as an
  orphan target, the policy's existing post-commit failure posture.
- **Reason:** an allowlist a delete can step around narrows nothing.
- **Gate reconciliation:** no parity fixture covers MCP writes; no re-harvest. Gate:
  `test/unit/mcp_write_scope_inverse_frames_native.test.ts` (scratch TLD `zzwsif`: host A, portal →
  C, `delete_target` slot → B; refusals via runTool and at the sink, unframed owner isolates the
  inverse sink; controls `[A, C]` unframed, `[A, B, C]`, unset).
