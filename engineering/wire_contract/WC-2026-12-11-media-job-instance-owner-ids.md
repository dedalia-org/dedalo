# WC-2026-12-11-media-job-instance-owner-ids — media job ids carry their owner and instance, not the pid; foreign pfiles judged by beat

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-120 / RCX-093, RCY-294 / RCX-253).
- **Shape before:** job ids (and so pfile names, `pfile` handles, `get_activity` `job_id`)
  were `<kind>_<pid>_<counter>`, claims `claim_<pid>_<counter>`. Two containers sharing
  the processes dir are both PID 1: they minted the same ids, overwrote each other's
  pfiles, and each boot marked the other's RUNNING jobs `interrupted` by "its" pid.
  `get_activity` opened and parsed every pfile of the 30-day window; terminal pfiles were
  pruned only at boot.
- **Shape after:** ids are `<kind>_u<user id | x>_<instance>_<counter>` (instance = the
  manager's id, alphanumerics, ≤ 12 chars), claims `claim_<instance>_<counter>`. Still
  `JOB_ID_PATTERN`-shaped; the submit doors' `pfile` key = `<id>.json` as before (the
  status FRAME's `pfile` changed in this phase too — see the addendum). Records add `owner_host`
  (hostname + boot id + pid namespace) and `owner_instance`. A live pfile of another
  host is stale only when its mtime is older than 10 minutes; its owner touches it every
  minute while the job lives. `get_activity` opens only the caller's pfiles touched in
  the last 5 minutes (others by name, older by mtime; this process's jobs from memory).
  Terminal pfiles past 30 days are also pruned while the server runs (at most every 6 h).
  Consumers of the id grammar updated: the acquisition tools' `job_row_of_kind` (it
  still reads an earlier-grammar id as its kind).
- **Reason:** one install's instances destroyed each other's job state; the activity
  tray's cost grew with uptime and with every other user's jobs.
- **Gate reconciliation:** no parity fixture records a job id; no re-harvest. Gates:
  `media_processes_tree_native` (distinct ids under one pid + HOST_ID/instance stamp;
  foreign fresh vs silent pfile; the beat, hand-ticked and armed; 80 other-owner/legacy
  pfiles → 0 reads; runtime prune), `acquisition_job_activity_native` (the client
  grammar against real minted ids).

## Addendum (same day, RCY-212 — review of C5)

- **Shape before:** every job status FRAME (`process_status` poll and SSE, the
  `get_job_status` tool action's top-level JobStatusFrame fields, `get_activity` rows)
  carried `pfile` = the ABSOLUTE processes-dir path (`/…/private/processes/<id>.json`).
- **Shape after:** the frame's `pfile` is the basename `<id>.json` — the same value
  `process_status` accepts back and the submit doors already returned.
- **Reason:** a private server path reached the wire on every frame (RCY-212).
- **Gate reconciliation:** no parity fixture records a frame `pfile`; no re-harvest. Gate:
  `media_ingest` (the frame leg: `pfile` is the basename, no `/`).

