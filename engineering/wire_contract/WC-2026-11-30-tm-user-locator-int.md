# WC-2026-11-30-tm-user-locator-int — the Time Machine Who / Created-by locators carry an int section_id

- **Date:** 2026-11-30 (RC deep audit, RCX-189; W5). Completes WC-2026-08-10-section-id-int-canonical
  for dd15 (and its dd542/dd546 twins, which share the builder).
- **Decision:** DEC-12 (gated: `test/unit/tm_record_section_id_native.test.ts` RCX-189 — the column
  is varchar, a string user_id builds dd578 and dd200 locators with `section_id: 7`; old body red.
  `test/unit/tm_emit_row_context_native.test.ts` — the pinned 2026-08-10 defect witness flipped to
  `number`).
- **Shape before (TS):** `matrix_time_machine.user_id` is `varchar(8)`; the builder copied it
  verbatim on the ground that it was "an int column", so the user locator of dd578 (Who) and dd200
  (Created by) went out as `section_id: "-1"`.
- **Shape after (TS):** `buildTmSectionRecordWithRefusal` canonicalizes it
  (`canonicalizeStoredSectionId`): `section_id: -1`.
- **Response shape:** dd578/dd200 locator `section_id` is a number. The column type is unchanged
  (a migration to integer is a separate decision).
- **Gate reconciliation:** the retired tm_component_history differential's frozen fixture keeps the
  PHP-era string; no live gate replays it; no fixture change.
