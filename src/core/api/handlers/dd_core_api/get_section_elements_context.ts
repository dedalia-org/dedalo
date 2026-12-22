/**
 * dd_core_api::get_section_elements_context — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { ok } from '../../../errors/convert.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const getSectionElementsContextAction: ActionHandler = async (rqo, context) => {
	// The edit-mode search-filter panel's element list (PHP dd_core_api::
	// get_section_elements_context). Authenticated read; permissions are
	// ALWAYS enforced server-side (the client skip_permissions flag is
	// ignored). Returns the "simple" structure-context set per section.
	const principal = requirePrincipal(context);
	const { buildSectionElementsContext } = await import(
		'../../../resolve/section_elements_context.ts'
	);
	const result = await buildSectionElementsContext(
		principal,
		(rqo.options ?? {}) as Record<string, unknown>,
	);
	return { status: 200, body: ok(result, { requestId: context.requestId }) };
};
