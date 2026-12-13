# WC-2026-12-13-archive-structural-tables — the archive restore judges sections by their table and every row by the stem rules

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4 — RCY-098 S2, RCY-309 S3, RCY-353 S3;
  the RCX-185 class).
- **Decision:** DEC-12 (gated: `test/unit/archive_structural_sections_native.test.ts` S1–S6).
- Code: `src/core/archive/restore.ts` `refuseStructuralSections` / `structuralRefusal`
  (`SECURITY_TABLES`, `NEVER_RESTORED_TABLES`), `judgeRestoredStems` over
  `src/core/section_record/record_write.ts` `assertColumnStemRules` (now exported).

## Shape before

The only section refusal was a literal list (`SECURITY_SECTIONS` = `dd128`, `dd234`). An archive
naming `dd542` with ids the destination holds, restored with `--on-existing-record overwrite` (the
refusal's own advice), rewrote Activity rows verbatim; one naming `dd0` / `rsc0` wrote
ontology SOURCE records into `matrix_ontology` (the `<tld>0` rule routes there before any node
lookup) that the next projection would turn into live definitions. The verbatim row write skipped
record_write §3i: an archived record could carry another live record's image_id stem, and the
media ownership check derives its paths from that stem.

## Shape after

- Sections are judged by the TABLE they resolve to, at plan time (every section the destination
  resolves) and after the ontology commit (every section; a node the archive brings resolves only
  then), before any row: `matrix_users` / `matrix_profiles` → refused unless named
  (`securitySections`, unchanged option); `matrix_activity`, `matrix_activity_diffusion`, every
  `SEQUENCE_ID_MATRIX_TABLES` table, `matrix_ontology`, `matrix_ontology_main` → refused, no
  override. `409 archive.refused`, coordinates `{section_tipo, table}`.
- Every archived row passes the stem rules against the destination, under its lock, in the rows'
  transaction: `media.stem_in_use` / `media.stem_locked` (the save door's codes); every row
  rolled back, no media copied. A stem the law stores trimmed is rebound trimmed (that column only
  stops being verbatim).
- `SECURITY_SECTIONS` is gone (it had no reader outside restore.ts).

## Unchanged, deliberately

`matrix_projects` and `matrix_hierarchy_main` restore as before: project and thesaurus-registry
records are data an archive legitimately moves (projects are judged as locators by DATA-11).

## Gate reconciliation

No parity fixture restores an archive; no fixture change. Operator-visible: a restore that named
Activity or ontology source sections now fails; no supported workflow did.
