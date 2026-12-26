/**
 * RUN WITH NO AMBIENT READER (owner ruling E-1, WC-2026-12-24-info-widgets-show-everything).
 *
 * A widget shows the whole set to whoever may read the component_info, so no leaf below
 * it may narrow by the request's principal. The scope is opened HERE, outside `widgets/`:
 * nothing in that folder may name the ambient request (RDA-124,
 * info_widget_registry_tripwire), and this module never hands the principal out.
 */

import {
	currentRequestContext,
	type RequestContext,
	runWithRequestContext,
} from '../../security/request_context.ts';

/**
 * `fn` with the principal taken out of the request scope. The rest of the request — its
 * session, its ledgers — stays the caller's; `frontierRefusals` is created on demand, so
 * it is forwarded and never copied (request_context.ts).
 */
export function runWithNoReader<T>(fn: () => T): T {
	const request = currentRequestContext();
	if (request?.principal === undefined) return fn();
	const derived: RequestContext = {
		...request,
		principal: undefined,
		get frontierRefusals() {
			return request.frontierRefusals;
		},
		set frontierRefusals(refusals) {
			request.frontierRefusals = refusals;
		},
	};
	return runWithRequestContext(derived, fn);
}
