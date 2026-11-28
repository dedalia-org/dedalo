# WC-2026-11-28-record-delete-one-door — the MCP / agent record delete runs the human delete's orchestration

- **Date:** 2026-11-28 (RC delta audit RCD-05, S2; also closes RCD-06 legs a+b).
- **Decision:** DEC-12 (gated: `test/unit/mcp_delete_record_door_native.test.ts` — a
  non-admin `dd128` user whose profile grants `hierarchy1` and `test3` at level 2,
  `hierarchy1` scratch records declaring scratch TLDs `zzrcdfive` / `zzrcdfived` /
  `zzrcdfivw` and the protected `test`, one `zzrcdfive1` dd_ontology node, and a
  `test3` parent/child pair built at runtime).
- **Shape before (TS):** `dedalo_delete_record` (`src/ai/mcp/tools/records_write.ts`,
  also the change-plan apply path through `runTool`) ran the level-2 record door, then
  the bare `deleteSectionRecord` engine. The delete orchestration lived inline in
  `dd_core_api.delete`, so the agent door skipped all of it: a NON-ADMIN with level 2
  on `hierarchy1` / `ontology35` deleted a registry record (the human door answers
  `perm.denied`, global admin only); a superuser deleted it with NO cascade (the TLD's
  `dd_ontology` nodes, `<tld>0` and its records left dangling) and with no protected /
  shared-TLD refusal; a tree parent with children was deleted (subtree orphaned); no
  Activity DELETE row was written.
- **Shape after (TS):** one module, `src/core/section/record/delete_door.ts`
  (`deleteRecordsThroughDoor`), runs AFTER each caller's own record door, for both
  `dd_core_api.delete` and `dedalo_delete_record`: the registry cascade (global admin,
  `perm.denied` otherwise; every target admitted before the first runs,
  `ontology.teardown_refused` + `reason`), the children-exist refusal, the engine, the
  Activity DELETE row, security-cache invalidation and the account revocation seam.
  MCP specifics: the tool never accepts orphaning (no `delete_with_children`), and a
  refused parent is a TOOL ERROR `record.delete_children_refused` (409,
  `details.not_deleted`), nothing deleted — the human door keeps answering it as a
  notice on a success, unchanged. MCP success payload unchanged (`{deleted: [id]}`).
- **Human door:** byte-for-byte the same answers (the code moved, not the behaviour);
  `delete_children_guard`, `delete_multi_native`, `delete_data_native` stay green.
- **Reason:** an LLM acting as its configured user must never delete what that user
  could not delete through the web client, nor leave the half-state the human door
  refuses to leave.
- **Gate reconciliation:** no parity gate replays the MCP door; no fixture change.
