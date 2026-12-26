# WC-2026-12-16-tm-section-restore-undelete-scope-media-notice — apply_value's whole-record restore: an undelete judged on the restored row; unrestored media said as a notice

- **Date:** 2026-12-16 (RC deep audit Phase C2 — Z4, RCZ-159 + RCZ-151).
- **Decision:** none new — the bulk revert's undelete law (judged on the restored row, SEC-16
  order) and ERRORS_SPEC §3 notices, applied to `apply_value`.
- Code: `tools/tool_time_machine/server/tool_time_machine.ts` (`toolTimeMachineApplyValue`,
  `applySectionRestore`, `restoreSection`, `restoreJudgedUndelete`, `sectionRestoreNotices`),
  `src/core/errors/registry.ts` (`tool.media_not_restored`).

## Shape before

- `apply_value` (tipo = section_tipo) asked the per-record write scope (`principalCanAccessRecord`,
  then `assertRecordWriteTarget`) BEFORE the restore, by a search over LIVE rows. A deleted record has
  none, so every non-admin recover from the deleted-records list answered `perm.out_of_scope`; only a
  global admin could undelete, though the guide says write permission is enough.
- The file half's errors (`restoreSectionMedia` → the mover's `outcome.errors`) were discarded: the
  answer was `ok:true`, no notice, while files stayed in `deleted/`. The reference documented a
  `restore_deleted_section_media_files` response key no server path ever sent.

## Shape after

- A whole-record restore of an ABSENT record is an undelete judged on the RESTORED row: insert-only
  (`restoreAbsentSectionRow`'s judged insert), the record-target rule (`assertRecordWriteTarget`) asked
  in the restore's transaction BEFORE any refusal of the image itself surfaces (value gates, the restore
  relation rule — SEC-16: a caller who may not see the record learns nothing from its history).
  Refused → `perm.out_of_scope`, the row rolled back. A record born at the address since the request
  was judged → `resource.conflict`, nothing written. A LIVE record is judged before the restore, as
  before. The birth asks no per-component door (record_write.ts: a birth is a lifecycle effect,
  authorized at the section — unchanged).
- A landed whole-record restore whose file half reported errors answers `ok:true` with the notice
  `{code: 'tool.media_not_restored', label_key: 'error_tool_media_not_restored', retryable: false}`
  (beside `record.root_password_kept` when both apply). The mover's text (absolute paths) stays in
  the server log. `data` stays `true`.
- **Wire:** new notice code on an existing response; a non-admin undelete in scope now succeeds.
- **Fixtures:** no frozen gate covers a section restore's notices or a non-admin undelete; no
  re-harvest.

## Gates

`test/unit/tm_apply_value_section_write_door_native.test.ts` → "an undelete is judged on the restored
row (RCZ-159, RCZ-151)": an editor of another project is refused `perm.out_of_scope` and the record
stays deleted; an editor of the record's project recovers it (mutant: judged before the restore →
red); a media column the mover cannot handle → `ok:true` + exactly `['tool.media_not_restored']`, a
clean restore → no notices (mutant: errors dropped → red). `error_registry_native`,
`error_taxonomy_tripwire`, `labels_tripwire` (the code, its label, 17 translations).

## Addendum 2026-12-16 (review) — the undelete asks the component door for every key it writes

Opening the undelete to non-admins (the scope judged on the restored row) left
the birth with no per-component door: `persistRecordBirth` asks none (a birth
was "authorized at the section like a create" while only global admins could
undelete), and ANY whole-record TM row of the record is a valid source, not only
its delete snapshot — so a field the caller may only READ was written from an
older image. `restoreJudgedUndelete` now asks the caller's `ChangedKeysDoor` for
every component key the restored row holds (`record_write.ts bornComponentKeys`,
the four audit stamps excepted), AFTER the scope verdict (out_of_scope first,
SEC-16) and in the restore's transaction: a refusal rolls the row back and the
record stays deleted. Wire: a non-admin undelete whose image carries a field the
caller cannot write answers that door's `perm.*` refusal (it answered `ok:true`).
Bulk revert's undelete: addendum 2026-12-23 (RDA-252 / RDA-284). Gate:
`tm_apply_value_section_write_door_native` → "an undelete asks the COMPONENT door
for every key its image writes" (mutant: door skipped on the birth → red).

## Addendum 2026-12-23 (RDA-057) — the section-info stamps are asked of nobody

`bornComponentKeys` excepted only the four audit stamps, so an undelete asked write permission on the
publication stamps of the section-info group (dd196: dd271, dd1223, dd1224, dd1225). No section owns
them and no profile can grant them: a record that had been published was refused to everyone but root.
The whole group is now excepted, in the single restore, the bulk revert and the restore that finds the
record gone. Every other key is asked as before. Gates: `tm_apply_value_section_write_door_native` ("a
PUBLISHED record is recovered…", an editor and a global administrator),
`bulk_revert_cascade_target_scope_native` ("a published record is undeleted by the bulk revert").

## Addendum 2026-12-23 — over a live record too (coordinator ruling)

The same group is excepted when the whole-record restore runs over a LIVE row: a published record whose
stamps differ from the image was refused to its own editor, while the undelete of the same record was
accepted. One filter serves both (`record_write.ts askedComponentKeys`). Gate:
`tm_apply_value_section_write_door_native` ("…over its live row by its editor").

## Addendum 2026-12-23 (RDA-163) — the undelete reaches the handler that judges it

The action's declarative gate (`apply_value`, permission `tipo`) searched the target in the caller's scope
before the handler ran. A deleted record is in nobody's search, so every non-administrator was still
refused `perm.out_of_scope`, and the deferral above only ever served administrators. The action now
declares `undelete` (`tools/module.ts`): for a whole-record target (`tipo` = `section_tipo`) with no live
row the gate asks the section level alone, and the handler judges the scope on the restored row, in its
transaction. A live record and every component target keep the whole gate. A TM row that is missing, or is
not this record's, answers a caller who could not see the record `perm.out_of_scope`, not that the record
is gone; the media hold (`media.busy`) is likewise taken after the scope verdict. Gate:
`tm_apply_value_section_write_door_native`, now driven through the action's gate and its handler.

## Addendum 2026-12-23 (RDA-160) — an undelete never lowers an item counter

An undelete may restore ANY whole-record row, not only the newest. Its `meta` counters are now floored at the
highest ones the record's current-generation rows hold, so an item id retired after that image is never
minted again (it paired the retired item's frames with the new item). Gate: `tm_section_restore` (RDA-160).

## Addendum 2026-12-23 (RDA-252 / RDA-284) — the bulk revert's undelete asks the component door too

The record a bulk revert undeletes is judged as the single recover's: its scope, then the write door for
every component its image writes (level 2; the audit and section-info stamps asked of nobody), on the
restored row, in its transaction. An administrator is asked as well: `global_admin` opens the action, the
profile still says which fields they write. A refusal of either half is ONE entry `{ reason:
'out_of_scope' }` — no code, no coordinates — and the record stays deleted; a unit that re-links it is
refused with it, the same way. It was answered `failed` with the record's address and the `perm.*` code.
`failed` is kept for a refusal of the image itself, once both halves passed. Gate:
`bulk_revert_cascade_target_scope_native` ("a component of the image the caller may not write…").

## Addendum 2026-12-23 (RDA-603) — an undelete is judged on the state the record was deleted in too

Any whole-record row may be restored, and the scope was judged on the project filter inside the row the
caller named. An editor of project A could name a row from when the record was in A and take back a
record that had since moved to project B and been deleted there. For a caller who is not a global
administrator, a named row that is not the record's newest one now has the newest image judged first, in
the same transaction, and rolled back: out of scope → `perm.out_of_scope`, the record stays deleted. The
named row is then judged as before, so both states must be in the caller's scope. Naming the newest row,
what the deleted-records list offers, is unchanged. Gate: `tm_apply_value_section_write_door_native`
(RDA-603).

## Addendum 2026-12-23 (RDA-715, RDA-761) — what is not restorable is refused before anything is read

- `apply_value` with `dry_run` on a whole record: `request.invalid_options` as before, but now before the
  record and the row are read. For a deleted record the scope is judged inside the restore, so the refusal
  came after the row check and told an out-of-scope caller whether a `matrix_id` was that record's.
- `apply_value` on a component that stores no value (the registry's `derived` facet: children, index, inverse,
  external, info) is `request.invalid_model`. It wrote the row's old locators into the live `relation` column,
  where the inverse searches count them. `bulk_revert_process` skips such a key as `no_column`, and the tool
  is offered on none of those components (it was hidden on `component_relation_children` alone).
- Gate: `tm_apply_value_section_write_door_native` (RDA-715, RDA-761).
