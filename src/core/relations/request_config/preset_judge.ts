/**
 * A dd1244 PRESET IS JUDGED AT USE (owner, 2026-12-13: "Yes, judge at use").
 *
 * A layout preset's dd625 payload REPLACES a section's request_config
 * (presets.ts → build.ts withSectionPreset). It is stored JSON that an admin
 * wrote, but it is APPLIED to whoever opens the section: a public preset to
 * everyone. Who wrote it decides nothing. Every name it carries is judged
 * against the user APPLYING it, the way a client-sent request config is:
 *
 * - a ddo (show / search / choose ddo_map, any depth) is NARROWED to the sections
 *   it names where the user may read its component (owner decision 2026-12-23,
 *   RDA-211), and DROPPED when none is left, its descendants with it (the column the
 *   user may not read is never configured for them). A narrowed ddo carries those
 *   sections as plain names, which every seam downstream keeps verbatim: a 'self' or a
 *   source array left in place would resolve to the refused ones again;
 * - a section named in `sqo.section_tipo` (a plain name or a
 *   `{source:'section', value:[…]}` entry) the user may not read is DROPPED;
 *   other source entries (`self`, `hierarchy_types`, …) name no section and
 *   resolve downstream. When names were given and none is left, the preset
 *   does not apply;
 * - a component any other sqo key names (`fixed_filter`, `filter_by_list`, a
 *   filter or order path: every `{section_tipo, component_tipo}`; a
 *   `component_data` fixed_filter's `q` and `ddo_map` tipos — filters.ts) that the
 *   user may not read, or a `hierarchy_terms` term section they may not read,
 *   makes the preset NOT APPLY. A filter is never applied with a name removed:
 *   removing a restriction widens the result.
 *
 * "Not applied" = the section falls back to its ontology map, exactly what a
 * user with no preset sees. No principal (an internal build) = no filter, the
 * posture of every grant door (ddoIsAuthorized, readableSections).
 *
 * Gate: test/unit/preset_judged_at_use_native.test.ts.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import { IDENTITY_PATH_TIPOS } from '../../security/frontier_scope.ts';
import type { Principal } from '../../security/permissions.ts';
import { resolveDdoSectionTipo, resolveSqoSectionTipos } from './explicit.ts';

/** The ddo-map slots of a request_config item (explicit.ts parseBlock: show, search, choose, hide). */
const DDO_SLOTS = ['show', 'search', 'choose', 'hide'] as const;

/** A preset name the applying user may not have: the preset does not apply. */
const NOT_APPLIED = Symbol('preset not applied');

type Judged<T> = T | typeof NOT_APPLIED;

/**
 * The preset's request_config items as the APPLYING user may use them, or null
 * when the preset does not apply to them (see the module header).
 */
export async function judgePresetAtUse(
	data: readonly unknown[],
	ownerSectionTipo: string,
	principal: Principal | undefined,
): Promise<unknown[] | null> {
	if (principal === undefined) return [...data];
	const judged: unknown[] = [];
	for (const item of data) {
		const kept = await judgeItem(item, ownerSectionTipo, principal);
		if (kept === NOT_APPLIED) return null;
		judged.push(kept);
	}
	return judged;
}

/** One request_config item: its ddo slots narrowed, its sqo judged. */
async function judgeItem(
	item: unknown,
	owner: string,
	principal: Principal,
): Promise<Judged<unknown>> {
	if (!isJsonObject(item)) return item;
	const out: Record<string, unknown> = { ...item };
	if (item.sqo !== undefined) {
		const sqo = await judgeSqo(item.sqo, owner, principal);
		if (sqo === NOT_APPLIED) return NOT_APPLIED;
		out.sqo = sqo;
	}
	const targets = await itemTargets(out.sqo, owner);
	for (const slot of DDO_SLOTS) {
		const value = item[slot];
		if (isJsonObject(value)) out[slot] = await judgeSlot(value, owner, targets, principal);
	}
	return out;
}

/** A show / search / choose slot: its ddo_map narrowed to what the user may read. */
async function judgeSlot(
	slot: Record<string, unknown>,
	owner: string,
	targets: readonly string[],
	principal: Principal,
): Promise<Record<string, unknown>> {
	if (!Array.isArray(slot.ddo_map)) return { ...slot };
	return { ...slot, ddo_map: await readableDdoMap(slot.ddo_map, owner, targets, principal) };
}

/**
 * The ddos the user may read, a dropped ddo's descendants dropped with it
 * (whatever order the map lists them in). A ddo that is not an object, or names
 * no tipo, is dropped: it cannot be judged.
 */
async function readableDdoMap(
	ddoMap: readonly unknown[],
	owner: string,
	targets: readonly string[],
	principal: Principal,
): Promise<unknown[]> {
	const readable: NamedDdo[] = [];
	for (const ddo of ddoMap) {
		const kept = isNamedDdo(ddo) ? await narrowDdo(ddo, owner, targets, principal) : null;
		if (kept !== null) readable.push(kept);
	}
	return withReadableParents(
		readable,
		new Set(ddoMap.filter(isNamedDdo).map(({ tipo }) => tipo)),
		owner,
	);
}

/** A ddo that names a component: the only kind that can be judged. */
type NamedDdo = Record<string, unknown> & { tipo: string };

function isNamedDdo(ddo: unknown): ddo is NamedDdo {
	return isJsonObject(ddo) && typeof ddo.tipo === 'string';
}

/**
 * The readable ddos that still hang from something: one whose parent the map declared
 * (`declared`) and no readable entry declares any more is dropped, and its descendants
 * after it. Judged per ENTRY — a tipo placed under two parents (the tch197 diamond,
 * caller_injection.ts) stays under the one the user may read, whatever the order (RDA-212).
 */
function withReadableParents(
	readable: readonly NamedDdo[],
	declared: ReadonlySet<string>,
	owner: string,
): NamedDdo[] {
	let kept = [...readable];
	for (;;) {
		const tipos = new Set(kept.map(({ tipo }) => tipo));
		const next = kept.filter(({ parent }) => {
			if (typeof parent !== 'string' || parent === owner) return true;
			return !declared.has(parent) || tipos.has(parent);
		});
		if (next.length === kept.length) return kept;
		kept = next;
	}
}

/** The sections of `named` where the user may read the component. */
async function sectionsReading(
	principal: Principal,
	named: readonly unknown[],
	tipo: string,
): Promise<unknown[]> {
	const readable: unknown[] = [];
	for (const section of named) {
		if (await componentReadableAt(principal, [section], tipo)) readable.push(section);
	}
	return readable;
}

/**
 * The ddo at the sections it names where the user may read its component: as declared
 * when that is all of them, with the readable names alone when it is some, null when it
 * is none. The names are what the engine will read them as (explicit.ts
 * resolveDdoSectionTipo: a source array, and 'self' = the item's targets — RDA-211); a
 * source that names no section today (an inactive typology) reads nothing and is kept.
 */
async function narrowDdo(
	ddo: NamedDdo,
	owner: string,
	targets: readonly string[],
	principal: Principal,
): Promise<NamedDdo | null> {
	const model = (await getModelByTipo(ddo.tipo)) ?? '';
	const sections = await resolveDdoSectionTipo(
		ddo.section_tipo,
		model,
		ownerContext(owner),
		targets,
	);
	if (Array.isArray(sections) && sections.length === 0) {
		return isEmptyList(ddo.section_tipo) ? null : ddo;
	}
	return ddoAtReadable(ddo, namedSections(sections, owner), principal);
}

/** The ddo at the sections of `named` that are readable (narrowDdo). */
async function ddoAtReadable(
	ddo: NamedDdo,
	named: readonly unknown[],
	principal: Principal,
): Promise<NamedDdo | null> {
	const readable = await sectionsReading(principal, named, ddo.tipo);
	if (readable.length === 0) return null;
	return readable.length === named.length ? ddo : { ...ddo, section_tipo: readable };
}

function isEmptyList(declared: unknown): boolean {
	return Array.isArray(declared) && declared.length === 0;
}

/** The owner section's own build context: what a preset's source entries resolve in. */
function ownerContext(owner: string) {
	return { ownerTipo: owner, ownerSectionTipo: owner, mode: 'edit', ownerIsSection: true };
}

/** The sections an item's (already judged) sqo targets: what its ddos' 'self' means. */
async function itemTargets(sqo: unknown, owner: string): Promise<string[]> {
	const declared = isJsonObject(sqo) ? sqo.section_tipo : undefined;
	if (declared === undefined) return [];
	return resolveSqoSectionTipos(
		Array.isArray(declared) ? declared : [declared],
		ownerContext(owner),
	);
}

/** A ddo / path section declaration as names ('self' and absent = the owner). */
function namedSections(declared: unknown, owner: string): unknown[] {
	const entries = Array.isArray(declared) ? declared : [declared];
	return entries.map((entry) => (entry === undefined || entry === 'self' ? owner : entry));
}

/** The component is readable at every named section (a non-string name fails closed). */
async function componentReadableAt(
	principal: Principal,
	sections: readonly unknown[],
	componentTipo: string,
): Promise<boolean> {
	const { ddoIsAuthorized } = await import('../../security/permissions.ts');
	for (const section of sections) {
		if (typeof section !== 'string') return false;
		if (!(await ddoIsAuthorized(principal, section, componentTipo))) return false;
	}
	return sections.length > 0;
}

/** The item's sqo: its sections narrowed, every other name it carries judged. */
async function judgeSqo(
	sqo: unknown,
	owner: string,
	principal: Principal,
): Promise<Judged<unknown>> {
	if (!isJsonObject(sqo)) return sqo;
	const { section_tipo: declared, ...rest } = sqo;
	if (!(await filterNamesReadable(rest, owner, principal))) return NOT_APPLIED;
	if (declared === undefined) return { ...sqo };
	const sections = await narrowSections(declared, principal, owner);
	return sections === NOT_APPLIED ? NOT_APPLIED : { ...sqo, section_tipo: sections };
}

/**
 * Every name the sqo's filters / order / fixed_filter carry is readable: a
 * component pair (any depth, plus a component_data fixed_filter's `q` and
 * ddo_map), a hierarchy_terms term section.
 */
async function filterNamesReadable(
	rest: Record<string, unknown>,
	owner: string,
	principal: Principal,
): Promise<boolean> {
	const named = [...componentPairs(rest, owner), ...fixedFilterPairs(rest.fixed_filter, owner)];
	for (const pair of named) {
		if (!(await pairReadable(principal, pair))) return false;
	}
	for (const sectionTipo of hierarchyTermSections(rest.fixed_filter)) {
		if (!(await sectionReadable(principal, sectionTipo))) return false;
	}
	return true;
}

/** A named pair is readable; a step that addresses the ROW (`section_id`) asks its section (RDA-677). */
async function pairReadable(
	principal: Principal,
	pair: { sectionTipo: unknown; componentTipo: string },
): Promise<boolean> {
	if (!IDENTITY_PATH_TIPOS.has(pair.componentTipo)) {
		return componentReadableAt(principal, [pair.sectionTipo], pair.componentTipo);
	}
	return typeof pair.sectionTipo === 'string' && sectionReadable(principal, pair.sectionTipo);
}

function collectNodePairs(
	node: Record<string, unknown>,
	owner: string,
	pairs: { sectionTipo: unknown; componentTipo: string }[],
): void {
	if (typeof node.component_tipo !== 'string') return;
	// SEC7-087: check EVERY section in multi-section arrays, not just [0].
	for (const sectionTipo of namedSections(node.section_tipo, owner)) {
		pairs.push({ sectionTipo, componentTipo: node.component_tipo });
	}
}

/** Every `{section_tipo?, component_tipo}` an sqo value carries, at any depth. */
function componentPairs(
	value: unknown,
	owner: string,
): { sectionTipo: unknown; componentTipo: string }[] {
	const pairs: { sectionTipo: unknown; componentTipo: string }[] = [];
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) {
			for (const entry of node) visit(entry);
			return;
		}
		if (!isJsonObject(node)) return;
		collectNodePairs(node, owner, pairs);
		for (const entry of Object.values(node)) visit(entry);
	};
	visit(value);
	return pairs;
}

/** A fixed_filter descriptor's entries of one `source` (filters.ts expandFixedFilter grammar). */
function descriptorValues(fixedFilter: unknown, source: string): Record<string, unknown>[] {
	if (!Array.isArray(fixedFilter)) return [];
	return fixedFilter
		.filter((descriptor) => isJsonObject(descriptor) && descriptor.source === source)
		.flatMap((descriptor) => (Array.isArray(descriptor.value) ? descriptor.value : []))
		.filter(isJsonObject);
}

/**
 * The components a `component_data` fixed_filter reads (filters.ts): `q` (in the
 * owner's section when no ddo_map) and every ddo_map tipo at its own section.
 * They name components under keys componentPairs does not read.
 */
function fixedFilterPairs(
	fixedFilter: unknown,
	owner: string,
): { sectionTipo: unknown; componentTipo: string }[] {
	return descriptorValues(fixedFilter, 'component_data').flatMap((value) => [
		// with a ddo_map, `q` is one of its ddos, judged at that ddo's section below
		...(typeof value.q === 'string' && !Array.isArray(value.ddo_map)
			? [{ sectionTipo: owner, componentTipo: value.q }]
			: []),
		...ddoMapPairs(value.ddo_map, owner),
	]);
}

/** Each `{tipo, section_tipo}` of a component_data ddo_map, at its own section. */
function ddoMapPairs(
	ddoMap: unknown,
	owner: string,
): { sectionTipo: unknown; componentTipo: string }[] {
	if (!Array.isArray(ddoMap)) return [];
	return ddoMap
		.filter(
			(ddo): ddo is Record<string, unknown> => isJsonObject(ddo) && typeof ddo.tipo === 'string',
		)
		.flatMap((ddo) =>
			// SEC7-087: check EVERY section in multi-section arrays, not just [0].
			namedSections(ddo.section_tipo, owner).map((sectionTipo) => ({
				sectionTipo,
				componentTipo: ddo.tipo as string,
			})),
		);
}

/** The term sections a `hierarchy_terms` fixed_filter walks (filters.ts). */
function hierarchyTermSections(fixedFilter: unknown): string[] {
	return descriptorValues(fixedFilter, 'hierarchy_terms')
		.map((term) => term.section_tipo)
		.filter((sectionTipo): sectionTipo is string => typeof sectionTipo === 'string');
}

/**
 * The sqo's section names the user may read. Plain names and
 * `{source:'section', value}` names are judged (section grant ≥ 1); other
 * entries name no section and are kept. Names given, none left → not applied.
 */
async function narrowSections(
	declared: unknown,
	principal: Principal,
	owner: string,
): Promise<Judged<unknown>> {
	const { kept, named } = await judgeSectionEntries(
		Array.isArray(declared) ? declared : [declared],
		principal,
		owner,
	);
	if (named > 0 && kept.length === 0) return NOT_APPLIED;
	// a single entry is kept unless it named sections the user may not read (above)
	return Array.isArray(declared) ? kept : kept[0];
}

/** Each entry judged: the kept ones, and how many section names they carried. */
async function judgeSectionEntries(
	entries: readonly unknown[],
	principal: Principal,
	owner: string,
): Promise<{ kept: unknown[]; named: number }> {
	const kept: unknown[] = [];
	let named = 0;
	for (const entry of entries) {
		const judged = await judgeSectionEntry(entry, principal, owner);
		named += judged.named;
		if (judged.entry !== undefined) kept.push(judged.entry);
	}
	return { kept, named };
}

function asValueList(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	return value === undefined || value === null || value === '' ? [] : [value];
}

const DYNAMIC_SECTION_SOURCES: ReadonlySet<string> = new Set([
	'hierarchy_types',
	'section_model',
	'ontology_sections',
]);

function isSectionSourceObject(
	entry: unknown,
): entry is Record<string, unknown> & { source: string } {
	return isJsonObject(entry) && typeof entry.source === 'string' && entry.source !== '';
}

async function judgeFieldValueEntry(
	entry: Record<string, unknown>,
	principal: Principal,
	owner: string,
): Promise<{ entry: unknown; named: number }> {
	const componentTipos = asValueList(entry.value).filter(
		(tipo): tipo is string => typeof tipo === 'string',
	);
	const allowed: string[] = [];
	for (const tipo of componentTipos) {
		if (await componentReadableAt(principal, [owner], tipo)) allowed.push(tipo);
	}
	return {
		entry: allowed.length > 0 ? { ...entry, value: allowed } : undefined,
		named: componentTipos.length,
	};
}

async function judgeHierarchyTermsEntry(
	entry: Record<string, unknown>,
	principal: Principal,
): Promise<{ entry: unknown; named: number }> {
	const allowed: unknown[] = [];
	let named = 0;
	for (const term of asValueList(entry.value)) {
		const sectionTipo = (term as { section_tipo?: unknown } | null)?.section_tipo;
		if (typeof sectionTipo !== 'string') continue;
		named += 1;
		if (await sectionReadable(principal, sectionTipo)) allowed.push(term);
	}
	return { entry: allowed.length > 0 ? { ...entry, value: allowed } : undefined, named };
}

async function judgeDynamicSectionEntry(
	entry: Record<string, unknown>,
	principal: Principal,
	owner: string,
): Promise<{ entry: unknown; named: number }> {
	const resolved = await resolveSqoSectionTipos([entry], ownerContext(owner));
	const readable = await readableSectionNames(resolved, principal);
	if (resolved.length === 0) return { entry, named: 0 };
	if (readable.length === 0) return { entry: undefined, named: resolved.length };
	if (readable.length === resolved.length) return { entry, named: resolved.length };
	return { entry: { source: 'section', value: readable }, named: resolved.length };
}

async function judgeListedSectionEntry(
	entry: Record<string, unknown>,
	principal: Principal,
): Promise<{ entry: unknown; named: number }> {
	const values = asValueList(entry.value);
	const readable = await readableSectionNames(values, principal);
	return {
		entry: readable.length > 0 ? { ...entry, value: readable } : undefined,
		named: values.length,
	};
}

async function dispatchSectionSource(
	entry: Record<string, unknown> & { source: string },
	principal: Principal,
	owner: string,
): Promise<{ entry: unknown; named: number }> {
	if (entry.source === 'self') return { entry, named: 0 };
	if (entry.source === 'field_value') return judgeFieldValueEntry(entry, principal, owner);
	if (entry.source === 'hierarchy_terms') return judgeHierarchyTermsEntry(entry, principal);
	if (DYNAMIC_SECTION_SOURCES.has(entry.source)) {
		return judgeDynamicSectionEntry(entry, principal, owner);
	}
	// 'section', 'section_tipo', or PHP default branch — normalize scalar values
	// just like explicit.ts asSqoValueList.
	return judgeListedSectionEntry(entry, principal);
}

/**
 * One section_tipo entry (SEC7-086): aligns with explicit.ts resolveSqoSectionTipos.
 * Plain strings, `section`, `section_tipo`, unknown default-branch sources, and
 * `hierarchy_terms` locators are judged by `sectionReadable`; `field_value` checks
 * component read grant on owner; dynamic section sources are checked as well.
 */
async function judgeSectionEntry(
	entry: unknown,
	principal: Principal,
	owner: string,
): Promise<{ entry: unknown; named: number }> {
	if (typeof entry === 'string') {
		return { entry: (await sectionReadable(principal, entry)) ? entry : undefined, named: 1 };
	}
	if (!isSectionSourceObject(entry)) return { entry, named: 0 };
	return dispatchSectionSource(entry, principal, owner);
}

/** The names (strings) the user may read, in order. */
async function readableSectionNames(
	names: readonly unknown[],
	principal: Principal,
): Promise<string[]> {
	const readable: string[] = [];
	for (const name of names) {
		if (typeof name === 'string' && (await sectionReadable(principal, name))) readable.push(name);
	}
	return readable;
}

/** Section read grant (≥ 1); 'self' is the owner the read itself already judges. */
async function sectionReadable(principal: Principal, sectionTipo: string): Promise<boolean> {
	if (sectionTipo === 'self') return true;
	const { getSectionPermissions } = await import('../../security/permissions.ts');
	return (await getSectionPermissions(principal, sectionTipo)) >= 1;
}
