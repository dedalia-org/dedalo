# WC-2026-12-20-tm-preview-legacy-frames-one-predicate — the Time Machine preview reads a legacy frame exactly as the restore does

- **Date:** 2026-12-20 (code-quality program, P2-13).
- Amends: WC-2026-09-29-tm-preview-frame-children-as-of (the whole-record rows' bag).
- Code: `src/core/tm_record/frame_as_of.ts` (`snapshotFramesOf`, `liveFramesOfOtherMains`), `src/core/relations/dataframe_slots.ts` (`isOwnFrame`, `isOwnFrameEntry`, `entriesOfOtherMains`).

## Shape before → after

A legacy frame whose `main_component_tipo` is absent, `null` or `''` is the main's OWN (decision D-A): the restore (`restoreSlot`, `tm_record.ts` `snapshotSlotFrames`) replaces it with the main's history.

| Preview of a dataframe main | Before | After |
|---|---|---|
| a whole-record row (delete snapshot / archive restore) holding an unstamped frame of the main | hidden — only frames stamped `=== main` were taken from the snapshot | shown, as the restore brings it back |
| a live frame stamped `''` beside the history (both preview paths) | shown live, as if another main's | replaced by the history, as the restore replaces it |
| a live non-frame entry in the slot | dropped from the preview | kept, as the restore keeps it |
| frames stamped with the main or another main | unchanged | unchanged |

`isSubjectMain` (door-3 children confinement: which frames' CHILDREN read as of the bound) is a different question and is unchanged.

## Gates

`test/unit/tm_preview_frame_as_of_native.test.ts` (p2-13) — a whole-record snapshot with three legacy spellings previews what `restoreSlot` + `snapshotSlotFrames` make of it; every spelling, the live entries a preview keeps equal the ones a restore keeps. Mutation-proved: the old private tests redden both.

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture carries a legacy frame in a whole-record row; no re-harvest.
