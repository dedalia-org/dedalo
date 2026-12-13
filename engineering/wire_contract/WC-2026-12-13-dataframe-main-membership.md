# WC-2026-12-13-dataframe-main-membership — a dataframe write names only mains of the record's own section (or a main anchoring the slot on it), for every slot

- **Date:** 2026-12-13 (RC deep audit delta RCY-171; the save-door half of RCX-235 / RCD-50).
- Code: `src/core/relations/dataframe_slots.ts` (`assertFrameMainsInSection`,
  `isFrameMainOfSlot`), `src/core/section/record/save_component.ts`
  (`assertDataframeMainsAreMembers`, the one chokepoint every component write passes),
  `src/core/section/record/stored_members.ts` (`mainAnchorsSlotOn`).

## Shape before

The write door validated the main a frame pairs with only for a FIXED slot (dd560, bound by
its main's level). For every other `component_dataframe` slot,
`source.caller_dataframe.main_component_tipo` was a shape check (a non-empty string), and a
whole-slot write (import, MCP, change-plan) stored whatever `main_component_tipo` its frames
named. A frame paired to another section's component, a section or a removed node was stored
where no read pairs it, deletable by no UI, with a Time Machine row filed under that tipo.

## Shape after

A `component_dataframe` save is refused `request.invalid_source` — before the lock, nothing
written, no history — unless every main it names (the caller pairing's; with no pairing,
each incoming frame's own `main_component_tipo`) is a registered component model with a
matrix column that is either
- a component of the record's section (the section containment law, virtual-aware), or
- a main whose own request_config anchors this slot on this section (a sibling-anchored slot:
  its frames live on the sibling section's record at the same id).

The CSV import keeps its file-level preflight (`frameNamedTipos` → `foreignComponentTipos`):
it refuses the FILE before any record is minted, where the door would refuse row by row.

Gate: `test/unit/dataframe_main_membership_native.test.ts` (save door: member main stored,
another section's component and a section refused with nothing stored and no history row;
write engine: a whole-slot frame naming a foreign main refused, a member main written); the
sibling arm is held by `tm_preview_frame_as_of_native` (its sibling-anchored frames are written
through this door).
