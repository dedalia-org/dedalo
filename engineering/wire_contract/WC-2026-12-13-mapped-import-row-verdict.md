# WC-2026-12-13-mapped-import-row-verdict — a found record of which no field was written is not "updated" (MARC21, Zotero)

- **Date:** 2026-12-13 (RC delta re-audit RCY-176 — the RCX-232 sibling; lane C10).
- **Decision:** the CSV door's row verdict (WC-2026-12-06-csv-import-row-verdict item 2), now in
  the ONE mapped executor (`src/core/tools/import_execute.ts`).
- **Why:** the mapped executor committed a matched record (or one living at a Zotero call-number
  address) whose every field was refused — by the write door (a profile denying the mapped
  components at pair level), by the mapper, by conform or by the save — as `wasCreated:false`
  and counted it in `updated`. MARC21's summary and Zotero's (`updated`, `updated_at_id`)
  reported it as updated; the CSV door reports the same situation as a failure.
- **Shape before:** `updated` counts it; `records[i]` = `{sectionId: N, created: false}`;
  `failed` holds only the per-field lines; Zotero lists N in `updated_at_id` and attaches the
  item's PDF to it.
- **Shape after:** not counted in `updated`; `records[i].sectionId` is `null` (the record's
  transaction is rolled back — nothing of it was written, and a link-name record a refused link
  field created goes with it); `failed` = the per-field lines, then the CSV door's row line
  `{section_id: N, component_tipo: '', data: null, msg: "IGNORED: no field of this record was
  written — record N was not updated"}`. Zotero lists N in no `*_at_id` list and reports its PDF
  as `not imported — its record was not written`. A record the run CREATED stays created (its
  birth is a write); a field counts as written when at least one of its lang slices saved (an
  explicit empty is a written clear).
- **Compatibility:** a run that wrote at least one field of every matched record is unchanged.
- **Gate reconciliation:** no parity fixture covers the mapped import report (no re-harvest).
  `test/unit/import_mapped_row_verdict_native.test.ts` (V1 pair-denied field → not updated,
  field line + row line, record untouched; V2 mapper + conform refusals → not updated; V3 control
  one written → updated; V4 Zotero address → `addressOutcome` lists it nowhere; V5 a created
  record stays created). Re-based to the verdict: `import_execute_refusal.test.ts`,
  `import_create_door_native.test.ts` (unflagged matched record), `subdatum_own_level_iri_native`
  (fixed-slot field: still a field line, never a rollback line). Mutants red: verdict dropped,
  every field counted written, verdict applied to created records.
