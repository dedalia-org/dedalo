# WC-2026-11-30-explicit-id-ceiling — an explicit id cannot exhaust a counter; a user id cannot jump it unasked

- **Date:** 2026-11-30 (RC deep audit, RCX-079 — the counter door; W5 owns it, the import doors
  that call it are wired by W11).
- **Decision:** DEC-12 (gated: `test/unit/explicit_id_ceiling_native.test.ts` — C ceiling at both
  entries, H headroom control, G the user-input gap; mutants: ceiling off, gap doubled).
- **Shape before (TS):** an explicit-id create raised the section's int4 counter with GREATEST, any
  id up to INT4_MAX. A CSV key, a filename's digits or a call-number address of 2147483647 left the
  counter at INT4_MAX; counters are never lowered, so every later counter-allocated create of the
  section failed (integer out of range) for every user.
- **Shape after (TS):**
  1. `EXPLICIT_ID_CEILING = INT4_MAX − 2^20` (`concepts/section_id.ts`). The ONE explicit-id insert
     (`matrix_write.ts` `insertExplicitIdRow`, under `insertMatrixRecordWithExplicitId`,
     `insertMatrixRecordIfAbsent`, `createSectionRecord`'s explicit id) refuses an id above it with
     `request.invalid_data` before locking or raising anything. Every caller, every door.
  2. `db/explicit_id_guard.ts` `assertExplicitIdHeadroom(table, section, id, {door,
     confirmedLargeRaise?})`: the door for USER-SUPPLIED explicit ids. An id more than
     `EXPLICIT_ID_MAX_GAP` (10 000, the counters panel's bulk-repair gap) above the section's
     counter (or its history floor, `currentCounterFloor`) is refused (`request.invalid_data`,
     current counter and gap named) unless the caller states a confirmed large raise. Engine doors
     materializing known ids (provisioning, undelete, archive restore, the lost-create race) do not
     ask it.
- **Response shape:** a refused explicit id answers `request.invalid_data` (400).
- **Open (W11) — CLOSED 2026-12-06:** CSV import, tool_import_files enumerate mode and the Zotero
  call-number address call `assertExplicitIdHeadroom` (WC-2026-12-06-import-files-matcher-and-ids
  §4) and offer the confirmation to a global admin (request option `confirm_large_raise: true`,
  `src/core/tools/large_raise_confirm.ts`; same WC, addendum). Every explicit-id create site is
  censused (`test/unit/explicit_id_headroom_census_tripwire.test.ts`).
- **Gate reconciliation:** no fixture holds an id above the ceiling; no fixture change.

## Addendum 2026-12-24 — the gap bounds a run, not each row (RDA-1727)

`assertExplicitIdHeadroom` takes the door's `ExplicitIdRun`: the ids the run already skipped in the
section (passed by the counter with no record at them) count against the same
`EXPLICIT_ID_MAX_GAP`. A file whose keys step by the gap is refused at its second key instead of
raising the counter by the gap per row. A dense file of any length skips nothing and is untouched.
A door that hands no run is judged per id, as before. The import doors each hand one: CSV one per
request (every file of the batch), the call-number addresses one per run, enumerated filenames one
per batch. Gates: leg R of the same test (the guard); `import_explicit_id_headroom_native` and
`tool_import_files_bounds_native` (the doors).

## Addendum 2026-12-20 — the refusal is `request.invalid` (public); the counter and the gap move to the log

The headroom refusal (`assertExplicitIdHeadroom`) now throws `request.invalid` (`caller`, 400,
`public`, label `error_request_invalid`) instead of `request.invalid_data`. Its `publicMessage` —
the envelope's and an import report issue's `message` — names the caller's `section_id`, the
section tipo and the bound (`EXPLICIT_ID_MAX_GAP`), and that a counter is never lowered; the
current counter and the gap are engine state, not the caller's input, so they are on the log
line only. Every door that reaches it answers the same: the CSV / Zotero / files imports and
`ontology_write.ensureMatrixRecord`. Canon: WC-2026-12-20-import-refusals-public (P2-23, ruling A).
No fixture change.
