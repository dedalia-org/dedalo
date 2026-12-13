# WC-2026-12-11-panel-backup-superuser-door — the panel's forced database dump is the superuser's

- **Date:** 2026-12-11 (RC delta re-audit RCY-226, the RCX-297 class; workstream C8).
- **Shape before:** `make_backup.make_psql_backup` was `reversible_admin`: any maintenance admin
  (dd88 level 2) could queue, once per request and without limit, a FORCED full `pg_dump` of
  the live database with no deadline on the 2-slot `maintenance` job lane. Each queued dump
  waited FIFO in front of the superuser's update / ontology / data jobs, and each finished dump
  was a full copy in the backup directory (pruned only by the nightly script).
- **Shape after:** the door is declared the superuser's (`superuser: true`, door_class.ts):
  `enterDoor` refuses any other principal with `perm.superuser_required`
  (`coordinates {user, door}`) before the handler runs, so nothing is queued. The superuser's
  answer is unchanged. `make_backup.get_value` / `get_dedalo_backup_files` stay readable by a
  maintenance admin.
- **Compatibility:** a delegated maintenance admin's click on "make backup" now receives a
  permission refusal instead of a queued dump.
- **Gates:** `test/unit/update_door_precondition_class_tripwire.test.ts` ('a full forced dump …
  NO job is queued', through the real dispatcher, maintenance-lane depth unchanged);
  `test/unit/maintenance_door_doc_table_native.test.ts` (the rendered row says "the superuser"
  and enterDoor agrees).
- **Fixtures:** none.
