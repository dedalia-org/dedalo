# WC-2026-12-11-destructive-door-image-update-outstanding — a destructive maintenance door refuses while an image update is outstanding

- **Date:** 2026-12-11 (RCY-076 class, the image side; raised by workstream B, landed by C8).
- **Shape before:** a `destructive_shared` door (`src/core/update/door_class.ts`) checked the
  superuser, maintenance mode, an update RUN in flight (the run journal), the backup and the
  update lock — but not the image-update channel. Between `requestImageUpdate`'s request file
  and the host's outcome the host updater swaps the container, killing a door's work (or its
  queued background job) half-way.
- **Shape after:** `enterDestructiveDoor` and `holdUpdateRunLock` (the job's re-check once it
  holds the lock) refuse while `requestOutstanding()` (`image_update_channel.ts`: `request.json`
  pending or `inflight.json` claimed, valid or not) answers true: `update.refused`,
  `coordinates.rule = 'image_update_outstanding'`, public message "An image update is requested
  or running on the host — cancel the pending request from the Update panel, or let the host
  finish it, first". Checked after the run-journal rule and before the backup and the lock (a
  fast refusal: nothing is taken), and AGAIN under the lock together with the run journal
  (review F4/F5: the backup proof can take minutes and a request written meanwhile must still
  refuse a synchronous door); a refusal under the lock releases it. `DoorDeps.imageRequestOutstanding`
  is REQUIRED, so no seam silently reads the installation's own channel.
- **Compatibility:** a new refusal rule id on an existing refusal code; no door that ran
  before is refused unless an image update is outstanding.
- **Gates:** `test/unit/update_door_precondition_class_tripwire.test.ts` ("an outstanding IMAGE
  update…": real channel dir, request.json and inflight.json each refuse the door AND a job,
  no lock taken, no backup asked; empty channel = control; "an image request written while a
  SYNC destructive door waited…": the request lands inside `acquire`, the door is refused under
  the lock and the lock released).
- **Fixtures:** none.
