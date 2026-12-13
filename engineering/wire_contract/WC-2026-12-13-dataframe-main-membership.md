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

## Addendum 2026-12-13 (review fold) — the law's set, the preflight, the scope

- **The member set is the save door's.** The predicate admitted a main under the
  containment walk or anchoring the slot, which is narrower than what the save door
  stores: a composed-form member (a section's own show ddo_map naming another node,
  e.g. `test2` → `test52`) or a box-parked member had its value admitted and its frames
  refused. `isFrameMainOfSlot` now also admits the save door's own stored set
  (`stored_members.ts sectionStoredTipos`).
- **An empty main names none.** A whole-slot frame with `main_component_tipo: ''` was
  refused; '' is the same unstamped legacy frame as absent / null (`isOwnFrame`).
- **The CSV preflight is the same law, not a twin.** The "file-level preflight" judged
  mains as SECTION MEMBERS (`foreignComponentTipos`), which disagreed with this door
  both ways (a main anchoring its slot refused; a member set built per principal). It now
  collects (slot, main) PAIRS (`import_csv_execute.ts frameNamedTipos` → `FrameNames`):
  slots are judged as members, each main against its slot by `isFrameMainOfSlot` — the
  file is refused exactly when the door would refuse a row. The earlier statement above
  that the preflight "refuses the FILE … where the door would refuse row by row" was not
  true until now.
- **Scope, stated.** The law runs at every SAVE (save_component, the one chokepoint of a
  component write). Doors that write stored frames back without a save judgement — a Time
  Machine restore, record duplication (judged for the fixed slot only), an archive restore —
  copy what was stored and are not covered by this entry; an earlier commit message's
  "every door" overclaimed.
- **Owner question, not decided here:** a main of the section that does not DECLARE the
  slot (no child / own-config ddo / fixed frame / anchor) is still admitted — a literal
  main's frame may be declared by its CALLER's config (`has_dataframe`), so the slot-
  declaration test cannot be made at this door without the caller.

Gates: `dataframe_main_membership_native` (composed-form main admitted + foreign control;
'' / null mains name none + foreign control); `import_csv_row_verdict_native` RCX-235
legs (foreign main refused via the pair predicate). Mutants red: stored-set arm off (1),
'' collected (1), preflight mains unjudged (2).
