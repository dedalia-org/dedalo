# WC-2026-11-30-maintenance-door-superuser-flag — superuser-only maintenance doors are refused at the door, and the manual's rule table is rendered from it

- **Date:** 2026-11-30 (RC deep audit RCX-295, with RCX-296; workstream W9).
- **Shape before:** `docs/core/areas/area_maintenance.md` said the state-writing operations
  were root-only; the door table (`src/core/update/door_class.ts`) classed most of them
  `reversible_admin` — open to any maintenance admin (dd88 level 2). The doors that WERE the
  superuser's checked it inside their handlers: `publication_hosts.*` refused a non-root caller
  with `perm.denied` ("only the root user can run publication_hosts.<action>"),
  `update_code.delete_restore_point` with its own precondition refusal.
- **Shape after:** `DoorDeclaration.superuser: true` marks a reversible_admin / read door as the
  superuser's; `enterDoor` refuses any other principal with `perm.superuser_required`
  (coordinates `{user, door}`) BEFORE the handler runs. Marked: every `publication_hosts.*` door
  (read ones included), `update_code.delete_restore_point`,
  `build_database_version.build_recovery_version_file`. A non-root caller of those now gets
  `perm.superuser_required` instead of the handler's code; the handler checks remain behind it.
  The manual's "Who may run each operation" table is GENERATED from DOOR_CLASSES
  (`src/core/update/door_class_table.ts`, `bun run scripts/render_door_classes.ts`).
- **Compatibility:** same HTTP refusal class (permission); only the code/message of the
  non-root refusal on those doors changes.
- **Gates:** `test/unit/maintenance_door_doc_table_native.test.ts` (the page block equals the
  render; every row's rule = enterDoor's outcome for a non-superuser maintenance admin, dry runs
  admitted).
- **Fixtures:** none.
