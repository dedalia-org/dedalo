# WC-2026-12-17-diffusion-table-too-wide — a live table past the row-size limit is refused as `diffusion.table_too_wide`, public, its cause on the wire

- **Date:** 2026-12-17 (Phase C re-audit, Z6: RCZ-181 review fold — review-diff of the Z6 range #2).
- **Decision:** none new — the `diffusion.value_rejected` / `diffusion.plan_compile_failed`
  posture (the operator authored the config; the cause list IS the fix, so it is public) applied
  to the live-table row-width refusal RCZ-181 added.
- **Shape before → after** (the persisted job `result`, the follow stream's terminal chunk, the
  report model):
  - RCZ-181 as first landed: `error.code` `diffusion.invalid_target` (category `caller`, 400,
    disclosure `operator`) → the wire message was the generic "The publication target does not
    match the writer"; the table, the columns to add and the retired live columns stayed in the
    log-only `message`. → `error.code` `diffusion.table_too_wide` (caller, 400, `public`,
    not retryable; label `error_diffusion_table_too_wide`), `error.message` = the full cause
    (sql_generator.ts liveRowSizeMessage): "table '<table>' (<tipo>): adding <columns> would
    make the LIVE row N bytes, past MariaDB's 65535 — published tables only grow, and the live
    table still holds columns the plan no longer declares: f_0 varchar(1000), …. Drop those
    columns on the target (or drop the table and re-publish); nothing was altered". The list is
    EVERY live column the plan no longer declares (section_id/lang excluded), unranked and
    uncapped; none → "(none — reduce the plan’s varchar widths)".
  - Before RCZ-181 (the pre-fix behaviour): errno 1118 at the ALTER, a half-applied evolution,
    surfaced as an untyped `diffusion.run_failed`.
  - Unchanged: the compile-time twin (a PLAN past the limit) stays a `diffusion.plan_compile_failed`
    cause line; `diffusion.invalid_target` keeps its other throw sites (wrong target kind).
- **Reason:** the refusal exists to tell the operator which retired columns to drop; under
  `operator` disclosure its reader saw only a mislabelled generic sentence.
- **Gate reconciliation:** `test/unit/diffusion_row_size_native.test.ts` (RCZ-181 leg) asserts the
  code and that `failedJobResult` — what the runner persists — carries the retired column in
  `error.message`; mutant (no `publicMessage`) red. No parity gate covers a MariaDB DDL refusal;
  no re-harvest.
