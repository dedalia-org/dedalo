# WC-2026-12-20-post-restore-dependency-deferred — a post-restore apply step waits for the step it derives from

- **Date:** 2026-12-20 (code-health register P2-17).

## Shape before

The restore door's report (`reconcile`, `src/core/reconcile/post_restore.ts` `PostRestoreReport`)
was `{steps, held, failed}`; each step `{name, apply, report, error, durationMs}`, `apply` being
the plan's verdict. `media_copy` (apply) ran after `media_index` (apply) whatever
`media_index` answered.

## Shape after

- The report gains `deferred: string[]` — apply steps run DRY because a dependency did not
  complete. Every deferred step is also in `held`.
- Each step gains `deferredBy: string | null` — the dependency that did not complete. `apply`
  is now how the step RAN: a deferred apply step says `false`.
- A plan step may declare `dependsOn` (earlier apply steps). `media_copy` depends on
  `media_index`. A dependency is complete when it ran its apply with no throw, no `deferred`,
  no `refused`, and no drift left unapplied.

## Reason

`media_copy` pushes the `pub/` tree that `media_index` re-derives. Pushing it when the
re-derivation threw or was postponed sends the pre-restore state to public hosts and reports
the copy as done.

## Fixture interaction (DEC-14b)

None: no parity fixture covers the restore door. Gate:
`test/unit/post_restore_dependency_native.test.ts` (D1–D5); `test/unit/restore_door_native.test.ts`
pins the report shape.
