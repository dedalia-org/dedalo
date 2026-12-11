# WC-2026-12-11-run-door-rollback-ordered — the run door refuses on a tree an open code rollback ordered out

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/`
  RCY-078, the door half of WC-2026-12-11-update-run-rollback-order-and-previous-tree).
- **Decision:** Phase C remediation, workstream C8. DEC-12 gates:
  `test/unit/update_run_boot_state_machine_native.test.ts` (runDoorBlock: the ordered-out
  tree → `rollback_ordered`, the previous tree → null, after the human close → null),
  `test/unit/update_run_resume_native.test.ts` (the executor start door on the ordered-out
  tree → `update.refused` rule `rollback_ordered`, no journal written),
  `test/unit/update_status_run_door_native.test.ts` (the panel's `update_run` line =
  the door, this tree vs another tree, a later non-swapping run does not withdraw it),
  `test/unit/image_update_request_native.test.ts` (image request refused `rollback_ordered`,
  lock never taken, nothing written), `test/unit/client_update_code_render.test.ts`
  (label per refusal id).
- **Shape before (TS):** `runDoorBlock` (journal.ts) answered `restore_pending`,
  `journal_unreadable`, `run_in_flight`. A ROLLED_BACK_CODE run is terminal, so on the
  tree it ordered out the door was open: a new run (panel start, image request) put a fresh
  journal beside the order and ran its phases with the failed code.
- **Shape after (TS):** `runDoorBlock(root, booted = thisTree())` checks, after the unclosed
  restore, the open code-rollback order (`orderedRollback`, the same one the boot and
  `/health` read) against the tree the door runs on (`runsTargetTree`): reason
  `rollback_ordered` with that run's id and state. On the wire (review-diff AB4 — the
  first wording of this entry named two keys that never reach it): the executor start
  door answers `update.refused` (409, public) whose `message` is the new sentence —
  its `coordinates.rule: 'rollback_ordered'` is LOG-ONLY (no client may branch on it;
  `update.refused` declares no details_keys). The image request answers
  `update.image_request_refused` with the new closed-set id
  `details.refusal: 'rollback_ordered'` (worded by the panel's label
  `update_code_image_refused_rollback_ordered`, master + 17 catalogs). The panel's
  `update_run` readiness line reports detail `rollback_ordered/<run_id>/ROLLED_BACK_CODE`.
  The previous tree (another release/digest) is not blocked; `bun run update abort <note>`
  (closeRollback) withdraws the order.
- **Reason:** the order means "this tree is out"; only the supervisor's rollback or a human
  ends it — never a new run on the same tree.
- **Gate reconciliation:** TS-only; no parity fixture records run journals or the panel's
  run door. No re-harvest.
