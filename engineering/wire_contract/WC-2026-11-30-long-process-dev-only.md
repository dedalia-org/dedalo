# WC-2026-11-30-long-process-dev-only — `unit_test.long_process_stream` is refused outside dev mode

- **Date:** 2026-11-30 (RCX-297; ledgered by W9 review2 S3-8 of 7503f78fbb^..ccb3ebb87b).
- **Shape before:** `widget_request` `unit_test.long_process_stream` was served everywhere
  (WC-2026-10-01-unit-test-widget-dev-gate: "available everywhere"); the panel rendered the
  long-process probe whatever `dev_mode` said.
- **Shape after:** with `DEDALO_DEV_MODE` off the action answers envelope v2 `ok:false`,
  `error.code` `maintenance.dev_mode_required` (409 conflict, operator disclosure) and submits NO
  job. With dev mode on: unchanged (the SSE stream). Client: `render_unit_test.js` renders
  `render_long_process()` only when `value.dev_mode === true` (a missing value fails closed).
- **Reason:** the probe submits a job on the maintenance job lane that code updates, ontology
  updates and backups wait for; any maintenance admin could fill that lane on an installation, as
  often as they liked. The production use the earlier entry gave (diagnosing proxy SSE buffering)
  is given up deliberately: every maintenance job already streams through the same SSE path, so a
  buffering proxy shows on the first real job's progress, and a development server runs the probe.
- **Supersedes:** the `long_process_stream` bullet of WC-2026-10-01-unit-test-widget-dev-gate.
- **Gates:** `test/unit/unit_test_dev_gate_native.test.ts` (dev mode off → refused, no job;
  the client renders the probe only behind `if (dev_mode) {`).
- **Fixtures:** none.
