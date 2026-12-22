/**
 * dd_core_api::get_ip_country — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

export const getIpCountryAction: ActionHandler = async (rqo, context) => {
	// Server-side IP→country resolution for the Activity (dd542) IP list view.
	// Replaces the former per-visitor browser fetch to a third-party service:
	// resolution is LOCAL and OFFLINE against the openly-licensed DB-IP
	// Country Lite database (src/core/geoip). Authenticated (dispatch gate) +
	// CSRF. Returns country_code:null for private/reserved/unresolved IPs (and
	// when the database is not loaded) so the client simply shows no flag.
	requirePrincipal(context);
	const options = (rqo.options ?? {}) as { ip?: unknown };
	const ip = options.ip;
	if (typeof ip !== 'string' || ip.length === 0 || ip.length > 64) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'options.ip must be a non-empty address of at most 64 characters',
		});
	}
	const { resolveCountry } = await import('../../../geoip/reader.ts');
	const resolved = resolveCountry(ip);
	return {
		status: 200,
		body: ok({ country_code: resolved?.country_code ?? null }, { requestId: context.requestId }),
	};
};
