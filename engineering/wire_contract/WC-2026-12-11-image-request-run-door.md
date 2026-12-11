# WC-2026-12-11-image-request-run-door — the image-update request asks the update RUN door

- **Date:** 2026-12-11 (RC delta re-audit RCY-076, Phase C workstream C8).
- **Shape before:** `update_code.request_image_update` (door class `update_run`) checked the
  channel, the host updater, an outstanding request, the target and the data version, and wrote
  the request. It never asked the update RUN door: a request was accepted while a destructive
  maintenance job held the UPDATE_RUN lock (move_locator, reset_hierarchies, an ontology
  import…), while a run was in flight, while an unclosed NEEDS_DB_RESTORE run existed (D-2), or
  over a torn run journal. The host updater then replaced the container under the job.
- **Shape after:** the door asks run/journal.ts `runDoorBlock` (the start door's own answer), then
  takes the UPDATE_RUN lock, asks again under it, writes, and releases. Refused with
  `update.image_request_refused`, `details.refusal` ∈ four NEW ids of the closed set
  (update_code.ts IMAGE_REQUEST_REFUSALS): `restore_pending`, `run_in_flight`,
  `journal_unreadable` (runDoorBlock's reasons), `run_locked` (the lock is held). Labels
  `update_code_image_refused_<id>` in master + every catalog. Nothing is written on a refusal.
- **Compatibility:** an older client words an unknown id with the server's sentence
  (`image_refusal_text` falls back to the error text).
- **Gates:** `test/unit/image_update_request_native.test.ts` (RCY-076 describe: each block id,
  the REAL lock held, a run appearing under the lock, control), `client_update_code_render`
  (every id has a label), `labels_tripwire`.
- **Fixtures:** none.
