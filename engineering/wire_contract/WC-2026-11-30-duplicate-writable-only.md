# WC-2026-11-30-duplicate-writable-only — a clone carries only what its author may write

- **Date:** 2026-11-30 (RC deep audit, RCX-154; an incomplete fix of RCD-19).
- **Decision:** DEC-12 (gated: `test/unit/duplicate_writable_only_native.test.ts` — a user
  manager with read on dd244/dd1725 clones a global admin; the generic test3 leg; root control).
- **Shape before (TS):** the duplicate door asked the section level (and the New button), never
  the component levels of what it copies. `WC-2026-11-28-user-duplicate-identity` dropped only
  the login identity (dd132/dd133/dd134); "everything else is copied as before" — dd244
  (global admin), dd1725 (profile), dd515 (developer), dd170 (projects). A user manager who may
  not grant admin cloned an administrator, then named it and set its password through the
  ordinary save door: an admin account they control. Same through MCP/agent
  `dedalo_duplicate_record`.
- **Shape after (TS):** `duplicateSectionRecord` step 1e — every copied component needs level 2
  on its (section, component) pair for the duplicating user (`getPermissions`), as a save of it
  would. A component below that is NOT copied: its value, the frames that pair to it
  (`main_component_tipo`), its media claim and its item counter. Logged
  (`[duplicate_record] the clone of … does not carry …`). Every section, every door (the engine
  is the one place). The frame-target re-mint and its refusal are unchanged and run on what is
  copied.
- **Response shape:** unchanged (`section_id` of the clone). The clone may hold fewer
  components than the source; the client opens it like any record.
- **Gate reconciliation:** no frozen fixture replays a non-root duplicate; no fixture change.
  `duplicate_record_dataframe_native`'s reader persona gained the host-component pair grants a
  real profile holds (its frames must reach the re-mint it examines).
- **Addendum (same day, W5 review part 1 #4):** a FIXED dataframe slot (`dd560`) is never asked
  for its own (section, slot) level. It is shared and never a child of the section, so no profile
  names it, and every non-root writer was losing every dd560 frame of every main. It is judged by
  its MAINS (T0-4): the frames of a withheld main go with that main (dropOrphanedFrames); the
  frames of a main the author may write are copied, and their targets are re-minted under the
  frame-target law as before. Gate: `test/unit/duplicate_writable_only_native.test.ts` F — a
  non-root writer of test140 (level 2) keeps its dd560 frame; test80's frame (level 1, withheld)
  goes. Slot-skip removed → red. The gate also sweeps its activity rows and asserts 0.

## Addendum 2026-11-30 (W5 review 3 #3) — every fixed-slot frame is judged by its own main

- **Shape after:** the fixed dataframe slot (dd560) is judged by EVERY main its frames name —
  `main_component_tipo` of each item, copied or not — at level 2 for the duplicating user. Before,
  only mains present among the copied components were judged, so an orphan frame (its main holds
  no copied value) was kept whatever the author's grant on that main. A frame whose main the
  author may not write is not copied; its main is named in the existing `[duplicate_record] …
  does not carry …` log line.
- **Gate:** `duplicate_writable_only_native` O (orphan frame of a level-1 main dropped, the written
  main's frame kept; red with the main-judging removed).
- **Response shape:** unchanged.

## Addendum 2026-11-30 (W5 review 4 #7) — a fixed-slot frame naming no main is not copied

- **Shape after:** a fixed dataframe slot (dd560) item whose `main_component_tipo` is missing,
  not a string, or empty names no main, so no grant can vouch for it: the clone does NOT carry
  it (fail closed; `dropUnpairedFixedFrames`, before the main judging). An emptied slot goes.
  Logged: `[duplicate_record] the clone of <section>/<id> does not carry <n> '<slot>' frame(s)
  naming no main component …`. Before, such an item was never judged and was copied.
- **Gate:** `duplicate_writable_only_native` P (three main-less frames — absent, numeric, empty —
  dropped; the named main's frame kept, floored at 1; red with the drop removed).
- **Response shape:** unchanged.

## Addendum 2026-12-16 — the withheld component's FILES stay behind too (RCZ-093 / RCY-169)

Step 1e dropped a withheld media component from the clone's row, but step 4b
still handed the file walk (`media/file_ops.ts duplicateSectionMediaFiles`)
the SOURCE's whole `media` column, so the component's master and derivative
files were copied to the clone's identity — unindexed, in no verdict, never
swept, and adopted by a later authorized upload's rescan. The walk now receives
the source columns with `media` narrowed to the carried components
(`duplicate_record.ts carriedMediaColumns`). Gate:
`test/unit/duplicate_record_media_verdict_native.test.ts` W.

## Addendum 2026-12-23 (RDA-041) — a withheld project filter is seeded, not left empty

- **Shape before:** an author with READ on `component_filter` got a clone with no project, which no
  non-administrator could open, its author included.
- **Shape after:** when step 1e withholds the section's project filter, the clone is born with the
  projects a new record of that author gets (`record_defaults.ts resolveDefaultFilterData`: their first
  project). Never the source's projects.
- **Gate:** `duplicate_writable_only_native` V. **Response shape:** unchanged.

## Addendum 2026-12-23 (RDA-196) — a value that is not an item list is left out, and named

- **Shape before:** since SEC7-105 a component stored as an object or a scalar (PHP-era, archive-restored)
  was dropped from the clone without a word; before it, the value was copied outside the grant check, the
  touched keys and the Time Machine row.
- **Shape after:** still not copied. The server log names the components (`[duplicate_record] the clone of
  <record> does not carry <tipos>: their stored value is not a list of items`), as step 1e does for the
  withheld ones. **Response shape:** unchanged.
- **Gate:** `duplicate_writable_only_native` L.
