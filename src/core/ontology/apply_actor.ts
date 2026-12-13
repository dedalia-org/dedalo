/**
 * THE ACTOR OF A WRITING RECONCILE APPLY (RCY-070 — the RCX-276 authoring rule
 * on the reconcile doors). A reconcile is run by a PERSON (the maintenance
 * operator, through reconcile_status; the CLI, which names the superuser
 * explicitly) or by the SYSTEM (a boot/interval schedule, a post-restore plan).
 * Its writes are attributed to — and judged under the grants of — the person
 * (ReconcileRunOptions.actorUserId), never silently to the superuser.
 *
 *  - {@link requireReconcileActor}: a definition whose apply only a person may
 *    start (schedule 'operator') refuses an apply with no actor — a wiring
 *    defect, `internal.invariant`, before anything is written.
 *  - {@link applyActorOrSystem}: a definition the SYSTEM may also apply
 *    (a boot schedule): no actor = the system run, the superuser NAMED here once.
 *
 * Gate: test/unit/maintenance_write_actor_native.test.ts.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { SUPERUSER_ID } from '../security/permissions.ts';

/** The actor of an operator-only apply; refused without one. */
export function requireReconcileActor(name: string, actorUserId: number | undefined): number {
	if (actorUserId === undefined || !Number.isInteger(actorUserId)) {
		throw new DedaloError('internal.invariant', {
			message: `reconcile '${name}': apply without an actor — its apply writes records, and every write is authored`,
		});
	}
	return actorUserId;
}

/** The actor of an apply the system may also run: the person, or the system user (a scheduled run). */
export function applyActorOrSystem(actorUserId: number | undefined): number {
	return actorUserId ?? SUPERUSER_ID;
}
