/**
 * dd_core_api::count — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import type { Rqo } from '../../../concepts/rqo.ts';
import { hostRecordId } from '../../../concepts/section_id.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import {
	countInverseReferences,
	type RelatedLocatorFilter,
} from '../../../search/search_related.ts';
import { countIndexationRows } from '../../../section/indexation_grid.ts';
import { withTimeMachineReadScope } from '../../../section/list_definitions/time_machine_list.ts';
import { gateTimeMachineRead } from '../../../section/read_facade.ts';
import { linkSearchReadFloor } from '../../../security/link_search.ts';
import type { Principal } from '../../../security/permissions.ts';
import { rowScopeFor } from '../../../security/record_scope.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';
import type { ApiResult } from '../../response.ts';
import {
	asksTermBranch,
	gateIndexationTerms,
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
	// The same read floor the rows read applies (SEC-1), from the same function
	// and the same rqo: a count that refused what the page served would paginate
	// a different set, and a link search is counted over the rows it lists
	// (security/link_search.ts, WC-2026-12-30-link-targets-not-project-scoped).
	const readFloor = await linkSearchReadFloor(principal, rqo, targetSearchScope);
	const total = await readSource.count(sqo, principal, readFloor);
	return { status: 200, body: ok({ total }, { requestId: context.requestId }) };
}

/** A related count that asks for the ROWS of an indexation list, not for records. */
const asksGridTotal = (sqo: Rqo['sqo']): boolean => asksTermBranch(sqo) || sqo?.breakdown === true;

/**
 * The total of an opened indexation list (WC-2026-12-26-indexation-grid-branch): the POINTERS
 * get_indexation_grid cuts its pages from, for the same source, terms and sections, behind
 * the same gate. `breakdown: true` asks for it — one per locator, never one per record — and
 * `children_recursive` implies it. `group_by` is not read: the list has one total.
 */
async function countIndexationGrid(rqo: Rqo, principal: Principal): Promise<{ total: number }> {
	const { section_tipo: sectionTipo, section_id, tipo } = rqo.source ?? {};
	const sectionId = hostRecordId(section_id);
	if (!sectionTipo || !tipo || sectionId === null) {
		throw new DedaloError('request.invalid_source', {
			message:
				'count: the total of an indexation list needs source section_tipo, section_id and tipo',
		});
	}
	const term = { section_tipo: sectionTipo, section_id: sectionId };
	const sqo = {
		section_tipo: rqo.sqo?.section_tipo,
		filter_by_locators: await gateIndexationTerms(rqo.sqo, term, principal),
	};
	return { total: await countIndexationRows({ sectionTipo, sectionId, tipo, sqo }) };
}

/**
 * Inverse-reference count (mode 'related', relation_list paginator): gate on the HOST
 * record's section (the filter locators), since the targets are 'all' by design (D3 — the
 * same host gate as read's Gate B). The total is the related search's own SCOPED question
 * (D1): the owners this caller may see, counted in SQL through the one record-scope
 * predicate the page and the past-the-page probe use — never an owner enumeration filtered
 * here (related_scope_equivalence_native).
 */
async function countRelated(rqo: Rqo, principal: Principal): Promise<unknown> {
	const sqoRelated = rqo.sqo as {
		filter_by_locators?: RelatedLocatorFilter[];
		section_tipo?: string[] | 'all';
		group_by?: string[];
	};
	if (asksGridTotal(rqo.sqo)) return countIndexationGrid(rqo, principal);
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
	return countInverseReferences(locators, {
		sectionTipos,
		groupBy: sqoRelated.group_by,
		scope: rowScopeFor(principal),
	});
}

export const countAction: ActionHandler = async (rqo, context) => {
	// Record total for a search (PHP dd_core_api::count :1592): the SQO
	// runs with full_count=true; the same permission gates + projects
	// ACL as read apply.
	const principal = requirePrincipal(context);
	if (rqo.sqo === undefined) {
		throw new DedaloError('request.invalid_source', { message: 'count: rqo.sqo is required' });
	}

	if ((rqo.sqo as { mode?: string }).mode === 'related') {
		const counted = await countRelated(rqo, principal);
		return { status: 200, body: ok(counted, { requestId: context.requestId }) };
	}

	// The same ONE TM scope and the same decision as read
	// (WC-2026-10-22-tm-scope-whole-request): a count must give the answer
	// the read gives, or the paginator either leaks a history total the read
	// refuses or refuses what the read serves. The scope matters when the
	// SQO targets dd15 itself: Gate B then asks the dd15 floor.
	const sqo = rqo.sqo;
	return withTimeMachineReadScope(sqo, () => countGatedRows(rqo, sqo, context, principal));
};
