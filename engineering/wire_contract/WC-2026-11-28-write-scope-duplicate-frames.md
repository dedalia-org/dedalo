# WC-2026-11-28-write-scope-duplicate-frames — the agent/MCP write allowlist bounds a duplicate's frame-target re-mint

- **Date:** 2026-11-28 (RCD-30 review).
- **Decision:** none new — extends WC-2026-11-28-mcp-write-scope-children to one more door that
  writes a section the request does not name. Code: `src/core/section/record/duplicate_record.ts`
  `assertFrameTargetDuplicable` calls `assertSectionInWriteScope(target.sectionTipo, …)` in the
  re-mint PRE-FLIGHT (every frame target of the record before the first mint, beside the target
  write-grant check).
- **Doors:** `dedalo_duplicate_record` (stdio MCP, HTTP bridge, agent loop, change-plan apply —
  all through `runTool`); any caller running `duplicateSectionRecord` inside a write-section scope.
- **Shape before:** with allowlist `[host]`, duplicating a host whose component_dataframe slot
  frames a record of section F re-minted that target, i.e. inserted a new row in F; answered ok.
- **Shape after:** the duplicate refuses `perm.section_not_writable` (403,
  `coordinates.section_tipo` = F) before anything is minted. `[host, F]`, unset allowlist, the
  human API: unchanged.
- **Scope correction of the parent entry.** Its Decision line reads as if the allowlist now held
  for every record a write discovers; the sinks enforcing it are the children write-through and
  (here) the duplicate re-mint. STILL UNSCOPED, stated so nobody reads the allowlist as total:
  (1) `dedalo_delete_record` → `delete_record.ts removeAllInverseReferences` rewrites the
  relation key, TM and modified stamps of every record in ANY section that points at the deleted
  one; (2) a removal on a dataframe-bearing main (`relations/save.ts removeDataframeDataById` →
  `relations/dataframe.ts applyDataframeDeletePolicy`, `delete_policy: delete_target`, also the
  delete's own `applyOwnFramePolicies`) empties frame targets in their own sections. Both fixes
  are the same one-line sink assert (owner section / target section, pre-write).
- **Reason:** an allowlist a duplicate can step around narrows nothing.
- **Gate reconciliation:** no parity fixture covers MCP writes; no re-harvest. Gate:
  `test/unit/mcp_write_scope_duplicate_frames_native.test.ts` (test6099 host, slot test6744 framing
  a fresh rsc1242 target written through dispatchRqo; `[host]` refused via runTool and at the sink
  with no copy minted; controls `[host, rsc1242]` and unset re-mint).
