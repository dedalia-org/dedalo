# WC-2026-12-22-job-events-reconnect-frame — a job stream at its lifetime ends on a `reconnect: true` frame; one its caller lost the right to ends on a typed error

- **Date:** 2026-12-22 (Phase C2 re-audit, G1-R1-api-dispatch-1, a regression of SEC7-070,
  4e7409a102).
- **Decision:** the diffusion follow stream's law (RCZ-187, owner ruling 2026-12-18,
  WC-2026-12-18-diffusion-follow-stream-lifetime-and-cap), applied to its sibling.
- **Code:** `src/core/api/job_stream.ts` (`nextStreamFrame`, `refusalFrame`),
  `client/dedalo/core/common/js/job_follow.js` (`follow_job`),
  `tools/tool_import_dedalo_csv/js/render_tool_import_dedalo_csv.js` (`follow_import_job`).

SEC7-070 gave `dd_utils_api::get_job_events` a lifetime (15 min) and re-checks the session before
every push. Both closed the stream with NO frame, which the client reads as "the server went away":
a running import unlocked its button without its report (a second click imports the same file
again), a running transcode was reported lost.

## Shape before → after

| The stream ends because | Before (SEC7-070) | After |
|---|---|---|
| the job ended | the terminal frame | unchanged, also when it ends exactly at the lifetime |
| its lifetime is over | closed, no frame | the job's current frame + `reconnect: true` (`is_running: true`), then the close. Ask `get_job_events` again with the same `job_id` |
| the session died | closed, no frame | `{job_id, is_running: false, error: {code: 'auth.not_logged', …}, data: {msg}, errors: [msg], total_time: 0}`: nothing of the job |
| maintenance began (not the superuser) | closed, no frame | the same frame with `auth.maintenance` |
| the client went away, the job record is gone | closed, no frame | unchanged |

No other frame carries `reconnect`. A dead session at the lifetime limit gets the refusal, never
the hand-over. `is_running: false` on a refusal ends the FOLLOWING: it says nothing about the job.

## Client

`follow_job` opens the next stream itself; its callers see one following and one `on_done`.
The CSV import follows through it: the import button unlocks only when the job ended. When the
following is lost (no terminal frame, or an `auth.*` refusal) the panel says the import may still
be running and the button stays locked; opening the tool again re-attaches.

## Gates

`test/unit/job_stream.test.ts` (hand-over and resume, dead session mid-stream and at the limit,
client gone); `test_job_tray.js` (*re-subscribes on a handed-over stream*, *closes WITHOUT the
hand-over*, *cancelled on the hand-over frame*); `test_tool_import_dedalo_csv.js` (*FOLLOWS ITS
IMPORT TO THE END*).

## Fixture interaction

None: no frozen fixture carries a job event stream.

## Addendum 2026-12-23 (RDA-121) — the polled job stream asks the right again too

- **Shape before:** `get_process_status` authorized once, at the start: after a logout, a revoked
  session or the start of maintenance it kept pushing the job's `data` until the job ended.
- **Shape after:** the right is asked before every frame, by the rule of `get_job_events`. Lost, the
  stream ends on the typed refusal frame (`is_running: false`, `error.code` `auth.not_logged` or
  `auth.maintenance`, `pid: null`, the caller's own `pfile`), with nothing of the job. A client that
  left ends it without a frame. There is still NO `reconnect` hand-over on this wire: its clients read
  the end of the stream as the end of the job.
- **Gate:** `test/unit/utils_process_status.test.ts`.

## Addendum 2026-12-23 (RDA-591) — a reader that falls behind skips progress frames

- **Shape before:** `get_job_events` and `get_process_status` queued every progress frame in memory for a client that
  keeps the connection open and does not read it.
- **Shape after:** while the reader is behind, progress frames are not queued. Each frame carries the whole state of
  the job, so the next one it reads is the current one. The last frame (job ended, `reconnect` or a refusal) is
  always sent.
- **Gates:** `test/unit/job_stream.test.ts`, `test/unit/utils_process_status.test.ts`.

## Addendum 2026-12-24 — the last frame of an ended job says how it ended

- **Shape before:** `is_running: false`, with a typed `error` only for a job that failed. A stopped job, one past its
  deadline and one a shutdown interrupted looked like a finished one: the activity tray asked `get_activity`.
- **Shape after (additive):** the terminal frame of `get_job_events` also carries `status`, in the words of
  `get_activity`: `done`, `error`, `cancelled` or `interrupted`. No other frame carries it: not a progress frame, not
  the `reconnect` hand-over, not a refusal, not "job not found". `get_process_status` is unchanged.
- **Client:** `job_tray.js` shows that outcome; it asks `get_activity` only for a frame without `status`.
- **Gates:** `test/unit/job_stream.test.ts`, `test/unit/component_settle_native.test.ts` (Y4, Y5).
