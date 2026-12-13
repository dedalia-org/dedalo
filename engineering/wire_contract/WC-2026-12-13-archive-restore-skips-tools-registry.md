# WC-2026-12-13-archive-restore-skips-tools-registry — an archive restore never writes matrix_tools

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4; owner ruling 2026-12-13, "never
  restore them").
- **Decision:** DEC-12 (gated: `test/unit/archive_structural_sections_native.test.ts` T1).
- Code: `src/core/archive/restore.ts` (`SKIPPED_TABLES`, `skippedSections`, `withoutSkipped`,
  `indexWithout`, `skippedReport`, `refuseSkipDrift`, `writeSections`).

## Shape before

A section stored in `matrix_tools` — the tools registry (dd1324) and the per-install tool
configuration (dd996) — was restored like any record section: an archive from another installation
overwrote (with overwrite consent) or planted registry rows describing ITS tools, and its tool
configuration, secrets included.

## Shape after

- Every archived section the destination stores in `matrix_tools` is SKIPPED, whoever restores
  (root included) and whatever consent is given: no row written, its media not copied, its records
  not counted as internal locator targets. The restore goes on with the rest — a skip, not a
  refusal.
- The outcome gains `skipped: [{section_tipo, table, records, reason}]` (empty when nothing was
  left out); each skipped section is also said once in the log. The CLI prints it with the outcome.
- The destination's registry stays what its installed tools register (the installer, Maintenance →
  Register tools, the update run rebuild it from `register.json`); its tool configuration stays its
  own.
- The skip set is asked again after the archive's ontology commits; an archive whose ontology moves
  a section into or out of `matrix_tools` is refused before any row (`archive.refused`).

## Gate reconciliation

No parity fixture replays an archive restore; no fixture change. Additive outcome key.

## Addendum 2026-12-13 — references into a skipped section (review fold)

A restored record may point INTO a skipped section: a profile's tool grants (dd234 `dd1067`) are
locators into dd1324, carrying the ARCHIVE installation's registry ids. Registries are numbered
per installation, so bound verbatim such a locator resolved — counted `resolved_in_destination`,
no warning — to whatever tool this installation holds at that id. Now
(`src/core/archive/skipped_references.ts`): a locator into a skipped section is never written by
id — re-pointed to this installation's record of the same identity
(`SKIPPED_SECTION_IDENTITY`: dd1324 → its tool name `dd1326`), else DROPPED (a tool not installed
here, or a skipped section with no identity: dd996). The plan's locator census leaves them out
(neither internal, resolved nor dangling). The outcome gains `skipped_references: {remapped,
dropped, first_dropped}` (`first_dropped`: `<holder> → <section>/<archived id>`, or null).
`relation` and `relation_search` are rewritten alike; only those columns of such a row stop being
verbatim. Gate: `archive_structural_sections_native` T1 (archived id of tool A naming tool B →
re-pointed to B here; an absent tool dropped; a media file the skipped section owns left out of
the plan). Mutants red: rewrite off, remap ignored, skipped media kept in the plan.
