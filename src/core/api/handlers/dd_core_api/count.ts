/**
 * dd_core_api::count — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import type { Rqo } from '../../../concepts/rqo.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { withTimeMachineReadScope } from '../../../section/list_definitions/time_machine_list.ts';
import { gateTimeMachineRead } from '../../../section/read_facade.ts';
import type { Principal } from '../../../security/permissions.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';
import type { ApiResult } from '../../response.ts';
import {
	gateReadSource,
	gateReadTargets,
	gateRelatedHosts,
	RELATED_ALL_SECTIONS,
} from '../core_read_gates.ts';

/**
 * The generic count behind the read's gates: Gate B on every SQO target, then
 * the §7.4 Time Machine admission gate (a no-op for a non-TM SQO) — the same
 * decision the read takes. Runs inside the request's TM scope.
 */
async function countGatedRows(
	rqo: Rqo,
	clientSqo: NonNullable<Rqo['sqo']>,
	context: Parameters<ActionHandler>[1],
	principal: Principal,
): Promise<ApiResult> {
	// Gate B — the SAME function the read takes (a scoped target search, owner
	// decision (h), is admitted or refused alike at both doors).
	const { targetSearchScope } = await gateReadTargets(
		{ sqo: clientSqo, source: rqo.source, show: rqo.show, search: rqo.search, choose: rqo.choose },
		principal,
	);
	await gateTimeMachineRead(rqo, principal);
	// The read STRATEGY owns counting: the default matrix source runs the
	// SQO full_count; the dd15 TM source counts matrix_time_machine with the
	// same scoping as its read (pagination parity — the generic SQO count
	// would hit the wrong table).
	const { sanitizeClientSqo } = await import('../../../concepts/sqo.ts');
	const { pickReadSource } = await import('../../../section/read_source.ts');
	const sqo = sanitizeClientSqo(structuredClone(clientSqo) as Record<string, unknown>);
	const readSource = await pickReadSource((clientSqo as { mode?: string }).mode);
	// The same subdatum read floor the rows read applies (SEC-1): a count
	// that refused what the page served would paginate a different set.
	const { subdatumReadFloor, withScopedPairs } = await import('../../../security/read_floor.ts');
	const readFloor = withScopedPairs(
		await subdatumReadFloor(principal, rqo.source),
		targetSearchScope,
	);
	const total = await readSource.count(sqo, principal, readFloor);
	return { status: 200, body: ok({ total }, { requestId: context.requestId }) };
}

export const countAction: ActionHandler = async (rqo, context) => {
	// Record total for a search (PHP dd_core_api::count :1592): the SQO
	// runs with full_count=true; the same permission gates + projects
	// ACL as read apply.
	const principal = requirePrincipal(context);
	if (rqo.sqo === undefined) {
		throw new DedaloError('request.invalid_source', { message: 'count: rqo.sqo is required' });
	}

	// Inverse-reference count (mode 'related', relation_list paginator):
	// gate on the HOST record's section (the filter locators), since the
	// targets are 'all' by design (D3 — the same host gate as read's Gate B).
	// The total is the related search's own SCOPED question (D1): the owners
	// this caller may see, counted in SQL through the one record-scope
	// predicate the page and the past-the-page probe use — never an owner
	// enumeration filtered here (related_scope_equivalence_native).
	if ((rqo.sqo as { mode?: string }).mode === 'related') {
		const sqoRelated = rqo.sqo as {
			filter_by_locators?: { section_tipo?: string }[];
			section_tipo?: string[] | 'all';
			group_by?: string[];
		};
		// Read's Gate A too (no-op without source.tipo): count and read decide alike.
		await gateReadSource(rqo.source, principal);
		await gateRelatedHosts(rqo.sqo, principal);
		const locators = Array.isArray(sqoRelated.filter_by_locators)
			? sqoRelated.filter_by_locators
			: [];
		const sectionTipos = Array.isArray(sqoRelated.section_tipo)
			? sqoRelated.section_tipo.includes(RELATED_ALL_SECTIONS)
				? ('all' as const)
				: sqoRelated.section_tipo
			: ('all' as const);
		const { countInverseReferences } = await import('../../../search/search_related.ts');
		const { rowScopeFor } = await import('../../../security/record_scope.ts');
		const result = await countInverseReferences(locators as never, {
			sectionTipos,
			groupBy: sqoRelated.group_by,
			scope: rowScopeFor(principal),
		});
		return { status: 200, body: ok(result, { requestId: context.requestId }) };
	}

	// The same ONE TM scope and the same decision as read
	// (WC-2026-10-22-tm-scope-whole-request): a count must give the answer
	// the read gives, or the paginator either leaks a history total the read
	// refuses or refuses what the read serves. The scope matters when the
	// SQO targets dd15 itself: Gate B then asks the dd15 floor.
	const sqo = rqo.sqo;
	return withTimeMachineReadScope(sqo, () => countGatedRows(rqo, sqo, context, principal));
};
