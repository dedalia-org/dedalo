# WC-2026-12-13-tm-restore-added-locators — the Time Machine restores judge the projects and preset owners they add

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C4 — RCY-073 S2).
- **Decision:** DEC-12 (gated: `test/unit/tm_restore_added_locators_native.test.ts` on test3's
  `component_filter` `test101` and the export-frontier identity; wiring census:
  `test/unit/parent_link_rule_doors_native.test.ts` leg G).
- Code: `src/core/relations/restored_relation_rule.ts` `assertRestoredRelationKeysAllowed` (the
  one relation entry of every restore write) over `src/core/security/added_relation_locators.ts`
  `assertAddedRelationLocatorsAllowed` / `addedLocatorRuleApplies` (C2's shared rule).

## Shape before

The project-membership law (`WC-2026-10-22-filter-project-pick-membership`) and the preset-owner
law (`WC-2026-12-06-preset-owner-locator`) were asked only by the relation insert door. The Time
Machine restores bypass it: `apply_value` (component and section), the undelete
(`restoreAbsentSectionRow`), the bulk revert unit, the composed unit and the wiped key asked only
the parent-link rule. A non-admin with level 2 on a `component_filter` could apply an old history
row and re-assign a record to a project they are not a member of (re-exposing it to that
project's members), and with level 2 on `dd170` re-grant themselves a project an admin revoked.

## Shape after

Every restore write asks `assertRestoredRelationKeysAllowed` in its transaction, before the write:
for each relation key put back, the locators it ADDS over the live key (read under the row lock;
an undelete adds every locator it carries) pass the parent-link rule (unchanged) AND the
added-relation-locators rule. A refused project answers `400 relation.insert_refused`,
`details: {constraint: 'project_not_member', section_tipo: 'dd153'}`; a refused preset owner
`constraint: 'preset_not_owner'` — the insert door's codes. Nothing is written, no history row;
the bulk revert reports the unit `skipped[{reason: 'failed', code}]`, the undelete under a verdict
collects it after the verdict (as the parent-link refusal). KEPT locators are never judged.
Global admins are exempt (as at the insert door). A key neither rule scopes costs no locked read.

## Unchanged, deliberately

The record DUPLICATION (a birth copying the source's bags) asks the parent-link rule only
(`assertBornParentLinksAllowed`): whether a copy may inherit a project its duplicator is not a
member of is an owner question, reported with this entry, not decided here. Removal of a project
is not this rule's question.

## Gate reconciliation

No parity fixture replays a restore adding a foreign project; no fixture change. Client
unchanged: a refused restore already renders its error.

## Addendum 2026-12-13 — the duplication asks the same rule (owner ruling)

Owner ruling 2026-12-13 on the question above: "Yes, same rule". `duplicateSectionRecord` now asks
`assertBornRelationKeysAllowed` (`src/core/relations/restored_relation_rule.ts`, door `duplicate`)
instead of the parent-link rule alone: every relation key the clone copies is judged as a birth
(every locator ADDED) by the parent-link rule AND the added-relation-locators rule, before anything
is written (no re-minted frame target, no row, no counter). A non-member duplicating a record that
carries another project's assignment answers `400 relation.insert_refused`,
`details.constraint: 'project_not_member'` — the copy does NOT silently drop the project; the
duplicate is refused. Global admins are exempt (as at the insert door). The section "Unchanged,
deliberately" above is superseded. `assertBornParentLinksAllowed` is removed (its one caller moved).
Gate: `test/unit/tm_restore_added_locators_native.test.ts` F (refused + no row; admin served; own
project control); mutant (duplication on the parent-link rule only) red.

## Addendum 2026-12-13 (2) — the frame-target tree (review fold)

A dataframe frame target is minted by the duplication itself (recursively), and each mint asked
the rule only when the loop reached it: a host with two targets, the second carrying a foreign
project, minted the first and then refused — a stray unreferenced copy. The duplication is now
split into a write-free `prepareDuplicate` (steps 1–3a', the rule included) and its writes; the
frame-target pre-flight runs `prepareDuplicate` for EVERY record of the re-mint tree before the
first mint (`preflightFrameTargets`), so a refusal anywhere in the tree, by any check, writes
nothing. Gate: `test/unit/duplicate_record_dataframe_native.test.ts` "TREE PRE-FLIGHT" (two
writable targets, the second with a project the reader is not a member of → refused, the first
not minted); mutant (tree pre-flight off) red.
