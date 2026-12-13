# WC-2026-11-28-duplicate-parent-link-rule — a duplicate judges the parent links it copies

- **Date:** 2026-11-28 (RC delta audit, RCD-21 birth twin — review of `WC-2026-11-28-tm-restore-parent-link-rule`).
- **Decision:** DEC-12 (gated: `test/unit/parent_link_rule_doors_native.test.ts` leg H on the
  `zzplr` situation; legs I/J measure the composed-unit and wiped-key writes directly).
- **Shape before (TS):** record duplication (`src/core/section/record/duplicate_record.ts`)
  copies the source's `component_relation_parent` key into the clone and asked only the
  cycle check (ONT-5) and the locator-target law. A term hung (legitimately, kept) under a
  parent in a thesaurus the duplicating user only reads, or a stale link under a node no tree
  renders, was cloned: a new child under a parent the user may not edit, or a copy visible in
  no tree. The undelete of the same image was already refused — two birth doors, two answers.
- **Shape after (TS):** before anything is written (before the frame-target re-mint and the
  insert), `assertBornParentLinksAllowed` judges every copied parent link as ADDED: the grant
  (`403 perm.denied`, coordinates `{section_tipo, required_level: 2}`) and the render check
  (`400 relation.insert_refused`, details `{constraint: 'off_target', section_tipo}`; its
  coordinates name the SOURCE record — the clone has no id yet), as the request principal,
  else the duplicating user. One refusal: no clone, no counter step, no history. A duplicate
  whose parents are all in sections the user writes (the ordinary case) is unchanged.
- **Reason:** one link gets one answer whichever door writes it; a link the source may keep
  is not a link its copy may add.
- **Gate reconciliation:** no parity gate duplicates a record with a foreign or off-tree
  parent; no fixture change. Client unchanged: a refused duplicate already renders its error.

## Addendum 2026-12-13 — the entry moved; the frame-target tree is pre-flighted

`assertBornParentLinksAllowed` is removed. The duplication's birth judgement is
`src/core/relations/restored_relation_rule.ts` `assertBornRelationKeysAllowed` (door `duplicate`):
the same parent-link judgement (same codes, same coordinates), plus the added-relation-locators
rule (`WC-2026-12-13-tm-restore-added-locators`). It is asked for the host AND, before the first
frame-target mint, for every record of the re-mint tree (`prepareDuplicate`): a refusal anywhere
leaves no stray target copy.
