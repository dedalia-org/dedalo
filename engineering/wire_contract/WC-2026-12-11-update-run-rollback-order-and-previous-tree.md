# WC-2026-12-11-update-run-rollback-order-and-previous-tree — one policy for an ordered code rollback; the previous tree never drives a run

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/`
  RCY-078, RCY-080, RCY-396).
- **Decision:** Phase C remediation, workstream C8. DEC-12 gates:
  `test/unit/update_run_boot_state_machine_native.test.ts` (RCY-078: a later REFUSED /
  FAILED_PRE_SWAP / ontology-only run or a torn journal leaves the order red, unconfirmed;
  RCY-396: `/health` on_target through the engine's `runFactsOf`, a digest-bearing target),
  `test/unit/update_run_resume_native.test.ts` (RCY-080: the previous tree resuming a
  post-swap run ends it — NEEDS_DB_RESTORE past a crossing, ROLLED_BACK_CODE within one
  model — no phase runs, no confirm), `test/unit/update_run_state_machine_native.test.ts`
  (`booted_is_target`).
- **Shape before (TS):** `orderedRollback` read the NEWEST journal file only: any later
  journal (a run REFUSED at preflight, FAILED_PRE_SWAP, an ontology-only run, an
  unreadable file) withdrew a ROLLED_BACK_CODE order — `/health` green on the failed tree
  and its sentinel confirmed at the next boot. `resumeFrom` drove a run whose code phase
  had finished ok on whatever tree booted: the previous tree, put back by the supervisor
  mid-run, ran the target release's remaining phases, verified and confirmed.
  The post-verify list was `schema_clean, data_version, data_model, host_units`.
- **Shape after (TS):** the order is the newest run that SWAPPED code (code phase ok),
  read over every journal, ROLLED_BACK_CODE and unclosed; only a later code-swapping run
  or the human close (`bun run update abort`) withdraws it. The previous tree resuming a
  post-swap run closes the interrupted phase failed and ends the run by `failureExit`:
  ROLLED_BACK_CODE (maintenance restored, no second rollback ordered) or NEEDS_DB_RESTORE
  with its report (maintenance stays on). The post-verify list gains `booted_is_target`
  first (journal `verify[]`, `bun run update status`): a run with a code phase is VERIFIED
  only on its target tree (digest when recorded, else release). `runsTargetTree` lives in
  `run/journal.ts`; `runFactsOf(journal, booted?)` is the one on_target rule the drills read.
- **Amended 2026-12-22 (SEC7-221, G2-R1-update-1):** a run that ORDERS the rollback leaves
  maintenance ON (never lifted on the failed tree); the first boot of the tree that stays —
  the previous one, or the target a human kept with `update abort` — puts it back as it
  was before the run, once. New optional journal field `maintenance_restored: { at }`.
- **Reason:** a failed tree must never confirm itself, and old code must never apply a new
  release's database phases.
- **Gate reconciliation:** TS-only; no parity fixture records run journals or `/health`.
  No re-harvest.
