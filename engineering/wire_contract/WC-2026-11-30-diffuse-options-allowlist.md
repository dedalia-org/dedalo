# WC-2026-11-30-diffuse-options-allowlist — `diffuse` options: an allowlist, and `stub_run` refused outside tests

- **Date:** 2026-11-30 (deep RC audit 2026-11-29, W7: RCX-057; review #9 of 2b81fe9749..5187eb29d3).
- **Decision:** the runner options a `dd_diffusion_api` `diffuse` request stores are built by rule
  (`src/diffusion/jobs/runner_options.ts runnerOptionsFor`), never copied from the request.
- **Shape before → after** (request `options`, the stored job `spec.options`):
  - **Stored options.** The client's object minus two denied keys. → ONLY `levels` (a positive
    integer, clamped to the server ceiling; anything else absent), `skip_publication_state_check`
    (a global administrator's literal `true` only) and `stub_run` (below). Every other key is
    ignored — accepted, not stored. `type`, `total`, `process_id` keep their own request
    meanings (format, display estimate, client process id) and are not runner options.
  - **`stub_run: true` outside a test process.** Was dropped silently, so the request ran a REAL
    publication. → **`400`** `request.invalid_options` ("stub_run is a test-suite harness: it is
    refused outside a test process"), nothing enqueued. A non-literal value (`"true"`) is not the
    harness and is ignored. The runner still refuses a stored `stub_run` outside a test process
    (job `failed`, `internal.invariant`).
- **Compatibility:** none carried; no production client sends `stub_run`.
- **Gates:** `test/unit/diffusion_scope_tripwire.test.ts` DIFF-B (allowlist, the 400 for admin
  and reader, the literal-only rule, the runner's refusal of a stored one — moved there from
  `diffusion_runner_options.test.ts` 2026-11-30, W7 review 3 #3, so they run in verify's
  tripwire stage), `test/unit/diffusion_diffuse_scope_native.test.ts` (the door stores what the
  allowlist builds), `test/unit/diffusion_runner_native.test.ts` (the runner's refusal).
