# WC-2026-11-30-health-update-run-terminal — /health's update_run says whether the run is over, and which phase runs

- **Date:** 2026-11-30 (RC deep audit RCX-040, server half; workstream W9 — the client half is W12's).
- **Shape before:** the anonymous `/health` `update_run` was `{state}`. The panel's post-restart
  poll derived "still running" from its own state list and gave up after 10 minutes without a
  state change — then read the new tree's version as "updated" while a long phase still ran.
- **Shape after:** `update_run` = `{state, terminal, phase?}`:
  - `terminal` (boolean) — `run/states.ts isTerminal(state)`, the SERVER's verdict that the run
    is over (CONFIRMED, REFUSED, FAILED_PRE_SWAP, ROLLED_BACK_CODE, NEEDS_DB_RESTORE, MANUAL).
    A poller keeps following while `terminal === false` and /health answers, whatever the
    duration; it renders a verdict only once `terminal === true`.
  - `phase` — `{kind, started}` of the phase journaled `running` (its release step kind:
    code / ontology / schema / data / ancillary…, and its ISO start), omitted between phases.
  The run id, target, `owns_boot` / `on_target` stay off the anonymous wire (review #17).
  `UpdateRunFacts` (boot_state.ts) carries both, filled by `run/production.ts runFactsOf`.
- **Compatibility:** additive keys; an older client ignores them (and keeps its deadline bug
  until the W12 client half lands).
- **Gates:** `test/unit/update_run_boot_state_machine_native.test.ts` (RCX-040: every RunState →
  `terminal` = isTerminal on the anonymous view; a running phase advertised; private keys
  absent), `health_boot_facts_native` (served shape).
- **Fixtures:** none.

## Addendum 2026-12-06 — the client half (RCX-040, lane W12)

The update panel's /health poller now reads `terminal`
(`client/dedalo/core/area_maintenance/widgets/update_code/js/update_code_phases.js`
`running_run_step`, `run_phase_since`):

- `terminal === false`: keep polling with NO deadline while /health answers (each answered
  tick moves only the server-gone deadline); show "still applying `<phase.kind>` since
  `<phase.started>`" (`update_code_still_applying`); never a version verdict.
- no `terminal` key (an older server): the state-list fallback; after 600 s without a new state
  the panel says the run is still running and to reopen later (`update_code_run_stalled`) —
  never `finish_success`, never `resolve_health_outcome`.
- `terminal === true` with a state the client does not know: the version verdict reads it.

Gate: `test/unit/client_update_code_render.test.ts` ('running update run … (RCX-040)').
