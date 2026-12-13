# WC-2026-12-06-preset-owner-locator — an editing preset's owner (dd654) names the saver, unless a global admin saves it

- **Date:** 2026-12-06 (RC deep audit — RCX-120; lane W1).
- Code: `src/core/relations/save.ts` `refuseByPickerConstraint` gate 2c →
  `refusePresetOwnerOfAnother` (constraint `preset_not_owner`).
- Related: WC-2026-11-28-relation-insert-constraints (gates 0/1/2b), preset ownership
  (`PRESET_OWNER_COMPONENT` dd654 on `TEMP_PRESET_SECTION` dd655).

## Shape before

dd655's owner predicate trusted dd654, which any user with write access could set to ANOTHER
user: a planted preset owned by the victim captured the victim's saved search state, which
the planter could read back.

## Shape after

A save of dd654 on dd655 is accepted only when the locator names the judging user
(`section_tipo` = users section, `section_id` = that user). A global admin may set any owner.
Otherwise `relation.insert_refused` with `details.constraint:'preset_not_owner'`, nothing
stored. The judge is the one every insert constraint uses (`resolveMembershipJudge`).

## Keys a client can no longer send

dd654 locators naming another user (non-admin). The vendored client writes only the current
user as owner.

## Gates

`test/unit/preset_owner_locator_native.test.ts` (scope-binding personas A, B, root): A sets
A → 200; A sets B → 400 `preset_not_owner`, not stored, absent from B's preset list; admin
sets B → 200. Mutant (gate off) → the A=B leg red.

## Addendum 2026-12-13 — one shared rule; dd623 too (E3)

The constraint moved out of `relations/save.ts` into the shared rule
`src/core/security/added_relation_locators.ts` (`refuseAddedRelationLocator`, the judge
`resolveJudge`), so every door that persists a relation bag judges it the same way (the insert
door's gate 2c; the Time Machine restores, RCY-073, via `assertAddedRelationLocatorsAllowed`).
It now applies on both preset sections — dd655 AND dd623 (`PRESET_SECTIONS`; owner ruling E3,
WC-2026-12-13-search-preset-ownership). Gate: `test/unit/added_relation_locators_native.test.ts`.
