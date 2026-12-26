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

## Addendum 2026-11-30 — the third door closed, the children refusal under the lock (RCX-143, RCX-307)

- **The bulk revert's D2 delete** of a record born in the run (tool_time_machine
  `bulk_revert_records.ts deleteIfSafe`) called the bare engine. It now goes through
  `deleteRecordsThroughDoor`, passing `engine: { bulkProcessId, precondition }` (the run id
  for the role-4 twin, and its own "only the run's values, unreferenced" check). It gains the
  Activity DELETE row, the security-cache drop and the revocation seam (it called only the
  seam by hand). A born REGISTRY record (hierarchy1 / ontology35) is never uninstalled by a
  revert: a door that passes `engine` gets every registry target back in `refused` as
  `registry_record`, which the revert reports `created_record_kept`. The TLD cascade stays an
  operator's act through the human/MCP door (global admin).
- **The children refusal** is the engine's locked `precondition` (evaluated after its
  `FOR UPDATE` on the parent), no longer a plain read before it. Same answers (`notDeleted` /
  `record.delete_children_refused`); a child linked while the delete waits is now seen.
- **`RecordDeleteOutcome.refused`** (new, internal): targets a caller's precondition (or the
  registry rule) refused, with the reason. `engine.precondition` on `delete_data` is refused
  `internal.invariant` (the wipe takes no locked precondition).
- **Census:** `test/unit/delete_door_census_native.test.ts` — the direct callers of
  `deleteSectionRecord` / `deleteSectionData`, derived from the writer closure; no tool server
  calls an engine but the owned-hierarchy force rebuild.
- **Gates:** `bulk_revert_undo_native` (D2 leaves one Activity DELETE row),
  `delete_children_locked_native` (forced interleave).

## Addendum 2026-12-23 (RDA-032) — a multi-delete takes the whole selection, or refuses

- **Shape before:** the selection's `limit` went through the client page clamp, so `limit: null` ("all
  records found") deleted the first `CLIENT_MAX_LIMIT` matches and answered success. A
  `filter_by_locators` past `CLIENT_MAX_LOCATOR_PINS` was cut, and matches of another section dropped,
  without a word.
- **Shape after:** a null, 0 or `'all'` limit is every match; a positive integer is that many
  records, never fewer. An ABSENT limit is refused: a destructive call says "all" explicitly (ruling
  2026-12-23; the client's list delete sends `limit: null`, its single-record deletes `limit: 1`). A pin list over the cap, a query naming another section, or any other limit is
  refused `search.invalid_sqo` before anything is deleted. The administrator rule, the per-record door
  and its transactions are unchanged.
- **Gate:** `delete_multi_native` → "a multi-delete selects every match, or refuses".

## Addendum 2026-12-23 (RDA-580) — an SQO that pins one record is that record

- **Shape before:** `source.section_id` null + an SQO was always a multi-delete, so a non-administrator got
  `perm.denied` for the row trash icon of a list and for deleting their own search preset, export preset or
  print layout. The client sends those through an instance that holds no id: one `filter_by_locators` pin.
- **Shape after:** for a caller who is not a global administrator, an SQO that says nothing but one pin of
  the gated section (`section_tipo`, `limit` and a zero `offset` may ride along) is judged and deleted like
  `source.section_id`: level 2, record scope, `perm.out_of_scope` outside it. Any other SQO (a filter, several
  pins, another section) stays `perm.denied`. An administrator's SQO is unchanged.
- **Reason:** the same user could already delete that record from the inspector, by its id. PHP refused only
  more than one record.
- **Gate:** `delete_multi_native` → "an sqo that pins one record is that record".
- **Gate reconciliation:** no parity gate replays the refusal; no fixture change.

## Addendum 2026-12-24 (RDA-1426) — a registry record is never emptied

- **Shape before:** `delete_mode: 'delete_data'` (the default) on a `hierarchy1` / `ontology35` record
  emptied it, for any writer of the section: the TLD stayed installed with no name, typology or state.
- **Shape after:** refused, nothing written: `request.invalid_options` ("delete_data is not allowed on
  ontology registry sections; use delete_record") for a global administrator, `perm.denied` for anyone
  else. `delete_record` (the TLD uninstall) is unchanged. SEC7-016 / SEC7-023.
- **Gate:** `sec7_wave2_tm_ontology_acl_native`.
- **Gate reconciliation:** no parity gate replays a delete on these sections; no fixture change.
