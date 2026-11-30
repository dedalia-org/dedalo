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
