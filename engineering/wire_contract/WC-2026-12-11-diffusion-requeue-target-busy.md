# WC-2026-12-11-diffusion-requeue-target-busy — `requeue_job` refused with 409 `diffusion.target_busy` while the target runs

- **Surface:** `diffusion_server_control` widget action `requeue_job`
  (`src/diffusion/jobs/queue.ts` `requeueTerminalJob`, RCY-252 / RCX-208).
- **Before:** requeueing a failed / cancelled / interrupted job while another
  run of the same element + section was queued or running hit the partial unique
  index (one active run per target) untyped — HTTP 500 `internal.unexpected`.
- **After:** the same state answers HTTP 409 `diffusion.target_busy`
  (`retryable: true`, public message), the code the enqueue door already
  answers for a busy target. Nothing is requeued; the terminal row is unchanged.
- **Reason:** a busy target is an expected, retryable state the operator can act
  on (wait, or cancel the active run), not a server fault; one code for one
  condition across both doors.
- **Gate reconciliation:** `test/unit/queue_fence_native.test.ts` (the RCX-208
  legs: requeue under an active run → `diffusion.target_busy`, row untouched).
  TS-native widget action: no oracle fixture replays it, no re-harvest.
- **Fixture interaction (DEC-14b):** none.
