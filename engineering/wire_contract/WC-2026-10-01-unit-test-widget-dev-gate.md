# WC-2026-10-01-unit-test-widget-dev-gate — `unit_test` serves its dev posture and refuses the test-table reset outside dev mode

- **Date:** 2026-10-01 (owner decision: the panel's dev-only options must not be
  offered by a server that cannot honour them). Builds on WC-021.
- **Shape before (PHP / TS):**
  - catalog entry `unit_test`: `value: null`.
  - `widget_request` `unit_test.create_test_record`: always runs (TRUNCATE +
    canonical test3 restore, WC-021), whatever `DEDALO_DEV_MODE` says.
- **Shape after (TS):**
  - catalog entry `unit_test`: `value: { dev_mode: bool, harness_available:
    bool, harness_missing: string[] }` (`unitTestPosture`, eager, fail-soft to
    `null` like every eager value). `harness_missing` = the registry's
    `devOnly` client libs (mocha, chai) that `resolveClientLibPath` cannot
    serve; empty when dev mode is off.
  - `create_test_record` with `DEDALO_DEV_MODE` off: `ok:false`,
    `maintenance.dev_mode_required` (409, operator disclosure), nothing
    written. With dev mode on: unchanged (WC-021).
  - `long_process_stream`: unchanged, available everywhere (it touches no data;
    it diagnoses proxy SSE buffering, useful on production installs).
    **Corrected 2026-11-30:** refused outside dev mode since RCX-297 — see
    WC-2026-11-30-long-process-dev-only.
  - client: "Open JS unit test" + the test list render only when
    `harness_available === true`; the reset form only when `dev_mode === true`;
    otherwise an info line says why. A null value hides both (fail closed).
- **Reason:** a production install (`bun install --production`: the Dockerfile
  default target, the code updater) has no mocha/chai even with dev mode on, so
  the runner page died on JSON 404s ("MIME type ('application/json') is not a
  supported stylesheet MIME type"); and the matrix_test reset is a
  development-server action an admin could reach by POST regardless of the UI.
- **Gate reconciliation:** `test/parity/widgets_differential.test.ts` already
  EXCLUDES `value` from the catalog diff (per-widget payloads) — no change.
  TS ground truth: `test/unit/unit_test_dev_gate_native.test.ts` (posture vs the
  on-disk probes, eager value = posture, the refusal and its position before
  the reset, the client render gates).
- **Fixture interaction (DEC-14b):** NO re-harvest; the frozen PHP fixtures
  carry `value: null` for this widget, which the catalog gate does not compare.

## Addendum 2026-10-09 — the reset refuses where the test3 playground does not exist

- **Why:** installer unification A2 made the install seed CORE-ONLY — an
  installation receives no `test` TLD and no test3 records (the playground is
  the SUITE database's, built by `bun run test:db:setup`). On a dev server
  running an installation's database, `create_test_record` would TRUNCATE
  `matrix_test` and write records no ontology node describes.
- **Shape after (TS):** `create_test_record` with `DEDALO_DEV_MODE` on and no
  `dd_ontology` row for the test3 section: `ok:false`,
  `maintenance.action_refused` (400, public), `publicMessage` naming the cause
  and the remedy ("The test TLD is not installed on this database: the test3
  playground exists only in the suite database (bun run test:db:setup, browse
  it with bun run test:client:server). Nothing was written."), coordinates
  `{widget_action: 'unit_test.create_test_record'}`. Checked AFTER the dev-mode
  refusal and BEFORE the reset. With the node present: unchanged (WC-021).
- **Gate:** `test/unit/unit_test_dev_gate_native.test.ts` — dev mode ON, the
  test3 node deleted inside a rolled-back transaction: the refusal code, the
  remedy in the public message, `matrix_test` row count unchanged; source order
  dev-mode guard → installed guard → reset.
- **Fixture interaction (DEC-14b):** none (no frozen fixture exercises the
  action on a database without the node).

## Addendum 2026-12-11 — the reset refuses on a database without the suite marker

- **Why:** RCY-390 made the reset door itself (`resetTestSection`,
  `src/core/test_data/seed.ts`) ask the suite marker. A dev database still
  carrying test3 from before installer unification, but no marker row, then
  answered `ok:false`, `internal.invariant` (500, operator disclosure, registry
  text only) — the remedy stayed in the log.
- **Shape before:** (since RCY-390) `internal.invariant`, 500. (Before RCY-390)
  `{data: true}` — the reset ran on an unmarked database.
- **Shape after (TS):** with `DEDALO_DEV_MODE` on, the test3 node present and NO
  marker row: `ok:false`, `maintenance.action_refused` (400, public),
  `publicMessage` "This database carries no suite marker: it is not the suite
  database, and the test3 playground is reset only there (bun run
  test:db:setup, browse it with bun run test:client:server). Nothing was
  written.", coordinates `{widget_action: 'unit_test.create_test_record'}`.
  ABSENCE only: a marker naming another database (a misrouted restore) or a
  forged one is NOT relabelled — it answers the marker module's own
  `internal.invariant` alarm. Order: dev-mode → test TLD installed → marker →
  reset.
- **Gate:** `test/unit/unit_test_dev_gate_native.test.ts` — marker deleted in a
  rolled-back transaction → `maintenance.action_refused`, `matrix_test`
  unchanged; marker `database_name` rewritten in a rolled-back transaction →
  `internal.invariant` naming the other database, `matrix_test` unchanged;
  source order dev-mode → installed → marker → reset.
- **Fixture interaction (DEC-14b):** none.
