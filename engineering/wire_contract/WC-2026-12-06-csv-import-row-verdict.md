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
     (`foreignComponentTipos`); otherwise the FILE is refused `request.invalid_data`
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
