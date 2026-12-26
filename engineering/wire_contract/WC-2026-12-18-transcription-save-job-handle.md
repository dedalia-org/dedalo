# WC-2026-12-18-transcription-save-job-handle — `automatic_transcription` answers the id of the job that saves

- **Date:** 2026-12-18 (RC Phase C, RCZ-230).

## Shape before

`tool_transcription:automatic_transcription` answered `data: {pid}`, the sealed handle of the
TRANSCRIBER's job. The text is written by another job, the server's detached completion poll,
whose outcome (saved, or refused because the language already holds text or the grant was
revoked) had no handle on the wire. The client reported the transcriber's "finished" as the
result.

## Shape after

- `data: {pid}` unchanged.
- New extension key `background_job_id` (string): the completion poll's job, read with the
  framework action `get_background_job_status` (owner-gated, as for every job). Absent when the
  poll could not be scheduled.

- The client reads it so: the job's own `done`/`error` is the outcome. `tool.job_not_found`
  (the server was restarted, or the job is another user's) is the one failure that says the job
  is gone: the outcome is then what the run's language holds after a fresh read, and unknown
  when the editor does not show that language or holds changes not saved yet (it is then not
  refreshed, RDA-868). Any other failed answer says nothing about the
  job: it is asked again and the handle is kept. The handle is stored per user.

## Reason

Finished is not saved. Only the job that writes knows whether it wrote.

## Fixture interaction (DEC-14b)

None: no parity fixture covers this action. Gates:
`test/unit/transcription_submit_drops_audio_native.test.ts` (W3; W4: the id the real scheduler answers is readable by its owner),
`test/unit/tool_transcription.test.ts` (client poll honesty), `test_tool_transcription.js`.
