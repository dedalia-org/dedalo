# WC-2026-12-06-csv-import-row-verdict — a CSV row's modified stamp and "updated" verdict follow what it WROTE; frames name only this section's tipos

- **Date:** 2026-12-06 (RC deep audit RCX-231, RCX-232, RCX-235 = the incomplete RCD-50 fix; lane W11).
- **Why:**
  - RCX-231: the row's modified stamp (dd197/dd201) was suppressed from the mere PRESENCE of
    either audit column in the plan, before the door/conform. A re-import whose audit cells were
    refused left every changed record "last modified" by its previous user at its previous date;
    a file with only `dd201` left `dd197` at the previous user.
  - RCX-232: an existing record whose every column was refused (out of scope, conform-failed) was
    still counted in `updated`.
  - RCX-235: RCD-50 checked only the column tipos against the section. A legacy
    `{data, dataframe}` envelope frame (`from_component_tipo`, `main_component_tipo`) or a
    dataframe slot column's frame (`main_component_tipo`) could name another section's tipo and be
    stored as an invisible foreign key.
- **Shape before:** `skipModifiedStamp = plan has dd197|dd201`; `updated` = every existing row
  reached; frames unchecked.
- **Shape after:**
  1. The modified pair is admitted (door + conform) FIRST. Both written → no save of the row
     stamps (the file's pair stands). Exactly one written → the row's saves stamp normally and the
     admitted column is written LAST, unstamped, so its value stands and the other half is the
     importer/now. None written → the row stamps (importer, now).
  2. An existing record of which no column was written is not `updated`: one failed line
     "IGNORED: no column of this row was written — record N was not updated" (per-column refusal
     lines unchanged). Note: per-column `perm.out_of_scope` lines still tell an existing
     out-of-scope id from an absent one (which an explicit-id create makes) — inherent to
     explicit-id create, already disclosed by the mapped executor's "record exists and is not
     writable"; not widened here.
  3. Every tipo a frame names (`frameNamedTipos`: legacy frames' slot + main, slot-column frames'
     main) must be a component of the target section for the caller
     (`foreignComponentTipos`); otherwise the FILE is refused `request.invalid_options` (public
     disclosure: the sentence reaches the wire; corrected 2026-12-06, first written as
     `request.invalid_data`)
     ("A dataframe frame names '<tipo>', which is not a component of section '<s>' … — nothing
     was written"), before its dd800 process record.
- **Compatibility:** files whose frames name this section's own slots/mains are unchanged.
  Imports carrying both audit columns that the door/conform admits are unchanged.
- **Gates:** `test/unit/import_csv_row_verdict_native.test.ts` (both refused → importer stamp;
  dd201-only → file date + importer; out-of-scope row failed not updated, in-scope control
  updated; foreign slot / foreign legacy main / foreign slot-column main refused, nothing written;
  member control imports). Mutants red: skip-from-presence (old), one-sided not deferred,
  columnsWritten rule dropped, file check dropped, slot-column mains not collected, legacy main
  not collected.

## Addendum 2026-12-06 (review fold of 3120a5c189)

- **Exactly one written, and nothing else stamps** (a row of only `section_id;dd201`, or one whose
  other columns were refused or unchanged): the deferred column is now written TWICE — stamped
  (importer, now), then unstamped (the file's value over the stamp). The missing half is the
  importer's in every case. A no-op value writes and stamps nothing (an unchanged record keeps its
  stamp). Its legacy envelope frames are written after it (they were dropped silently).
- **`validate_import` reports the frame-membership sentences** over its sampled rows — the same
  wording `import_files` refuses with (shared `foreignFrameErrors`).
- **A non-admin's modified pair is refused at FILE level**: audit tipos are importable members for a
  global admin only (`import_section_members.ts`), so an editor's re-import of an export carrying
  dd197/dd201 is refused whole (`request.invalid_data`, "… is not a component of section …"), no
  run minted, nothing written. The per-column door branch of the modified-pair admission is defence
  in depth that no door reaches today (a global admin passes every column door); it is kept, and is
  not separately gated.
- **Gates added** (`import_csv_row_verdict_native`): editor + conform-clean pair → file refused, no
  dd800, stamp unchanged; `section_id;dd201` only → dd201 = file date, dd197 = importer; every
  RCX-235 refusal asserts `bulk_process_id` null (refused before the mint) and the record untouched;
  `validate_import` reports a foreign frame. `import_create_door_native` re-based to the RCX-232
  verdict (an all-refused row is not `updated` and carries the row line). Mutants red: stamped write
  dropped, frame check after the mint, validate blind. Not gated: the deferred column's frames (no
  suite slot is anchored to an audit component).

## Addendum 2026-12-06 — review fold 17be5efb3e..79bfb54068 #2/#11

- **The deferred one-sided column is written ONCE** (was stamped, then unstamped: two history
  pairs, two activity rows). Its save carries the file's half and stamps only the OTHER half in
  the same update — new `saveComponentData` option `modifiedStampOnly` (`AuditStamp.only` in
  `record_write.ts`: `buildModifiedAuditWrites` keeps only that key). Its frames' saves stamp the
  same half only, never over the file's.
- **Gate**: `section_id;dd201` only, on a record whose stored dd201 is not this second's → exactly
  ONE visible history row of the run for dd201 (role-null, the run's bulk id). Mutants red:
  stamp-then-unstamp restored (2 rows), `only` ignored (the file date overwritten by now).
- **Named exemption** `deferred_modified_frames_ungated` (next to `writeDeferredModified`): the
  deferred column's legacy frames stay ungated — no slot is anchored to an audit component, and a
  scratch TLD cannot anchor one without a new slot definition.

## Addendum 2026-12-06 — review fold 15299b0d88..24b2d7e0e0 #1/#3/#4

- **The dd197 arm is gated**: root imports `section_id;dd197` (another valid user) on a record
  stamped by the editor whose dd201 is preset to 2010 → dd197 = the file's user, dd201 = now, ONE
  visible run history row for dd197. Mutants red: constant selector (always stamp dd197), inverted
  selector.
- **`only` is the modified pair, typed and enforced**: `AuditStamp.only` /
  `SaveRequest.modifiedStampOnly` are `ModifiedAuditTipo` (`dd197 | dd201`, from `AUDIT_TIPOS`),
  and `buildModifiedAuditWrites` throws `internal.invariant` when `only` names no half — never an
  unstamped save that did not say `skipModifiedStamp`. Unit gate (`section_record.test.ts`): each
  half returns exactly itself; an outside value is refused. Mutants red: throw removed, filter
  inverted. The named exemption `deferred_modified_frames_ungated` now cites this gate for the
  primitive its frames' saves use.
