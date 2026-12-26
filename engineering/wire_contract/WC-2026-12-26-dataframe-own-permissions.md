# WC-2026-12-26-dataframe-own-permissions — a data frame has its own permissions, whatever its main allows

- **Date:** 2026-12-26.
- **Decision:** owner. The main component and its `component_dataframe` are two components, each with
  its own permissions; neither depends on the other. Code: `src/core/security/permissions.ts`
  (`isIndependentOfMain`), `src/core/section/node_permissions.ts` (`NodePermissionLevels`),
  `src/core/security/writer_chain_scope.ts` (`chainedLevel`).
- **Shape before (PHP, and TS until this entry):** the context entry of a frame carried
  `permissions: 1` when its main was read-only, although the profile gave 2 on the frame. The save
  of that frame was accepted, so the browser refused what the server allowed.
- **Shape after (TS):** the entry carries the frame's own level: main 1 and frame 2 answer 1 and 2.
- **Unchanged:** the caller of the MAIN still caps both (a frame of a record shown through a
  read-only portal of another record stays read-only); a frame the profile gives 0 on is still read at
  1 under a main the user reads; the frames of a main the user may not read are neither served nor
  written (RDA-646); the fixed slot `dd560` (the label of an IRI) has no permissions of its own in a
  profile and keeps its main's level; a Time Machine preview is always read-only.
- **Reason:** a museum can let a person rate or annotate a value without letting them change it.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/frame_sibling_scope_native.test.ts`
  (`a frame has its own permissions`).
