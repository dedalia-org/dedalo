/**
 * dd_core_api::get_activity_metric — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { isAreaModel } from '../../../concepts/area.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { getPermissions } from '../../../security/permissions.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';

/** PHP safe_tipo grammar (shared/core_functions.php:2296). */
const SAFE_TIPO = /^[a-z]{2,}[0-9]+$/;

export const getActivityMetricAction: ActionHandler = async (rqo, context) => {
	// On-demand activity dataset for the area dashboard's timeline range
	// switch (client dashboard.js fetch_range → 3m/6m/1y). The dashboard READ
	// serves only activity_30d inline; wider ranges are fetched here so the
	// initial payload stays small. Gated IDENTICALLY to the dashboard read
	// (area/read.ts readDashboardArea): read permission > 0 on the area.
	const principal = requirePrincipal(context);
	const options = (rqo.options ?? {}) as { area_tipo?: unknown; range_days?: unknown };
	const areaTipo = options.area_tipo;
	if (typeof areaTipo !== 'string' || !SAFE_TIPO.test(areaTipo)) {
		throw new DedaloError('request.invalid_tipo', {
			message: 'get_activity_metric: invalid area_tipo',
		});
	}
	const { getModelByTipo } = await import('../../../ontology/resolver.ts');
	if (!isAreaModel((await getModelByTipo(areaTipo)) ?? '')) {
		throw new DedaloError('request.invalid_model', {
			message: 'get_activity_metric: not an area',
			coordinates: { tipo: areaTipo },
		});
	}
	const rangeDays = Number(options.range_days);
	const { ACTIVITY_RANGE_DAYS, getAreaActivityMetric } = await import('../../../area/dashboard.ts');
	if (!ACTIVITY_RANGE_DAYS.has(rangeDays)) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: `options.range_days must be one of ${[...ACTIVITY_RANGE_DAYS].join(', ')}`,
		});
	}
	// SEC: same permission boundary as the dashboard payload it extends.
	if ((await getPermissions(principal, areaTipo, areaTipo)) < 1) {
		throw new DedaloError('perm.denied', { coordinates: { section_tipo: areaTipo } });
	}
	const data = await getAreaActivityMetric(principal, areaTipo, rangeDays);
	return { status: 200, body: ok(data, { requestId: context.requestId }) };
};
