# WC-2026-12-18-diffusion-follow-stream-lifetime-and-cap — the job progress stream ends at the queue stream's lifetime with a reconnect frame; at most 4 follow streams per user

- **Date:** 2026-12-18 (Phase C re-audit, Z6: RCZ-187 remainder, owner ruling 2026-12-18).
- **Code:** `src/diffusion/api/actions.ts` (`FOLLOW_STREAM_MAX_MS`, the one lifetime of both follow
  streams, was `QUEUE_STREAM_MAX_MS`; `buildJobFollowStream` deadline + `reconnectFrame`; the
  `onClose` slot release of both builders; admission in `diffuseAction`, `getProcessStatusAction`,
  `followQueueAction`), `src/diffusion/api/follow_stream_slots.ts` (`FOLLOW_STREAMS_PER_USER`,
  `admitFollowStream`), `src/diffusion/jobs/sse.ts` (`ProgressData.reconnect`),
  `src/core/errors/registry.ts` (`diffusion.too_many_streams`).

CLASS: a stream poll loop on the shared pool whose life and count only the client bounded. The job
stream followed a job for its whole run (hours) with no deadline, and nothing in-process proves a
dropped socket fires `cancel()`. One user could also open any number of streams, each a poll loop
(as often as every 250 ms).

## Shape before → after

| Site | Before | After |
|---|---|---|
| job stream (`diffuse`, `get_process_status`) lifetime | the job's whole run | 15 min (the queue stream's constant, now `FOLLOW_STREAM_MAX_MS`). Its final frame is the last `progress_data` seen with `is_running: true` and `reconnect: true` (a bare running frame when no read has landed yet). Then the stream closes. Every other frame is unchanged and has no `reconnect` key. |
| `follow_queue` lifetime | 15 min, `reconnect: true` frame | unchanged (same constant) |
| concurrent follow streams of one user | unbounded | at most 4 (`diffuse`, `get_process_status` and `follow_queue` together). Past that, a new one is refused with `diffusion.too_many_streams` (`limit` category, 429, `public`, retryable, `details: {limit: 4}`, label `error_diffusion_too_many_streams` in master + 17 catalogs), as an error envelope before any frame. For `diffuse` the refusal comes BEFORE the job is queued, so nothing is enqueued. A stream gives its slot back however it ends (terminal frame, deadline, client cancel, enqueue failure). |

## Client

`request_stream` already turns a non-2xx envelope into an `ApiError` with its code. Today the
tool_diffusion progress bar reads a closed stream whose last frame says `is_running: true` as a
stream that simply ended. It must answer `reconnect: true` by reopening `get_process_status` for
the same process label (wave 3, Z11, `tools/tool_diffusion`). Until then a publication longer than
15 minutes stops updating its bar after 15 minutes. The job itself is not affected, and the
panel's process list (`list_processes`) shows it.

## Gates

`test/unit/diffusion_follow_stream_cap_native.test.ts`:
- the deadline frame (last state, running, reconnect) and the release/close counters;
- a self-ending stream releases once;
- the slot counter (cap, idempotent release);
- each door past the cap: `diffuse` queues nothing; `get_process_status` and `follow_queue` give
  their slot back on close.

Mutants red: no deadline, bare frame, job or queue stream without release, any door without
admission, the cap off by one, release not idempotent. `test/unit/module_state_tripwire.test.ts`
registers the holder counter.

## Fixture interaction

None: no frozen fixture carries a stream past 15 minutes or a fifth concurrent stream.
