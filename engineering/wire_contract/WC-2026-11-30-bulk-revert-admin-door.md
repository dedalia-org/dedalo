# WC-2026-11-30-bulk-revert-admin-door — reverting a batch is administrator-only, on the server

- **Date:** 2026-11-30 (RC deep audit, RCX-300 / RCX-298 / RCX-145; owner ruling D5).
- **Decision:** D5 — the server matches the documentation: bulk revert is a global
  administrator's act. Gated by `test/unit/authz_door_matrix_native.test.ts`
  (`bulkRevertDoorProbe`: the declared kind AND the handler's own assertion, each asked on its
  own, must refuse every non-admin and admit a non-root global admin; a refusal mints no
  dd800) and `bulk_revert_undo_native` (the wiped-key restore leg).
- **Shape before (TS):** `tool_time_machine.bulk_revert_process` declared
  `{permission: 'section', minLevel: 2}`. It authorized `options.section_tipo`, a field the
  handler never reads: any level-2 writer of one section could revert ANY run — load and plan
  every TM row of it, mint a dd800 revert run, hold the revert claim — before a unit was gated.
  Only a hidden client button enforced the documented rule. A soft-cascade (delete_target)
  restore put a wiped record's keys back after asking only the record's scope, never the
  component grants.
- **Shape after (TS):**
  - a new declarative permission kind, **`global_admin`** (`src/core/tools/module.ts`,
    `security.ts`): the global-administrator flag, no section target, level-free. A caller
    without it gets `403 perm.denied` before the handler runs.
  - `bulk_revert_process` declares it; `toolTimeMachineBulkRevert` asserts the flag again as
    its first statement (defense in depth) and calls `revertBatch`, the engine below the door.
  - every unit is still judged on its own (record write door per component, record scope,
    the undeleted target's scope): a non-root global admin keeps profile component grants.
  - a wiped-key restore asks the record write door for every key it writes back (a dataframe
    slot against every main it pairs); a refusal is the record's `out_of_scope`, nothing
    written.
- **Request shape:** `options.section_tipo` is no longer read by the gate (the client still
  sends it; ignored).
- **Residual (honest limit):** an admin's revert whose units are all out of scope still mints
  its dd800 revert run (counter 0) — the record of an attempted revert by an administrator.
- **Gate reconciliation:** no frozen fixture replays bulk_revert_process; no fixture change.
  The tool exemplar (`tool_dev_template`) demonstrates the new kind (`global_admin_demo`).
