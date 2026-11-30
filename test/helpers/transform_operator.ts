/**
 * Run a transform executor AS AN OPERATOR — the principal its one production
 * door (move_common.ts submitTransformJob, a job pinning the submitter's
 * principal) always provides. An executing transform with no principal is
 * refused (src/core/update/transform/actor.ts), so a gate driving an executor
 * directly runs it here. The operator is root (-1), the suite's maintenance
 * user; a gate that needs a different actor builds its own context.
 */

import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';

export async function asTransformOperator<T>(fn: () => Promise<T>, userId = -1): Promise<T> {
	const principal = await resolvePrincipal(userId);
	return runWithRequestContext(
		{ principal, session: null, requestId: 'transform_gate', clientIp: '127.0.0.1' },
		fn,
	);
}
