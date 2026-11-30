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
