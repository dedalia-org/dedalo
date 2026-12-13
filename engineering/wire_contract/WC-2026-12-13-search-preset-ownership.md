# WC-2026-12-13-search-preset-ownership — a dd623 search preset: read = owner or public, write = owner

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C2 — RCY-040; owner ruling E3,
  2026-12-11).
- **Decision:** E3.
- Code: `src/core/search/sql_assembler.ts` `buildPresetOwnerFilter` (intent `read` | `write`),
  `sectionIsOwnerBound` (`PRESET_SECTIONS` = dd655 + dd623); `src/core/security/record_scope.ts`
  (`principalCanAccessRecord(…, intent)`, `assertRecordWriteTarget` → `'write'`).
- Related: WC-2026-12-06-preset-owner-locator (dd654 names its writer — now also on dd623).

## Shape before

The owner predicate bound dd655 only. dd623 (the saved search presets, dd655's real section)
lives in `matrix_list`, a projects-exempt public-list table: any principal holding the section
listed, read, saved over and deleted every other user's presets by id. The client's own `dd640`
("public") filter was the only thing keeping a private preset out of a stranger's list.

## Shape after

- **read** (list, count, read scope): `dd654 = me OR created_by = me OR dd640 = yes (dd64/1)`.
- **write** (save, delete, every door through `assertRecordWriteTarget`): `dd654 = me OR
  created_by = me` — a public preset is read-only to everyone but its owner. Refusal:
  `perm.out_of_scope` (403), nothing written.
- A global admin is unchanged (every row, both intents). dd655 never gains the public arm.

## Gates

`test/unit/search_preset_ownership_native.test.ts` (scope-binding users A, B; three dd623 rows
and one "public" dd655 row): list/read/write scope per intent, save and delete through
`dispatchRqo`, admin unchanged. Mutants red: dd623 out of `PRESET_SECTIONS`; public arm on
write; public arm dropped; public arm on every preset section. No fixture change.

## Addendum 2026-12-13 — the lock door asks write intent (C2 review)

Acquiring a component lock (`dd_utils_api` `update_lock_components_state` action `focus`)
blocks the record's writers, so its record scope is a WRITE question
(`lockRecordInScope(…, 'write')`). Before: any user who could read a public dd623 row could lock
it against its owner; now `perm.denied`. Polling the lock state (`get_lock_status`) stays a read.
The other write doors that asked read intent now pass `'write'`: Time Machine `apply_value` (the
save door below it already judged write), bulk revert's rewrite/undelete/unit gates (admin-only
today, and an admin bypasses scope). Gate: `search_preset_ownership_native` LOCK leg. Mutant red:
the lock door asks read intent for focus.
