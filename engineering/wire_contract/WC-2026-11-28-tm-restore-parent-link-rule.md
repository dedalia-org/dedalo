# WC-2026-11-28-tm-restore-parent-link-rule — the Time Machine restores judge the parent links they add

- **Date:** 2026-11-28 (RC delta audit, RCD-21 sibling — the restore doors).
- **Decision:** DEC-12 (gated: `test/unit/parent_link_rule_doors_native.test.ts` on the
  `zzplr` situation — one real thesaurus section, two virtuals, a section with no children
  component; two personas; stale history rows written as-is).
- **Shape before (TS):** the parent-link rule (`src/core/relations/parent_link_rule.ts`,
  `WC-2026-11-28-update-parent-authz`, `WC-2026-11-28-save-parent-link-authz`) was asked by
  the save door and by the tree move — the latter through its OWN copy of both checks. The
  Time Machine's restore doors go around `saveComponentData` by design and asked nothing: an
  `apply_value` of a value or of a whole record, the bulk revert (unit, composed unit, wiped
  key) and the undelete put back a `component_relation_parent` link from history — a row
  written before a regraft or a grant change — into a thesaurus the caller only reads, or
  under a node no tree renders the term under (the term vanished from every tree).
- **Shape after (TS):** every restore write of those doors is preceded, in its transaction,
  by `assertRestoredParentLinksAllowed`: each parent link the restored image ADDS over the
  live key (read under the row lock; a birth adds every link it carries) must pass the grant
  (`403 perm.denied`, coordinates `{section_tipo, required_level: 2}`) and the render check
  (`400 relation.insert_refused`, details `{constraint: 'off_target', section_tipo}`) —
  judged as the door's principal, else the request's, else the attributed user. A KEPT link
  is never re-judged. One refusal rolls the restore back: nothing written, no history row.
  The bulk revert reports a refused unit `skipped[{reason: 'failed', code}]`; the undelete
  under a record-scope verdict collects the refusal and throws it after the verdict (SEC-16
  order, like a value gate's). The tree move now calls the shared `requireParentSectionWrite`
  + `assertParentRendersChild` — same codes, same message text.
- **Unchanged, deliberately:** the cycle check stays at the record-write chokepoint (ONT-5);
  existence of the parent keeps the T1-19 law; `add_child` (parent in the child's own section,
  section ≥ 2 via `authorizeRecordCreate`) is untouched.
- **Reason:** one link gets one answer whichever door writes it; history is not proof the
  caller may write it today.
- **Gate reconciliation:** no parity gate replays a restore that adds a foreign or off-tree
  parent; no fixture change. The `zzot` observer-term fixture (`test/helpers/observer_term_seed.ts`)
  gained the `component_relation_children` a thesaurus has (`zzot40`): its undelete legs
  restore parent links the rule now judges. Client unchanged: a refused restore already
  renders its error.

## Addendum 2026-12-13 — one restore entry for every relation-insert law (RCY-073)

The restore doors' entry `assertRestoredParentLinksAllowed` is now
`src/core/relations/restored_relation_rule.ts` `assertRestoredRelationKeysAllowed`: the same
parent-link judgement (same codes, same order, same locked live read), plus the
added-relation-locators rule (`WC-2026-12-13-tm-restore-added-locators`). The wiring census
(`parent_link_rule_doors_native` leg G) counts the new entry. The duplication keeps
`assertBornParentLinksAllowed` (parent links only).

## Addendum 2026-12-13 (2) — the duplication moved too

The sentence "The duplication keeps `assertBornParentLinksAllowed`" is superseded: that function is
removed; the duplication asks `assertBornRelationKeysAllowed` (owner ruling "same rule",
`WC-2026-12-13-tm-restore-added-locators`).
