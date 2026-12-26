# WC-2026-12-11-update-status-swap-location-lines — the update panel shows every swap LOCATION refusal

- **Date:** 2026-12-11 (RC delta re-audit RCY-234 / RCY-121 / RCY-321, Phase C workstream C8).
- **Shape before:** `update_code` consumer status `checks[]` carried one location line,
  `backup_root_outside_tree`. The swap also refused, after the minutes-long backup wait, on a
  backup root the supervisor units do not read (RCX-070) and on an unwritable instance/backup
  dir (RCX-302) — while the panel said `ready: true`.
- **Shape after:** the swap's location refusals are ONE exported table
  (`code_update.ts SWAP_LOCATION_REFUSALS`) that `assertSwapPreconditions` /
  `resolveBackupRootOrRefuse` iterate and `status.ts` maps to lines, in table order, where
  `backup_root_outside_tree` stood: `backup_root_outside_tree` (detail = backup root),
  `backup_root_supervisor_reads` (NEW; detail = the root the rollback/watchdog units read, or the
  backup root when nothing pins one), `swap_dirs_writable` (NEW; detail = the unwritable dirs,
  comma-joined, empty when none). `state` ∈ ok / blocked (unknown on a probe throw); a blocked
  line makes `ready` false. Labels `update_code_{check,note,fix}_<id>` in master + every catalog.
  Refusal sentences (update.refused, publicMessage) changed: the in-tree root says "Remove
  DEDALO_BACKUP_PATH"; the unwritable backup root's remedy follows the pin (RCY-321); the
  supervisor-root refusal now also fires with NO manifest when the root comes only from
  `../private/.env` (RCY-121: the single-unit units pin the layout root).
- **Compatibility:** an older client renders an unknown check id as its id (the panel's contract
  for new lines); `ready` keeps its meaning.
- **Gates:** `test/unit/update_status_native.test.ts` (every table id has a line; a manifest
  pinning elsewhere → line blocked, ready false; control), `supervisor_backup_root_native`
  ((e) RCY-121 legs, RCY-321 remedy legs), `labels_tripwire`.
- **Fixtures:** none.

## Addendum 2026-12-23 — `backup_root_same_filesystem` (RDA-077)

New line between `backup_root_supervisor_reads` and `swap_dirs_writable` (detail = the backup
root): blocked when the code-backup root is on another filesystem than the code tree. The swap
always refused it, but only after the backup wait, the download and the smoke boot, while the
panel said ready; the update and the code restore now refuse with the other location refusals. The
refusals' and labels' "mount other storage at that folder" advice, which led there, is gone.
Gate: `supervisor_backup_root_native`.
