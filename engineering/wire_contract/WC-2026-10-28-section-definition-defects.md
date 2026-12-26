# WC-2026-10-28-section-definition-defects — label nodes never list columns; a non-record section table is `ontology.invalid_node`

- **Date:** 2026-10-28 (feature crawl #3 and #4: the dd1500 / dd1560 lists and the rsc370 list
  failed to open on the suite DB).
- **Decision:** DEC-12 (gated: `test/unit/section_definition_defects_native.test.ts`).
- **Shape before (TS):**
  1. A `section_list` relation naming a model=`label` node (dd1559 → dd1478; dd1561 → dd1478,
     dd1543) became an implicit list ddo (`model:'label'`), and resolving its column label hit the
     label-node guard (owner decision 2026-10-12: label nodes are inert): `read` answered
     `internal.invariant` on a dev/test server; production logged once and emitted a blank
     `label`-model column no client module renders.
  2. A section whose `matrix_table` relation names a table outside the v7 record set (rsc370 →
     dd489 `matrix_structurations`, a v6 table the upgrade never migrated and no v7 database
     holds): the search assembler's identifier gate threw `internal.invariant` (500).
- **Shape after (TS):**
  1. Label nodes are skipped by the implicit column builder like `exclude_elements` markers — no
     ddo, no context, no column. Every other non-component node keeps PHP's behaviour.
  2. The assembler (plain search + scoped-existence disjunct) throws `ontology.invalid_node` (503,
     "An ontology node definition is unusable") naming the section and the table; the client shows
     its error panel. `assertMatrixTable` stays behind it as the identifier gate.
- **Client:** none.
- **Reason:** an engine-bug code for a definition defect sends the operator looking in the wrong
  place; a label is a program string, never a column.
- **Ontology follow-up (master ontology, human):** rsc370 — DONE 2026-10-28 by the owner on the
  local and master ontologies (dd489 relation removed, node renamed `[DEPRECATED]`); the suite DB
  keeps the old relation until the vendored release (`install/import/ontology/`) is refreshed.
  Open: drop the label relations from dd1559 / dd1561 (now ignored by the engine).
- **Gate reconciliation:** TS-only. No parity fixture lists dd1500 / dd1560 / rsc370.

## Addendum 2026-12-20 — the resolver refuses at the source (P2-11, plan Q5.1)

`getMatrixTableFromTipo` now answers only a name in the closed section-store set (a matrix record
table, or the section log store `matrix_time_machine` for dd15), branded `SectionTableName`. A
section whose `matrix_table` names anything else (`matrix_structurations`, `dd_ontology`, a table
of another subsystem) is refused THERE with this entry's code: `ontology.invalid_node` (503),
message naming the section and the table — the same answer the assembler gave, now reached by
every record door (read, write, tree, counters), not only search. Before, a door other than the
search assembler got the raw name and failed in SQL (`relation … does not exist`, 500) or read a
non-record table. The doors that CLASSIFY sections (counter audit, restore-day counter reconcile,
orphan sweep census) read `getSectionTableVerdict` and name or skip such a section instead.
Gates: `section_definition_defects_native` #3, `machine_name_outcome_native` (P2-11 leg).

## Addendum 2026-12-23 — a reader that DESCRIBES a section classifies it (RDA-346/359)

The refusal at the source also hit code that only asks what kind of section a tipo is, or that lists the targets of a
portal: one target section with a wrong table made the whole list or edit form answer 503. Those readers now ask
`findRecordTable`: the permission rule of the shared lists, the portal's target sections, the structure context, the
search hop, the indexation grid, the picker labels, the record scope and the prefetch. The wrong section reads as one
without records (no rows, blank labels, no public-list access) and the rest of the form is served. A door that opens
the wrong section itself still refuses with `ontology.invalid_node`. Gate: `section_definition_defects_native`.

## Addendum 2026-12-24 — a linked record is read by a reader that classifies too (RDA-1568)

The classifying law covers a reader that follows a STORED LINK: one link to a section with a wrong table made the
whole form, list, term or index page answer 503. These now ask `findRecordTable` and read such a link as a record
that is gone (blank): the people and index tags of a text area (`tags_persons.ts`, `tags_info.ts`), the graph and tree
label (`term_resolver.ts`), the related-component walk (`component_data_walk.ts`), the information widgets
(`widgets/grid.ts`, `widget_common.ts`, `get_coins_by_period.ts`), and the top records of the indexation grid (its
part of the 2026-12-23 addendum was not done). An export cell shows such a term blank as well. A publication
refused here until RDA-1535 (next addendum); a published information widget computes without the records of the wrong section. A section named by a widget's
own configuration still refuses. Gate: `section_definition_defects_native` ("a speaker, an index tag, …").

## Addendum 2026-12-24 — a publication and an export read a linked record by the same law (RDA-1535)

A publication run died, and an export was refused, when ONE record they reached by a link belonged to a section with a
wrong table. Every read of a linked or pointing record in `src/diffusion/resolve/resolver.ts` now classifies
(`linkedRecordTable`): the link is a gone record's, so its value is blank and the healthy record is published or
exported. The linked section's own records are not published, and the run writes one log line for it
(`frontier_section_unreadable`, warn). The section a run or an export is asked FOR still refuses with
`ontology.invalid_node`. Gate: `section_definition_defects_native` (publication and export legs, root and a scoped user).

## Addendum 2026-12-24 — a related-section hit on an unrecognised table is dropped (RDA-1567)

The record-scope batch threw for a scoped reader when one hit belonged to a section whose table is not recognised, so
an unrelated record did not open. Such hits are now not admitted, as a section without grant. A direct read of the
broken section still throws. Gate: `section_definition_defects_native`.
