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
