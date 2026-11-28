# WC-2026-11-28-delete-door-bare-callers — the bare delete-engine callers are routed or named

- **Date:** 2026-11-28 (RC delta audit, RCD-05 completeness sibling).
- **Decision:** DEC-12 (gated: `test/unit/tool_numisdata_acquisition_commit_native.test.ts`
  case (d), on a scratch `zzna` situation; `test/unit/write_obligations_tripwire.test.ts`
  `BARE_DELETE_CALLERS`).
- **Shape before (TS):** three tool doors called `deleteSectionRecord` directly, past the
  record-delete door (`delete_door.ts`, WC-2026-11-28-record-delete-one-door): no children
  refusal, no Activity DELETE row, and no census said which bypass was deliberate.
  `tool_numisdata_acquisition` deleted the first face's image record after a failed
  coin-face pair with no Activity row — the record's NEW row was never paired.
- **Shape after (TS):**
  - `tool_numisdata_acquisition` `removeCreatedImageRecords` → `deleteRecordsThroughDoor`
    (`delete_record`, no orphaning): the image record and its lot locator go as before, and
    one Activity DELETE row per removed record is written. A record the door keeps
    (`notDeleted`) or whose delete throws is reported in `images_orphaned`, as before; one
    already gone (a concurrent delete — neither deleted nor kept) is NOT: cleanup's goal is
    reached (review follow-up, gate case (e)).
  - Kept direct, each NAMED in `BARE_DELETE_CALLERS` with its one allowed function and a
    reason (exact, derived from the write-path corpus — a new bare caller is red, and so is
    a renamed binding of the two engine names or a module-level call outside an import):
    `tool_time_machine` `deleteIfSafe` (D2: the revert's bulk id + locked precondition the
    door carries neither of; `referenced` subsumes the children refusal; audit = the role-4
    TM twin), `tool_hierarchy` `toolHierarchyGenerateVirtualSection` (force-rebuild TLD
    teardown — a children refusal refuses it by construction), plus the dataframe
    `delete_target` soft wipe, the synthetic-hierarchy test teardown and the door itself.
- **Wire:** tool responses unchanged; the only new data is the Activity (`dd542`) DELETE row.
- **Gate reconciliation:** no parity gate replays these doors; no fixture change.
