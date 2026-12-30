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

import { canonicalizeStoredSectionId, isSectionId } from '../../concepts/section_id.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { getNode } from '../../ontology/resolver.ts';
import { getSectionIdComponentTipo } from '../../ontology/section_id_component.ts';
import type { Principal } from '../../security/permissions.ts';
import { getSectionPermissions } from '../../security/permissions.ts';
import { scopeRecords } from '../../security/record_scope.ts';
import { currentPrincipal } from '../../security/request_context.ts';
import { getChildren, getChildrenRecursive } from '../children.ts';
import {
	ddoFunctionName,
	principalMayReadComponent,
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
		// one record's options. It is a LINK list like any other (getDatalist's
		// default reach, WC-2026-12-30-link-targets-not-project-scoped): a reader of
		// the field may use any target as a filter value; their dd478 list, the
		// Users rule and a preset's owner still narrow it inside getDatalist.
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

/**
 * An id-list clause (RDA-154): "one of these records". An EMPTY list names no record,
 * so the clause matches none; `q ''` is what the search reads as NO condition, and the
 * clause it stood for would vanish and offer the whole section.
 */
function idListClause(ids: readonly unknown[], path: unknown, sectionTipo: string): unknown {
	return ids.length === 0 ? matchNothing(sectionTipo) : { q: ids.join(','), path };
}

function formatComponentDataItems(
	value: FixedFilterComponentDataValue,
	componentData: readonly unknown[],
	/** The section the filter searches when the value's own path names none. */
	sectionTipo: string,
): unknown[] {
	if (value.search_section_id === true) {
		// Join the resolved locators' section_ids for an IN-style lookup (PHP :3092-3108).
		const ids = componentData
			.map((entry) => (entry as { section_id?: unknown } | null)?.section_id)
			.filter((id) => id !== undefined && id !== null);
		return [idListClause(ids, value.path, pathSectionOf(value, sectionTipo))];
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

/**
 * WHO RECEIVES the expanded clauses.
 *  - 'reader': the config is SENT to the caller, so a value they may not read is
 *    withheld (SEC7-084: component grant, project / dd478 scope).
 *  - 'server': the clauses only narrow a search this server runs (the option
 *    list of a select — relations/datalist.ts); nothing of them is emitted, and
 *    the values are read as stored: a reader without a grant on the filter's
 *    source still gets the list THIS record allows.
 */
export type FixedFilterAudience = 'reader' | 'server';

/** The principal a withheld value is judged for; undefined = nothing is withheld. */
type FixedFilterReader = Principal | undefined;

/** One descriptor's clauses, and whether any value was withheld from the reader. */
interface ExpandedItems {
	items: unknown[];
	withheld: boolean;
}

/**
 * A clause no record matches (ids start at 1), standing for a withheld value.
 * WITHHELD IS NOT EMPTY: a clause that vanishes with its value un-narrows the
 * list — the reader is offered, and can save, what the ontology excludes here.
 */
function matchNothing(sectionTipo: string): unknown {
	return {
		q: '0',
		path: [
			{
				section_tipo: sectionTipo,
				component_tipo: 'section_id',
				model: 'component_section_id',
				name: 'Id',
			},
		],
	};
}

/** The section a value's path starts at — the section the filter searches. */
function pathSectionOf(value: FixedFilterComponentDataValue, fallback: string): string {
	const first = Array.isArray(value.path) ? value.path[0] : undefined;
	const sectionTipo = (first as { section_tipo?: unknown } | null | undefined)?.section_tipo;
	return typeof sectionTipo === 'string' ? sectionTipo : fallback;
}

/**
 * Whether the caller's id addresses a record: not null, not the virtual row 0, not
 * a client token ('search_1', a temporal id).
 */
function isOwnerRecord(sectionId: number | string | null): sectionId is number | string {
	const id = canonicalizeStoredSectionId(sectionId);
	return isSectionId(id) && id > 0;
}

async function expandComponentDataValue(
	value: FixedFilterComponentDataValue,
	callerSectionTipo: string,
	callerSectionId: number | string | null,
	reader: FixedFilterReader,
): Promise<ExpandedItems> {
	// NO OWNER RECORD is not A RECORD WITHOUT A LINK (RDA-632): with no record
	// there is nothing to narrow by, so the value adds no clause (DatalistOwner's
	// contract: the search panel, a temporal form, a widget's vocabulary).
	if (!isOwnerRecord(callerSectionId)) return { items: [], withheld: false };
	const ddoMap =
		value.ddo_map ??
		([
			{ tipo: value.q as string, parent: callerSectionTipo, section_tipo: callerSectionTipo },
		] as NonNullable<typeof value.ddo_map>);
	const initDdo = ddoMap.find((ddo) => ddo.parent === 'self' || ddo.parent === callerSectionTipo);
	// The leaf is the first ddo naming `q` — passed to the walker, never
	// written onto the (cached, ontology-owned) ddo as PHP's `last`.
	const leafDdo = ddoMap.find((ddo) => ddo.tipo === value.q);
	const source = fixedFilterSource(reader);
	const componentData =
		initDdo !== undefined
			? await walkComponentData({
					ddoMap,
					start: initDdo,
					leaf: leafDdo,
					address: { section_tipo: callerSectionTipo, section_id: callerSectionId },
					read: source.read,
				})
			: [];
	const items = formatComponentDataItems(value, componentData, callerSectionTipo);
	if (!source.withheld()) return { items, withheld: false };
	return {
		items: [
			...(componentData.length === 0 ? [] : items),
			matchNothing(pathSectionOf(value, callerSectionTipo)),
		],
		withheld: true,
	};
}

/** The `component_data` source. A missing ddo_map means the data component lives in the CALLING section. */
async function expandComponentDataItems(
	values: readonly unknown[],
	owner: FixedFilterOwner,
	reader: FixedFilterReader,
): Promise<ExpandedItems> {
	const expanded: ExpandedItems = { items: [], withheld: false };
	for (const rawValue of values) {
		const value = rawValue as FixedFilterComponentDataValue | null;
		if (value === null || typeof value?.q !== 'string') continue;
		const one = await expandComponentDataValue(value, owner.sectionTipo, owner.sectionId, reader);
		expanded.items.push(...one.items);
		expanded.withheld ||= one.withheld;
	}
	return expanded;
}

/** Whether a fixed_filter descriptor reads the owning record (`component_data` alone does). */
export function readsOwningRecord(descriptor: unknown): boolean {
	return (descriptor as FixedFilterDescriptor | null)?.source === 'component_data';
}

/** The record a filter's values are resolved from. */
interface FixedFilterOwner {
	sectionTipo: string;
	sectionId: number | string | null;
}

/** A term's subtree as the reader may see it; `withheld` = some of it was not theirs to see. */
async function scopeHierarchyChildren(
	rawChildren: { section_tipo?: string; section_id: number }[],
	termSectionTipo: string,
	reader: FixedFilterReader,
): Promise<{ children: { section_id: number }[]; withheld: boolean }> {
	if (reader === undefined) return { children: rawChildren, withheld: false };
	if ((await getSectionPermissions(reader, termSectionTipo)) < 1) {
		return { children: [], withheld: true };
	}
	const children = await scopeRecords(
		reader,
		rawChildren.map((child) => ({
			section_tipo: child.section_tipo ?? termSectionTipo,
			section_id: child.section_id,
		})),
	);
	return { children, withheld: children.length < rawChildren.length };
}

async function expandHierarchyTerm(
	term: FixedFilterHierarchyTerm & { section_tipo: string },
	reader: FixedFilterReader,
): Promise<ExpandedItems> {
	const sectionTipo = term.section_tipo;
	const termId = term.section_id ?? 0;
	const walk = term.recursive === true ? getChildrenRecursive : getChildren;
	const { children, withheld } = await scopeHierarchyChildren(
		await walk(termId, sectionTipo),
		sectionTipo,
		reader,
	);
	assertHierarchyTermsWithinCap(children.length, sectionTipo, Number(termId));
	return {
		items: [
			idListClause(
				children.map((child) => child.section_id),
				[
					{
						section_tipo: sectionTipo,
						component_tipo: await getSectionIdComponentTipo(sectionTipo),
						model: 'component_section_id',
						name: 'Id',
					},
				],
				sectionTipo,
			),
		],
		withheld,
	};
}

/** The `hierarchy_terms` source: thesaurus-subtree filters (PHP get_hierarchy_terms_filter :2431), capped per term. */
async function expandHierarchyTermItems(
	values: readonly unknown[],
	reader: FixedFilterReader,
): Promise<ExpandedItems> {
	const expanded: ExpandedItems = { items: [], withheld: false };
	for (const rawTerm of values) {
		const term = rawTerm as FixedFilterHierarchyTerm | null;
		if (term === null || typeof term.section_tipo !== 'string') continue;
		const one = await expandHierarchyTerm({ ...term, section_tipo: term.section_tipo }, reader);
		expanded.items.push(...one.items);
		expanded.withheld ||= one.withheld;
	}
	return expanded;
}

async function expandDescriptor(
	descriptor: FixedFilterDescriptor | null,
	owner: FixedFilterOwner,
	reader: FixedFilterReader,
): Promise<ExpandedItems> {
	const values = descriptor?.value ?? [];
	switch (descriptor?.source) {
		// Embedded SQO filter objects; skip entries whose last path tipo is
		// not installed (PHP check_active_tld — allowlists pseudo tipo 'section_id').
		case 'fixed_dato':
			return { items: await expandFixedDatoItems(values), withheld: false };
		case 'component_data':
			return expandComponentDataItems(values, owner, reader);
		case 'hierarchy_terms':
			return expandHierarchyTermItems(values, reader);
		default:
			throw new DedaloError('ontology.invalid_node', {
				message: `expandFixedFilter: unknown fixed_filter source '${descriptor?.source}'`,
				coordinates: { fixed_filter_source: String(descriptor?.source) },
			});
	}
}

/**
 * Expand fixed_filter descriptors into SQO filter clause groups (PHP
 * get_fixed_filter): each group wraps its resolved items in
 * {<operator>: [...]} (default '$or') and only non-empty groups survive.
 *
 * FAIL CLOSED: a descriptor whose value was WITHHELD from the reader never loses
 * its group. Under '$or' what they may see still narrows, plus a clause no
 * record matches; under '$and' that clause empties the list, and an operator
 * that negates its items is replaced by it.
 */
export async function expandFixedFilter(
	descriptors: unknown,
	callerSectionTipo: string,
	callerSectionId: number | string | null,
	audience: FixedFilterAudience = 'reader',
): Promise<Record<string, unknown[]>[]> {
	const list = Array.isArray(descriptors) ? (descriptors as FixedFilterDescriptor[]) : [];
	const owner = { sectionTipo: callerSectionTipo, sectionId: callerSectionId };
	const reader = audience === 'server' ? undefined : currentPrincipal();
	const groups: Record<string, unknown[]>[] = [];
	for (const descriptor of list) {
		const { items, withheld } = await expandDescriptor(descriptor, owner, reader);
		if (items.length === 0) continue;
		const operator = descriptor?.operator ?? '$or';
		const negating = withheld && !['$or', '$and'].includes(operator);
		groups.push(negating ? { $and: [matchNothing(callerSectionTipo)] } : { [operator]: items });
	}
	return groups;
}

/**
 * The fixed_filter READ POLICY for the shared ddo_map walker
 * (relations/component_data_walk.ts): a plain ddo reads its stored data — when
 * the reader the clause is sent to may read it, else nothing and `withheld()`
 * says so. An `fn` / `data_fn` ddo (PHP dispatches get_calculation_data) is
 * UNCOVERED here — no live fixed_filter uses it, and a silent empty filter would
 * match more than the author meant.
 */
function fixedFilterSource(reader: FixedFilterReader): {
	read: WalkReader;
	withheld: () => boolean;
} {
	let withheld = false;
	return {
		withheld: () => withheld,
		read: async (ddo, address) => {
			const fn = ddoFunctionName(ddo);
			if (fn !== undefined) {
				throw new DedaloError('engine.uncovered_scope', {
					message: `resolveComponentDataRecursively: fn '${fn}' is not implemented (uncovered scope)`,
					coordinates: { fn: String(fn) },
				});
			}
			if (reader !== undefined && !(await principalMayReadComponent(reader, address, ddo.tipo))) {
				withheld = true;
				return [];
			}
			return readStoredComponentData(ddo.tipo, address);
		},
	};
}
