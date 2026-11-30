# WC-2026-11-30-tm-slot-restore-membership — a Time Machine dataframe-slot restore asks the section-membership law

- **Date:** 2026-11-30 (RC deep audit, RCX-299; W5). Completes the RCD-50 TM twin
  (WC-2026-11-28-save-section-membership addendum) for dataframe slots.
- **Decision:** DEC-12 (gated: `test/unit/tm_restore_section_membership_native.test.ts` T10 —
  frames restored under a slot the record's section does not store → `request.invalid_data`, row
  byte-unchanged; removing such a slot → served. Old body red: the slot was written).
- **Shape before (TS):** `applyDataframeRestore` (the one slot writer of apply_value and the legacy
  bulk revert) wrote every slot the plan named — including a tipo named only by a recorded frame's
  `from_component_tipo` — with no membership check; only the MAIN key was judged, after the slots
  were already written.
- **Shape after (TS):** `assertRestoredKeysStored` runs on the slot writes after the per-slot
  authorization and before the first slot write; a refusal rolls back the restore's transaction.
  A removal (null) and a shrink of the live slot pass, as for every key restore.
- **Response shape:** a restore whose history names a foreign slot now answers
  `request.invalid_data` instead of writing it.
- **Gate reconciliation:** no fixture holds such a restore; no fixture change.
