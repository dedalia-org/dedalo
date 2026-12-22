/**
 * request_config SQO FILTER EXPANSION (RELATIONS_SPEC.md §4) — the two
 * declarative sqo entries a relation config may carry, resolved at build
 * time into their live values:
 *
 * - `filter_by_list`: the autocomplete search-panel pre-filter fields. Each
 *   descriptor {section_tipo, component_tipo} expands to the component's
 *   SIMPLE context + its full datalist (list of selectable option values) so
 *   the client can render a filter dropdown. PHP
 *   component_relation_common::get_filter_list_data (:2375).
 *
 * - `fixed_filter`: SQO filter clauses pre-applied to every search this
 *   config executes. Three source types (PHP get_fixed_filter :2948):
 *     'fixed_dato'      embedded SQO filter objects, each validated against
 *                       the installed ontology (missing tipo → skipped);
 *     'component_data'  the search value resolves from live component data
 *                       reached through a ddo_map chain from the calling
 *                       record (multi-hop; rsc1214 is the live user);
 *     'hierarchy_terms' section_id IN-filters from a thesaurus subtree
 *                       (children flat or recursive via relations/children.ts;
 *                       the single live user is the test-bench portal test64).
 *
 * CACHING (the PHP use_cache=false rule): both expansions read LIVE record
 * data with no invalidation signal — PHP refuses to cache any request_config
 * carrying them. The TS build path recomputes per structure-context build
 * (no config-level cache exists), and the datalist behind filter_by_list has
 * its own explicitly-flushable cache; callers must never memoize a parsed
 * config item whose sqo carries either key.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { getSectionPermissions } from '../../security/permissions.ts';
import { scopeRecords } from '../../security/record_scope.ts';
import { currentPrincipal } from '../../security/request_context.ts';
import { getNode } from '../../ontology/resolver.ts';
import type { Principal } from '../../security/permissions.ts';
import {
	ddoFunctionName,
	readStoredComponentData,
	type WalkDdo,
	type WalkReader,
	walkComponentData,
} from '../component_data_walk.ts';

/**
 * The most ids ONE `hierarchy_terms` fixed_filter term may expand to.
 *
 * ARITHMETIC. The expansion becomes a single bound `integer[]` parameter, and
 * a picker's filter is a NARROWING device: a term whose subtree runs past
 * 50,000 records is not narrowing anything — it names a root where the author
 * meant a branch. 50,000 is well above every real branch a fixed_filter points
 * at and well below the 200,000-node ceiling the walk itself refuses at
 * (`relations/children.ts` CHILDREN_RECURSIVE_MAX_NODES), so this cap reports
 * a config mistake while the walk's cap reports a runaway subtree. Fixed, not
 * configurable: a bound an install can move is not a bound.
 */
export const HIERARCHY_TERMS_MAX_IDS = 50000;

/**
 * REFUSE an over-cap `hierarchy_terms` expansion. Exported so the bound is
 * gateable as arithmetic: the 50,000-id case cannot be built as records, and a
 * cap enforced only inside a branch no test can reach is not enforced.
 */
export function assertHierarchyTermsWithinCap(
	expanded: number,
	sectionTipo: string,
	sectionId: number,
): void {
	if (expanded <= HIERARCHY_TERMS_MAX_IDS) return;
	throw new DedaloError('ontology.invalid_node', {
		message:
			`fixed_filter hierarchy_terms: term ${sectionTipo}/${sectionId} expands to ${expanded} ` +
			`ids, past the ${HIERARCHY_TERMS_MAX_IDS} cap. Name a narrower term, or drop \`recursive\`.`,
		coordinates: { section_tipo: sectionTipo, section_id: sectionId },
	});
}

/** One filter_by_list descriptor as stored in the ontology. */
interface FilterByListDescriptor {
	section_tipo?: string;
	component_tipo?: string;
}

/**
 * Expand filter_by_list descriptors into {context, datalist} pairs (PHP
 * get_filter_list_data): context = the component's SIMPLE structure context
 * (no request_config — PHP context_type 'simple'), datalist = its full list
 * of option values in the request data lang.
 */
export async function expandFilterByList(
	descriptors: unknown,
	lang: string,
): Promise<{ context: unknown; datalist: unknown[] }[]> {
	const list = Array.isArray(descriptors) ? (descriptors as FilterByListDescriptor[]) : [];
	const expanded: { context: unknown; datalist: unknown[] }[] = [];
	for (const descriptor of list) {
		const componentTipo = descriptor?.component_tipo;
		const sectionTipo = descriptor?.section_tipo;
		if (typeof componentTipo !== 'string' || typeof sectionTipo !== 'string') continue;

		const { buildStructureContext } = await import('../../resolve/structure_context.ts');
		const context = await buildStructureContext({
			configFrom: { source: 'own', reason: 'search-panel-element' },
			tipo: componentTipo,
			sectionTipo,
			mode: 'edit',
			lang,
			...(await filterFieldPermissions(sectionTipo, componentTipo)),
			addRequestConfig: false, // PHP simple context omits request_config
		});

		// No owner RECORD: a search-panel filter field lists the vocabulary, not
		// one record's options. The principal scopes it inside getDatalist.
		const { getDatalist } = await import('../datalist.ts');
		const node = await getNode(componentTipo);
		const datalist = await getDatalist(
			componentTipo,
			node?.properties ?? null,
			{ section_tipo: sectionTipo, section_id: null },
			lang,
		);

		expanded.push({ context, datalist });
	}
	return expanded;
}

/**
 * A filter field's simple-context permissions: the CALLER's real level (PHP
 * builds the context through the component instance, get_permissions), not a
 * hard-coded 3 — and the principal, so the context's own principal-gated parts
 * match (the search panel's precedent, resolve/section_elements_context.ts).
 * No request principal (an internal build) keeps the old full level.
 */
async function filterFieldPermissions(
	sectionTipo: string,
	componentTipo: string,
): Promise<{ permissions: number; principal?: Principal }> {
	const principal = currentPrincipal();
	if (principal === undefined) return { permissions: 3 };
	const { getPermissions } = await import('../../security/permissions.ts');
	return { permissions: await getPermissions(principal, sectionTipo, componentTipo), principal };
}

/** One fixed_filter descriptor as stored in the ontology. */
interface FixedFilterDescriptor {
	source?: string;
	operator?: string;
	value?: unknown[];
}

interface FixedFilterComponentDataValue {
	q?: string;
	path?: unknown[];
	ddo_map?: WalkDdo[];
	q_operator?: unknown;
	search_section_id?: boolean;
	use_from_component_tipo?: boolean;
}

interface FixedFilterHierarchyTerm {
	section_id?: number | string;
	section_tipo?: string;
	recursive?: boolean;
}

async function expandFixedDatoItems(values: readonly unknown[]): Promise<unknown[]> {
	const items: unknown[] = [];
	for (const object of values) {
		const path = (object as { path?: { component_tipo?: string }[] } | null)?.path;
		const lastPath = Array.isArray(path) ? path[path.length - 1] : undefined;
		const lastTipo = lastPath?.component_tipo;
		if (
			typeof lastTipo === 'string' &&
			lastTipo !== 'section_id' &&
			(await getNode(lastTipo)) === null
		) {
			continue; // PHP: WARNING + skip
		}
		items.push(object);
	}
	return items;
}

function formatComponentDataItems(
	value: FixedFilterComponentDataValue,
	componentData: readonly unknown[],
): unknown[] {
	if (value.search_section_id === true) {
		// Join the resolved locators' section_ids for an IN-style lookup
		// (PHP :3092-3108) — emitted even when empty (q '').
		const joined = componentData
			.map((entry) => (entry as { section_id?: unknown } | null)?.section_id)
			.filter((id) => id !== undefined && id !== null)
			.join(',');
		return [{ q: joined, path: value.path }];
	}
	return componentData.map((entry) => {
		const searchData = { ...(entry as Record<string, unknown>) };
		if (value.use_from_component_tipo === false) {
			// biome-ignore lint/performance/noDelete: PHP unset — the key must be ABSENT in the emitted filter
			delete searchData.from_component_tipo;
		}
		return { q: searchData, path: value.path };
	});
}

async function expandComponentDataValue(
	value: FixedFilterComponentDataValue,
	callerSectionTipo: string,
	callerSectionId: number | string | null,
): Promise<unknown[]> {
	const ddoMap =
		value.ddo_map ??
		([
			{ tipo: value.q as string, parent: callerSectionTipo, section_tipo: callerSectionTipo },
		] as NonNullable<typeof value.ddo_map>);
	const initDdo = ddoMap.find((ddo) => ddo.parent === 'self' || ddo.parent === callerSectionTipo);
	// The leaf is the first ddo naming `q` — passed to the walker, never
	// written onto the (cached, ontology-owned) ddo as PHP's `last`.
	const leafDdo = ddoMap.find((ddo) => ddo.tipo === value.q);
	const componentData =
		initDdo !== undefined && callerSectionId !== null
			? await walkComponentData({
					ddoMap,
					start: initDdo,
					leaf: leafDdo,
					address: { section_tipo: callerSectionTipo, section_id: callerSectionId },
					read: fixedFilterReader,
				})
			: [];
	return formatComponentDataItems(value, componentData);
}

async function expandComponentDataItems(
	values: readonly unknown[],
	callerSectionTipo: string,
	callerSectionId: number | string | null,
): Promise<unknown[]> {
	const items: unknown[] = [];
	for (const rawValue of values) {
		const value = rawValue as FixedFilterComponentDataValue | null;
		if (value === null || typeof value?.q !== 'string') continue;
		items.push(...(await expandComponentDataValue(value, callerSectionTipo, callerSectionId)));
	}
	return items;
}

async function scopeHierarchyChildren(
	rawChildren: { section_tipo?: string; section_id: number | string }[],
	termSectionTipo: string,
	principal: ReturnType<typeof currentPrincipal>,
): Promise<{ section_tipo?: string; section_id: number | string }[]> {
	if (principal === undefined || rawChildren.length === 0) return rawChildren;
	return scopeRecords(
		principal,
		rawChildren.map((child) => ({
			section_tipo: child.section_tipo ?? termSectionTipo,
			section_id: Number(child.section_id),
		})),
	);
}

async function expandHierarchyTermItem(
	term: FixedFilterHierarchyTerm,
	getChildren: (
		id: number | string,
		sectionTipo: string,
	) => Promise<{ section_tipo?: string; section_id: number | string }[]>,
	getChildrenRecursive: (
		id: number | string,
		sectionTipo: string,
	) => Promise<{ section_tipo?: string; section_id: number | string }[]>,
	getSectionIdComponentTipo: (sectionTipo: string) => Promise<string | null>,
): Promise<unknown | null> {
	const sectionTipo = term.section_tipo as string;
	const principal = currentPrincipal();
	if (principal !== undefined && (await getSectionPermissions(principal, sectionTipo)) < 1) {
		return null;
	}
	const termId = term.section_id ?? 0;
	const rawChildren =
		term.recursive === true
			? await getChildrenRecursive(termId, sectionTipo)
			: await getChildren(termId, sectionTipo);
	const children = await scopeHierarchyChildren(rawChildren, sectionTipo, principal);
	assertHierarchyTermsWithinCap(children.length, sectionTipo, Number(termId));
	const idComponent = await getSectionIdComponentTipo(sectionTipo);
	return {
		q: children.map((child) => child.section_id).join(','),
		path: [
			{
				section_tipo: sectionTipo,
				component_tipo: idComponent,
				model: 'component_section_id',
				name: 'Id',
			},
		],
	};
}

/**
 * Expand fixed_filter descriptors into SQO filter clause groups (PHP
 * get_fixed_filter): each group wraps its resolved items in
 * {<operator>: [...]} (default '$or') and only non-empty groups survive.
 */
export async function expandFixedFilter(
	descriptors: unknown,
	callerSectionTipo: string,
	callerSectionId: number | string | null,
): Promise<Record<string, unknown[]>[]> {
	const list = Array.isArray(descriptors) ? (descriptors as FixedFilterDescriptor[]) : [];
	const groups: Record<string, unknown[]>[] = [];

	for (const descriptor of list) {
		const operator = descriptor?.operator ?? '$or';
		const source = descriptor?.source;
		let items: unknown[] = [];

		switch (source) {
			case 'fixed_dato': {
				// Embedded SQO filter objects; skip entries whose last path tipo is
				// not installed (PHP check_active_tld — allowlists pseudo tipo 'section_id').
				items = await expandFixedDatoItems(descriptor.value ?? []);
				break;
			}
			case 'component_data': {
				// A missing ddo_map means the data component lives in the CALLING section.
				items = await expandComponentDataItems(
					descriptor.value ?? [],
					callerSectionTipo,
					callerSectionId,
				);
				break;
			}
			case 'hierarchy_terms': {
				// Thesaurus-subtree filters (PHP get_hierarchy_terms_filter :2431), capped per term.
				const { getChildren, getChildrenRecursive } = await import('../children.ts');
				const { getSectionIdComponentTipo } = await import(
					'../../ontology/section_id_component.ts'
				);
				for (const rawTerm of descriptor.value ?? []) {
					const term = rawTerm as FixedFilterHierarchyTerm | null;
					if (term === null || typeof term.section_tipo !== 'string') continue;
					const item = await expandHierarchyTermItem(
						term,
						getChildren,
						getChildrenRecursive,
						getSectionIdComponentTipo,
					);
					if (item !== null) items.push(item);
				}
				break;
			}
			default:
				throw new DedaloError('ontology.invalid_node', {
					message: `expandFixedFilter: unknown fixed_filter source '${source}'`,
					coordinates: { fixed_filter_source: String(source) },
				});
		}

		if (items.length > 0) {
			groups.push({ [operator]: items });
		}
	}

	return groups;
}

/**
 * The fixed_filter READ POLICY for the shared ddo_map walker
 * (relations/component_data_walk.ts): a plain ddo reads its stored data; an
 * `fn` / `data_fn` ddo (PHP dispatches get_calculation_data) is UNCOVERED here
 * — no live fixed_filter uses it, and a silent empty filter would match more
 * than the author meant.
 */
const fixedFilterReader: WalkReader = async (ddo, address) => {
	const fn = ddoFunctionName(ddo);
	if (fn !== undefined) {
		throw new DedaloError('engine.uncovered_scope', {
			message: `resolveComponentDataRecursively: fn '${fn}' is not implemented (uncovered scope)`,
			coordinates: { fn: String(fn) },
		});
	}
	return readStoredComponentData(ddo.tipo, address, currentPrincipal());
};
