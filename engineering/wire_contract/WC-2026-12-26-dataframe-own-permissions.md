# WC-2026-12-26-dataframe-own-permissions — a data frame has its own permissions, whatever its main allows

- **Date:** 2026-12-26.
- **Decision:** owner. The main component and its `component_dataframe` are two components, each with
  its own permissions; neither depends on the other. Code: `src/core/security/permissions.ts`
  (`isIndependentOfMain`), `src/core/section/node_permissions.ts` (`NodePermissionLevels`),
  `src/core/security/writer_chain_scope.ts` (`chainedLevel`); no access: `isFrameWithheld`, asked by
  `request_config/explicit.ts`, `relation_core.ts`, `resolve/relation_list.ts` and `export/atoms.ts`.
- **Shape before (PHP, and TS until this entry):** the context entry of a frame carried
  `permissions: 1` when its main was read-only, although the profile gave 2 on the frame. The save
  of that frame was accepted, so the browser refused what the server allowed.
- **Shape after (TS):** the entry carries the frame's own level: main 1 and frame 2 answer 1 and 2.
- **No access (0) hides the frame** (owner, same date). Before: a frame with no access was raised to
  read (1) under a main the user reads. After: no frame item, no context entry, no line for it in the
  `request_config` of its main (so no column), and its text leaves the flat value and the export of
  the main. A profile where the frame was never set has no access: it hides too. The raw ontology
  definition in the context `properties` still names the slot; it is the same for everyone.
- **Unchanged:** the caller of the MAIN still caps both (a frame of a record shown through a
  read-only portal of another record stays read-only); the frames of a main the user may not read are neither served nor
  written (RDA-646); the fixed slot `dd560` (the label of an IRI) has no permissions of its own in a
  profile and keeps its main's level; a Time Machine preview is always read-only.
- **Reason:** a museum can let a person rate or annotate a value without letting them change it.
- **Gate reconciliation:** no fixture edit. Gate: `test/unit/frame_sibling_scope_native.test.ts`
  (`a frame has its own permissions`).
