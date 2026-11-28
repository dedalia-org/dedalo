# WC-2026-11-28-mcp-write-scope-children — the agent/MCP write allowlist bounds every child record a children save touches

- **Date:** 2026-11-28 (RC delta audit RCD-30).
- **Decision:** none new — enforces the documented meaning of `DEDALO_MCP_WRITE_SECTIONS` /
  `DEDALO_AGENT_WRITE_SECTIONS` ("the sections the write tools may touch") on the records a
  write DISCOVERS, not only the section it names. Code: `src/core/security/write_section_scope.ts`
  (request-scoped ALS `runWithWritableSections` / `assertSectionInWriteScope`, a restriction
  with no exit); `src/ai/mcp/registry.ts` `runTool` runs a WRITE handler inside it when the
  allowlist is set (empty set = nothing writable, as the named-section check);
  `src/core/relations/children_write.ts` `authorizeChildren` asks it for every leaving AND
  joining child (an `add_new_element` child joins, so its creation is refused and rolled back)
  before any child is written.
- **Doors:** `dedalo_save_component` on a component_relation_children field (stdio MCP, HTTP
  bridge, agent loop, change-plan apply — all through `runTool`).
- **Shape before:** with allowlist `[A]`, a `clear` / `remove` on the children of an A record
  unlinked child records of section B (same table + parent component: every virtual section
  over hierarchy20 shares matrix_hierarchy / hierarchy36); answered ok.
- **Shape after:** the whole save refuses `perm.section_not_writable` (403,
  `coordinates.section_tipo` = the out-of-list child section) and writes nothing — an in-list
  sibling is not unlinked either (one transaction). Unset allowlist, the human API, imports and
  jobs: unchanged (no scope opened).
- **Reason:** an allowlist that a children field can step around narrows nothing.
- **Gate reconciliation:** no parity fixture covers MCP writes; no re-harvest. Gate:
  `test/unit/mcp_write_scope_children_native.test.ts` (test1020 = A, test1023 = B over
  hierarchy20; foreign links seeded by SQL; clear/remove/insert/add_new_element refused under
  `[A]`, whole-refusal with an in-list sibling, controls `[A, B]` / unset / in-list child; pure
  scope legs: no bleed between concurrent scopes, set copied on entry).

## Addendum 2026-11-28 — the TLD-uninstall cascade of a registry delete (RCD-30 residual)

- **Decision:** none new — the same allowlist meaning, on the one remaining door that writes
  records the request does not name. Code: `src/core/ontology/ontology_delete.ts`
  `deleteOntologyMains` asserts the caller section before its transaction (before the
  registry row lock); `admitTargets` asserts, per target tld, `ontology35` and `<tld>0`
  (`assertTeardownInWriteScope`) before the teardown rows are locked, and again under the
  locks. The footprint is asserted AS DECLARED, not as found: a scope missing ontology35 or
  `<tld>0` never uninstalls a TLD, whether or not rows exist there (no read, no race). The
  dd_ontology nodes are `<tld>0`'s projection, bounded with it.
- **Doors:** `dedalo_delete_record` on a `hierarchy1` / `ontology35` record (stdio MCP, HTTP
  bridge, agent loop, change-plan apply — `delete_door.ts cascadeRegistryRecords`).
- **Shape before:** allowlist `[hierarchy1]`, global-admin principal: the delete removed the
  tld's ontology35 row, every `<tld>0` record and the dd_ontology nodes; answered ok.
- **Shape after:** refused `perm.section_not_writable` (403, `coordinates.section_tipo` = the
  first unlisted section of the footprint: caller, then ontology35, then `<tld>0`), nothing
  locked past the refusal, nothing written. Full footprint listed, unset allowlist, the human
  API: unchanged.
- **Gate reconciliation:** no parity fixture covers MCP writes; no re-harvest. Gate:
  `test/unit/registry_delete_write_scope_native.test.ts` (scratch TLD `zzrdws`; S1 runTool
  under `[hierarchy1]`, S2/S3 one footprint section missing each, S4 ontology35 caller, S5/S6
  refusal before the caller-row / teardown-row lock with a holder, S7/S8 controls).
