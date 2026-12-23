# WC-2026-12-23-job-streams-per-user — at most 4 open job progress streams per user; `options.snapshot` answers one frame

- **Date:** 2026-12-23 (RC deep re-audit RDA-591, owner decision 2026-12-23).
- **Code:** `src/core/api/stream_slots.ts` (`createStreamSlots`, `JOB_STREAMS_PER_USER`),
  `src/core/api/job_stream.ts`, `src/core/api/process_status.ts`, `src/core/errors/registry.ts`
  (`request.too_many_streams`), `client/dedalo/core/common/js/data_manager.js`
  (`create_snapshot_stream`).

CLASS: a long stream whose count only the client bounded. The diffusion follow streams have had this
cap since WC-2026-12-18-diffusion-follow-stream-lifetime-and-cap; both now count with one module, each
family with its own count.

| Site | Before | After |
|---|---|---|
| `dd_utils_api` `get_job_events`, `get_process_status` | any number of open streams per user | at most 4, both actions together. The next is refused `request.too_many_streams` (`limit`, 429, `public`, retryable, `details: {limit: 4}`) as an error envelope before any frame. The job is not affected. |
| `options.snapshot: true` (new, both actions) | — | one frame with the state of now, then the stream closes. Takes no slot. Same ownership rule and same not-found frame. |
| a job that has ended, or is unknown | one frame | unchanged; takes no slot |

- **Client:** `request_stream` turns the refusal into the same stream of frames, asked for with
  `options.snapshot` every 3 seconds until the job ends, so no caller changes and no error is shown.
- **Gates:** `test/unit/job_stream.test.ts`; client `test_error_stream.js`.
- **Fixture interaction:** none.
