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

## Addendum 2026-12-14 — every dropped reference is listed (owner ruling "keep: map by name, drop + report")

The ruling keeps the rewrite (follow the tool by name; drop one this installation lacks) and asks
that a drop is LISTED in the restore report, never only counted. `skipped_references` is now
`{remapped, dropped, dropped_targets, dropped_unlisted}`: `first_dropped` is REPLACED by
`dropped_targets[]` — each dropped target once, `{section_tipo, section_id (the archive's id),
name (its archived identity name, the tool's name; null without one), locators, first_holder}`,
in first-seen order — and restore.ts logs one line per listed target after the rows. Bounded by
weight: at most `DROPPED_TARGETS_LISTED` (1000) distinct targets are named; a locator to a target
past that counts in `dropped` and `dropped_unlisted` (logged as one line). Pre-release key, no
client reader (the CLI prints the outcome). Gate: `archive_structural_sections_native` T1 (the
absent tool listed with its archived name), T1b (bound + repeated target). Mutants red: name
dropped, entry not listed, repeat not counted, bound off.

The re-ask after the ontology commit (`refuseSkipDrift`) now has its gate: T2 (the archive's
ontology, conflict overwrite, moves a scratch section matrix_test → matrix_tools) and T3 (the
reverse) refuse with `archive.refused` naming the section, no row in either table. Mutant red:
the re-ask dropped (both legs: the row lands in the moved table).

## Addendum 2026-12-14 (C4, verify 48) — a dropped target's id is a record address

`dropped_targets[].section_id` is the archived locator's section_id as a record address
(`SectionId`: an int, or a strict numeric string read as its number), or `null` when the locator
names no address — never a string id (section_id_int_tripwire: no `number | string` union). The
entry is still listed once per raw value. Gate: archive_structural_sections_native T1c (mutant
red: a numeric string left unread → null).

## Addendum 2026-12-16 (RCZ-067) — a skipped reference is keyed on its TARGET, not on the archive's sections

The rule above was keyed on the sections the MANIFEST carries (`skippedSections(manifest)`): an
archive of profiles extracted WITHOUT dd1324 had an empty skip set, so a grant `dd1324/12` passed
the census as `resolved_in_destination` and was bound verbatim to whatever tool this installation
numbers 12 (shape before: silently re-granted; past the registry's end, refused as dangling and,
under `allowExternal`, written by id). Now (`restore.ts planLocators`): every locator whose section
resolves IN THE DESTINATION to a `SKIPPED_TABLES` table is a skipped reference, carried or not —
never counted resolved or dangling. Carried + identity → re-pointed by name (unchanged); NOT carried
+ identity (dd1324) → `archive.refused` at plan time naming the section, the first holder and the
fix ("extract 'dd1324' together with these sections"), nothing written; no identity (dd996) →
dropped and listed in `skipped_references` (unchanged shape). The targets' tables are asked again
after the ontology commit (`refuseSkipDrift`). Gate: `archive_structural_sections_native` T4
(scratch record → dd1324, archive without dd1324: refused, no row, no TM row, no marker) and T4b
(→ dd996 under `allowExternal`: dropped + listed, `dangling` empty). Mutants red: the manifest-keyed
census (HEAD: T4, T4b), the plan refusal dropped (T4).
