/**
 * dd_core_api::get_environment — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { ok } from '../../../errors/convert.ts';
import type { ActionHandler } from '../../handler_context.ts';

export const getEnvironmentAction: ActionHandler = async (_rqo, context) => {
	// The full client environment (PHP get_environment): page_globals +
	// plain_vars — the payload set_environment() injects (labels: page_globals.labels_version
	// → /api/v1/labels, WC-2026-11-07-labels-separate-resource).
	const { buildEnvironment } = await import('../../../resolve/environment.ts');
	// Seeded once by dispatchRqo; null for the unauthenticated environment read.
	const principal = context.principal ?? null;
	// buildEnvironment answers the `{result:{page_globals, plain_vars}, …}`
	// block that ALSO rides `start` as its `environment`
	// extension key; here its `result` is the data.
	const environment = await buildEnvironment(context.session, principal);
	return { status: 200, body: ok(environment.result, { requestId: context.requestId }) };
};
