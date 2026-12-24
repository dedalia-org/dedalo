# WC-2026-12-23-maintenance-switch-held-under-update — maintenance mode is not turned off under an update

- **Date:** 2026-12-23 (RDA-379).

## Shape before

`check_config.set_maintenance_mode {value: false}` answered `data: true` for the superuser at
any time, also while an update run was in flight or a destructive operation was rewriting the
database.

## Shape after

- `{value: false}` answers the error `update.refused` (the door table's own code) while

    - an update run is in flight, between its processes too: the readable journal answers
      (`coordinates.rule` `run_in_flight`), and a torn journal beside it hides nothing;
    - another operation holds the update lock (`coordinates.rule` `run_locked`);
    - since 2026-12-24 (RDA-1197): an image update of a Docker installation is requested or
      claimed by the host (`coordinates.rule` `image_update_outstanding`, the code the update
      doors already answer). It writes no journal and holds no lock. Cancelling the request
      gives the switch back.

- Since 2026-12-24 (RDA-1543) the switch HOLDS the update lock until the mode is written: a
  destructive operation that starts in between is refused `run_locked`.
- `{value: true}` is never refused by this rule. A finished run's open order (a database
  restore, a code rollback) does not hold the switch either.
- The success shape is unchanged.
- An update run asserts maintenance mode before every phase, and `updateCode` checks it again
  right before the swap (`maintenance.mode_required`).

## Reason

Editors would save into a database being rewritten, and a restore from the run's backup would
lose what they saved.

## Fixture interaction (DEC-14b)

None: no parity fixture calls the action. Gates:
`test/unit/update_door_precondition_class_tripwire.test.ts` (RDA-379, RDA-1197),
`test/unit/update_run_resume_native.test.ts`, `test/unit/code_update.test.ts`.
