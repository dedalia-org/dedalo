# WC-2026-12-23-diffusion-active-job-cap — `diffuse` and `requeue_job` are refused past a cap on active publication jobs

- **Date:** 2026-12-23 (RDA-466, owner decision).
- **Code:** `src/diffusion/jobs/queue.ts` (`ActiveJobLimits`, `admissionSnapshot`, `assertRoomForJob`),
  `src/config/catalog/diffusion.ts`, `src/core/errors/registry.ts`.

## Shape before

One user could queue a job for every published section and target; nothing bounded the queue.

## Shape after

An active job is a queued or running one. Two settings, both at least 1, read at boot:

| Setting | Default | Past it |
| --- | --- | --- |
| `DEDALO_DIFFUSION_ACTIVE_JOBS_PER_USER` | 10 | `diffusion.too_many_user_jobs` |
| `DEDALO_DIFFUSION_ACTIVE_JOBS_TOTAL` | 100 | `diffusion.too_many_jobs` |

Both refusals: 429, category `limit`, public, retryable, `details: {limit}`, a label in every catalog. When both caps are met, the user's own is named.

| Door | At the cap |
| --- | --- |
| `diffuse`, a new run | refused as an error envelope before any frame; no job row, no stream slot held |
| `diffuse`, the caller's own identical active run | attaches, as before |
| `diffuse`, a target busy with another run | `diffusion.target_busy`, as before |
| `requeue_job` (maintenance panel) | refused; the job row is unchanged. It counts for the job's owner, not for the administrator |
| sweeper re-queue of a lost run | never asked: the run was already active |
| record deletes, pending withdrawals (dd1758) | never asked: they are not jobs of this queue |

The root user is held to both caps. A lower setting never stops a job that is already queued.

**Atomic.** Count and write share one transaction under one advisory lock, taken by both doors. The target's active run is read under that lock too: an insert that met a row its runner is updating would wait for the batch with the lock held.

Two simultaneous requeues of one job: one wins; the other may now answer `diffusion.target_busy` instead of `diffusion.not_requeueable`.

## Gates

- `test/unit/ops_diffusion_queue.test.ts`: simultaneous requests for the last place (one user, several users, requeues), the refusals, attach, busy target, sweeper, a target mid-batch.
- `test/unit/diffusion_follow_stream_cap_native.test.ts`: the `diffuse` door.

**Fixture interaction (DEC-14b):** none; no fixture was edited.
