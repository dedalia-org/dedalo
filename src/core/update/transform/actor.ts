/**
 * The ACTOR of an executing transform — the operator who ran it.
 *
 * A transform's writes are record writes: the chokepoint's observer obligation
 * (record_write.ts afterRecordWrite) carries the actor its recomputes and their
 * Time Machine rows are attributed to. The one production door
 * (move_common.ts submitTransformJob) runs the executor inside a job that pins
 * the submitter's principal, so the actor is a fact the run holds. A run with NO
 * principal is a caller that lost it (a script, a future runner hook): REFUSED
 * before any write, never stamped as a constant user (REQUEST_ISOLATION Rule 2;
 * the S1-16 "actor -1" audit class). Dry runs write nothing and ask for none.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { currentPrincipal } from '../../security/request_context.ts';

/** The acting user id, or `update.refused` (rule `<door>_no_principal`) when the run has none. */
export function transformActorUserId(door: string): number {
	const principal = currentPrincipal();
	if (principal === undefined) {
		throw new DedaloError('update.refused', {
			message: `${door}: no acting principal — a transform's writes are attributed to the operator who ran it`,
			coordinates: { rule: `${door}_no_principal` },
		});
	}
	return principal.userId;
}
