# WC-2026-12-11-media-access-mode-superuser-door — the media access switch is a superuser door, and every handler-level root rule is the table's rule

- **Date:** 2026-12-11 (RC delta re-audit RCY-399, closes the RCX-295 class; workstream C8).
- **Shape before:** `media_control.set_media_access_mode` was declared `reversible_admin` in
  `src/core/update/door_class.ts`, so the rendered rule table in
  `docs/core/areas/area_maintenance.md` said "a maintenance admin", while its handler refused
  any principal but root with `perm.denied` ("only the root user can change the media access
  mode"). The publication-host handlers and `build_recovery_version_file` carried their own
  root checks (`perm.denied` / `perm.superuser_required`) behind doors already marked
  superuser. `reconcile_status.run_reconcile` refused a non-root APPLY of a root-policy
  reconcile with nothing in its table row saying so.
- **Shape after:** `set_media_access_mode` is `superuser_state` (a system-wide switch every
  user meets): `enterDoor` refuses a non-superuser with `perm.superuser_required`
  (`coordinates {user, door}`) before the handler runs. A handler's own root rule is written
  ONLY as `requireDoorSuperuser('<door>', principal)` (door_class.ts), which answers the same
  `perm.superuser_required` and throws `internal.invariant` when the door is not declared the
  superuser's — so the handler-level refusal of `media_control.set_media_access_mode`, every
  `publication_hosts.*` door and `build_database_version.build_recovery_version_file` is now
  `perm.superuser_required` (was `perm.denied` for the first two). `DoorDeclaration.superuserWhen`
  names a per-request root rule on an admin door; the table prints it
  (`reconcile_status.run_reconcile`: "a maintenance admin; the superuser when it APPLIES a
  reconcile whose definition declares `applyRootOnly`").
- **Compatibility:** same HTTP refusal class (permission); only the code/message of the
  non-root refusal on those doors changes. No client reads the old message.
- **Gates:** `test/unit/maintenance_door_doc_table_native.test.ts` leg 4 (census of every
  superuser-identity comparison in `src/core/area_maintenance/**` and `src/core/update/**`,
  classified refusal / conditional / disclosure and checked against `enterDoor`; every literal
  `requireDoorSuperuser` door refuses a non-superuser at the door);
  `test/unit/update_door_precondition_class_tripwire.test.ts` (superuser_state list, through
  the real dispatcher); `test/unit/media_control_mode_native.test.ts`.
- **Fixtures:** none.
