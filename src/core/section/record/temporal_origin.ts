/**
 * THE TEMPORAL ORIGIN (WC-059 addendum 2026-12-22) — the record a temporal
 * clone was seeded from, and the one reader of `source.temporal_origin`.
 *
 * WHY. tool_propagate_component_data seeds its clone with the STORED value of an
 * open record and saves it. The temporal door judges a picked set with the
 * insert law against its own re-persist baseline — the scratch row, empty for a
 * clone that opts into no scratch — so every stored link counted as a new pick,
 * and one that is no longer a legal pick (a term unmarked as selectable, a
 * target the component stopped declaring, a project the user left) refused the
 * whole save: the tool did not open, not even to delete that link everywhere.
 *
 * WHAT IT IS. "The stored value of THIS SAME (section_tipo, tipo) in record
 * <id>", as one more gate-0 baseline (relations/save.ts
 * RelationInsertContext.storedItems). The SERVER reads it; the client names an
 * id and nothing else, so only a link equal to a stored one is exempt.
 *
 * WHAT IT IS NOT. Never an address (a temporal instance still writes no record),
 * never a base the delta applies to, never stored in the scratch row.
 *
 * NO ORACLE. A record that does not exist, one outside the caller's scope and an
 * id that is no record address all answer the EMPTY baseline, so the save is
 * judged — and refused — exactly as with no origin at all.
 *
 * Gate: test/unit/relation_insert_target_native.test.ts ("a temporal clone names
 * its ORIGIN record"); the producers: test/unit/temporal_instance_tripwire.test.ts.
 */

import { chargeRequestBudget } from '../../api/request_budget.ts';
import { isTemporalSource, type RqoSource } from '../../concepts/rqo.ts';
import { canonicalizeStoredSectionId, int4RowIds } from '../../concepts/section_id.ts';
import { memoizedReadMatrixRecord } from '../../db/record_memo.ts';
import { resolveDataTipo } from '../../ontology/alias.ts';
import { getMatrixTableFromTipo } from '../../ontology/resolver.ts';
import { readComponentItems } from '../../resolve/component_data.ts';
import { ddoIsAuthorized, type Principal } from '../../security/permissions.ts';
import { principalCanAccessRecord } from '../../security/record_scope.ts';

/** The component whose stored value the origin record holds — the save's own. */
export interface TemporalOriginComponent {
	readonly componentTipo: string;
	readonly sectionTipo: string;
	readonly model: string;
}

/** The origin's record id; null when the source is not temporal or names no row a table can hold. */
function temporalOriginRecordId(source: RqoSource): number | null {
	if (!isTemporalSource(source)) return null;
	const [id] = int4RowIds([canonicalizeStoredSectionId(source.temporal_origin)]);
	return id ?? null;
}

/** An ordinary read's two judgements: the component grant, then the record scope. */
async function canReadOrigin(
	principal: Principal,
	component: TemporalOriginComponent,
	recordId: number,
): Promise<boolean> {
	return (
		(await ddoIsAuthorized(principal, component.sectionTipo, component.componentTipo)) &&
		(await principalCanAccessRecord(component.sectionTipo, recordId, principal, 'read'))
	);
}

/** The stored items under the component's DATA tipo (an alias stores under its target). */
async function storedItemsOf(
	component: TemporalOriginComponent,
	recordId: number,
): Promise<unknown[]> {
	const table = await getMatrixTableFromTipo(component.sectionTipo);
	if (table === null) return [];
	const record = await memoizedReadMatrixRecord(table, component.sectionTipo, recordId);
	if (record === null) return [];
	const dataTipo = await resolveDataTipo(component.componentTipo);
	return readComponentItems(record, dataTipo, component.model) ?? [];
}

/**
 * The re-persist baseline a temporal save's origin adds: the origin record's
 * stored items of the saved component, or [] (see NO ORACLE above). Asked ONCE
 * per save; the items are charged to the request's work budget.
 */
export async function readTemporalOriginItems(
	source: RqoSource,
	principal: Principal,
	component: TemporalOriginComponent,
): Promise<unknown[]> {
	const recordId = temporalOriginRecordId(source);
	if (recordId === null) return [];
	if (!(await canReadOrigin(principal, component, recordId))) return [];
	const items = await storedItemsOf(component, recordId);
	chargeRequestBudget(items.length, 'temporal.origin_baseline');
	return items;
}
