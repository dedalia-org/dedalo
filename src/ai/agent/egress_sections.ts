/**
 * WHICH SECTIONS a gated tool call, or its result, takes record content from. The gate
 * (egress.ts) refuses when one of them is on the never-egress list, so a source nobody
 * names here is a leak. Both answers over-include, never under-include.
 *
 *  - A CALL ({@link callSections}): the sections it names; every target its path steps can
 *    join (RDA-104); and, for a field whose value is computed from OTHER records (a
 *    relation index, the children), the sections those records live in, whatever the length
 *    of the path (RDA-1073).
 *  - A RESULT ({@link resultSections}): every section named under a `…section_tipo` key (an
 *    inverse reference names the pointing record in `from_section_tipo`, RDA-1716), and the
 *    sources of a value that arrives as bare text: the labels of a select, a computed
 *    widget (RDA-903).
 */

import { isValidTipo } from '../../core/concepts/ontology.ts';
import { getEffectivePropertiesByTipo } from '../../core/ontology/alias.ts';
import {
	findRecordTable,
	getColumnNameByModel,
	getContainingSectionTipo,
	getMatrixTableFromTipo,
	getModelByTipo,
	listSectionNodes,
} from '../../core/ontology/resolver.ts';
import { getParentTipo, getRelatedParentTipo } from '../../core/relations/children.ts';
import { relationIndexQuestion } from '../../core/relations/locator_source.ts';
import { getElementTargetSectionTipos } from '../../core/relations/request_config/build.ts';
import { hopCandidateSections } from '../../core/search/hop_scope.ts';
import { resolveFieldCandidates } from '../mcp/label_resolution.ts';
import { sectionFieldNodes } from '../mcp/tools/discovery.ts';

/**
 * Collect EVERY section named anywhere in a value (deep walk), under `section_tipo` or a
 * key ending in it.
 *
 * Load-bearing: `dedalo_search_records` filter rules carry multi-hop
 * `path:[{section_tipo, component_tipo}]` steps, and `raw_sqo` carries a whole
 * SQO tree — either can reference a DIFFERENT section than the top-level
 * `section_tipo`. Rows come back from the main section, but a filter over a
 * restricted section is still an inference oracle ("does a record in the
 * restricted section match X?"). Classifying only the addressed section would
 * leak exactly that. Every named section is classified instead.
 */
function collectSectionTipos(input: unknown, out: Set<string> = new Set()): Set<string> {
	if (typeof input !== 'object' || input === null) return out;
	for (const [key, value] of Object.entries(input)) {
		if (key.endsWith('section_tipo')) for (const name of sectionNames(value)) out.add(name);
		collectSectionTipos(value, out);
	}
	return out;
}

/** A `section_tipo` value's names: one, or a list (an SQO source set names several). */
function sectionNames(value: unknown): string[] {
	return (Array.isArray(value) ? value : [value]).filter(
		(name): name is string => typeof name === 'string' && name !== '',
	);
}

// ---------------------------------------------------------------------------
// A call
// ---------------------------------------------------------------------------

interface PathStep {
	section_tipo?: unknown;
	component_tipo?: unknown;
}

/** Every section a call names or its searches reach; null (= refuse) when there is none, or one cannot be told. */
export async function callSections(input: Record<string, unknown>): Promise<Set<string> | null> {
	const sections = collectSectionTipos(input);
	try {
		await collectReachedSections(input, sectionNames(input.section_tipo), sections);
		return sections.size === 0 ? null : sections;
	} catch {
		// swallow:probe the gate refuses the whole call: it cannot say what the search reaches
		return null;
	}
}

/**
 * Every section a search in this tool input can REACH without naming it, added to `out`:
 * through its multi-hop paths (filter, raw_sqo filter and order, at any depth) and through
 * the fields it asks about. `mains` = the sections the enclosing search runs over.
 */
async function collectReachedSections(
	node: unknown,
	mains: readonly string[],
	out: Set<string>,
): Promise<void> {
	if (typeof node !== 'object' || node === null) return;
	const record = node as Record<string, unknown>; // a list walks alike: its items are its values
	const path = pathOf(record);
	if (path === null) await addFieldReach(record, mains, out);
	else await addPathReach(path, mains, out);
	for (const [key, value] of Object.entries(record)) {
		if (key === 'path') continue; // read above, step by step
		await collectReachedSections(value, searchedSections(key, value, mains), out);
	}
}

/** A rule's steps, or null: an EMPTY path is no path — the search then reads the rule's field (RDF-17). */
function pathOf({ path }: Record<string, unknown>): PathStep[] | null {
	return Array.isArray(path) && path.length > 0 ? path : null;
}

/** A `referenced_by` source is a search of its own, over the sections it names. */
function searchedSections(
	key: string,
	value: unknown,
	mains: readonly string[],
): readonly string[] {
	if (key !== 'referenced_by') return mains;
	const source = (value as PathStep | null)?.section_tipo;
	return source === undefined ? mains : sectionNames(source);
}

/** A rule or sort key that names its field directly: `component_tipo`, or `field` by tipo or label. */
async function addFieldReach(
	record: Record<string, unknown>,
	mains: readonly string[],
	out: Set<string>,
): Promise<void> {
	for (const reference of [record.component_tipo, record.field]) {
		if (typeof reference !== 'string') continue;
		for (const section of mains) {
			// every field the label could mean: which one it is, the search decides
			const candidates = isValidTipo(reference)
				? [{ tipo: reference }]
				: resolveFieldCandidates(reference, await sectionFieldNodes(section));
			for (const { tipo } of candidates) await addComputedSources(tipo, [section], out);
		}
	}
}

/**
 * The sections one path's steps join, in order: each hop starts from what the one before
 * reached. The engine joins a hop to every configured target of the link field that lives in
 * the named section's table — naming a public sibling tested values inside a restricted one.
 * The candidates come from the join's own function (hop_scope.ts hopCandidateSections), so
 * the gate and the SQL cannot drift.
 */
async function addPathReach(
	path: readonly PathStep[],
	mains: readonly string[],
	out: Set<string>,
): Promise<void> {
	let sources: readonly string[] = [...new Set([...mains, ...sectionNames(path[0]?.section_tipo)])];
	await addComputedSources(path[0]?.component_tipo, sources, out);
	for (let index = 1; index < path.length; index++) {
		const joined = await joinedSections(path[index - 1], path[index], sources);
		if (joined === null) return;
		sources = joined;
		for (const section of sources) out.add(section);
		await addComputedSources(path[index]?.component_tipo, sources, out);
	}
}

function tipoOrNull(value: unknown): string | null {
	return typeof value === 'string' && isValidTipo(value) ? value : null;
}

/** One hop's reach; null = not a path the search accepts (conform.ts buildJoinChain): nothing is reached. */
async function joinedSections(
	from: PathStep | undefined,
	to: PathStep | undefined,
	sourceSections: readonly string[],
): Promise<readonly string[] | null> {
	const hopComponent = tipoOrNull(from?.component_tipo);
	const stepSection = tipoOrNull(to?.section_tipo);
	if (hopComponent === null || stepSection === null) return null;
	const stepTable = await getMatrixTableFromTipo(stepSection);
	if (stepTable === null) return null;
	return hopCandidateSections({ hopComponent, sourceSections, stepSection, stepTable });
}

/**
 * The sections a component's COMPUTED value is read from, on each section it is asked on.
 * "Has a pointer" is an answer about the records that point (RDA-1073). An index with no
 * configured target asks every section.
 */
async function addComputedSources(
	component: unknown,
	sections: readonly string[],
	out: Set<string>,
): Promise<void> {
	const computed = tipoOrNull(component);
	if (computed === null) return;
	const askedSections = COMPUTED_SOURCES[(await getModelByTipo(computed)) ?? ''];
	if (askedSections === undefined) return;
	for (const section of sections) {
		for (const name of await askedSections(computed, section)) out.add(name);
	}
}

/** The models whose value is computed from other records, and the sections each reads on one host. */
const COMPUTED_SOURCES: Record<
	string,
	(component: string, section: string) => Promise<readonly string[]>
> = {
	component_relation_children: sectionsOfPossibleChildren,
	component_relation_index: async (component, section) => {
		const { targetSections } = await relationIndexQuestion(component, section);
		return targetSections === 'all' ? everySection() : targetSections;
	},
};

/** The sections of the records a relation component's value can hold, stored or computed. */
function linkedSections(
	component: string,
	model: string,
	section: string,
): Promise<readonly string[]> {
	return (COMPUTED_SOURCES[model] ?? targetSectionsOf)(component, section);
}

async function everySection(): Promise<string[]> {
	return (await listSectionNodes()).map((node) => node.tipo);
}

/**
 * A child names its parent, and the search looks for it in the parent's whole table by that
 * parent field (builder_relation_children.ts) — the children field's configured target, its own
 * section as a rule, narrows nothing. So: every section of the table that has the field.
 */
async function sectionsOfPossibleChildren(component: string, section: string): Promise<string[]> {
	const parentField = await getRelatedParentTipo(component, section);
	if (parentField === null) return []; // the search asks nothing
	const table = await findRecordTable(section);
	const sections: string[] = [];
	for (const tipo of await everySection()) {
		if ((await getParentTipo(tipo)) !== parentField) continue;
		if ((await findRecordTable(tipo)) === table) sections.push(tipo);
	}
	return sections;
}

/** The sections a relation component's configuration lets it point at; with none named, any. */
async function targetSectionsOf(component: string, section: string): Promise<string[]> {
	const targets = await getElementTargetSectionTipos(component, section);
	return targets.length > 0 ? targets : everySection();
}

// ---------------------------------------------------------------------------
// A result
// ---------------------------------------------------------------------------

/** One emitted component value (core/resolve/component_data.ts buildDataItem). */
interface EmittedItem {
	tipo: string;
	section_tipo: string;
	entries: readonly unknown[];
}

/** Every section a tool result carries content of; null (= refuse) when one cannot be told. */
export async function resultSections(envelope: unknown): Promise<Set<string> | null> {
	const sections = collectSectionTipos(envelope);
	try {
		for (const item of emittedItems(envelope)) await addItemSources(item, sections);
		return sections;
	} catch {
		// swallow:probe the gate refuses the whole result: it cannot say where a value comes from
		return null;
	}
}

/** The component values of an envelope that hold something, at any depth. */
function emittedItems(node: unknown, out: EmittedItem[] = []): EmittedItem[] {
	if (typeof node !== 'object' || node === null) return out;
	if (holdsEntries(node)) out.push(node);
	for (const value of Object.values(node)) emittedItems(value, out);
	return out;
}

function holdsEntries(node: object): node is EmittedItem {
	const { tipo, section_tipo: section, entries } = node as Record<string, unknown>;
	if (typeof tipo !== 'string' || typeof section !== 'string') return false;
	return Array.isArray(entries) && entries.length > 0;
}

/** The sections a value was read from that its own entries do not name. */
async function addItemSources(item: EmittedItem, out: Set<string>): Promise<void> {
	const model = await getModelByTipo(item.tipo);
	if (model === 'component_info') return addWidgetSources(item, out);
	if (model === null || getColumnNameByModel(model) !== 'relation') return;
	// a list prints a link as its label, bare text: any section the field points at may be its source
	if (!item.entries.some((entry) => typeof entry === 'string')) return;
	for (const section of await linkedSections(item.tipo, model, item.section_tipo)) out.add(section);
}

/** The widget that names its sources itself. */
const GRID_WIDGET = 'descriptors';

/**
 * A computed widget's sources. The `descriptors` grid names each term's section inside its
 * column ids (`<host>_<component>_<section>_<column>`, widgets/grid.ts), so those are read;
 * any other widget says at most which record it started from, so it is judged by every
 * section its configuration reads.
 */
async function addWidgetSources(item: EmittedItem, out: Set<string>): Promise<void> {
	const widgets = item.entries as readonly { widget?: unknown; value?: unknown }[];
	for (const tipo of columnIdTipos(widgets)) out.add(tipo);
	const gridIsHere = widgets.some(
		(entry) => entry?.widget === GRID_WIDGET && typeof entry.value === 'object',
	);
	await addConfiguredSources(item.tipo, out, new Set(), gridIsHere ? GRID_WIDGET : null);
}

async function configuredWidgets(info: string): Promise<({ widget_name?: unknown } | null)[]> {
	// the effective ones: an alias prints the widgets of its target (WC-020)
	const properties = (await getEffectivePropertiesByTipo(info)) as {
		widgets?: { widget_name?: unknown }[];
	} | null;
	return [properties?.widgets ?? []].flat();
}

/**
 * Every section a component_info's configuration reads, through the computed fields it
 * reads too; `except` = a widget of it already judged by what it names.
 */
async function addConfiguredSources(
	info: string,
	out: Set<string>,
	seen: Set<string>,
	except: string | null = null,
): Promise<void> {
	if (seen.has(info)) return;
	seen.add(info);
	const judged = (await configuredWidgets(info)).filter((widget) => widget?.widget_name !== except);
	for (const tipo of tiposIn(judged)) {
		const model = await getModelByTipo(tipo);
		if (model === 'component_info') await addConfiguredSources(tipo, out, seen);
		if (model === 'section') out.add(tipo);
		else if (model?.startsWith('component_')) await addComponentReach(tipo, model, out);
	}
}

/** Where a grid writes a composite column id. */
const COLUMN_ID_KEYS: ReadonlySet<string> = new Set(['id', 'group']);

/** The tipos inside every `id` / `group` of a grid. A component among them restricts nothing. */
function columnIdTipos(node: unknown, out: string[] = []): string[] {
	if (typeof node !== 'object' || node === null) return out;
	for (const [key, value] of Object.entries(node)) {
		if (COLUMN_ID_KEYS.has(key) && typeof value === 'string')
			out.push(...value.split('_').filter(isValidTipo));
		else columnIdTipos(value, out);
	}
	return out;
}

/** Every tipo a widget's configuration names, at any depth. */
function tiposIn(node: unknown, out: Set<string> = new Set()): Set<string> {
	if (typeof node === 'string' && isValidTipo(node)) out.add(node);
	if (typeof node !== 'object' || node === null) return out;
	for (const value of Object.values(node)) tiposIn(value, out);
	return out;
}

/** The section a component lives in, and the ones it can point at. */
async function addComponentReach(tipo: string, model: string, out: Set<string>): Promise<void> {
	const owner = await getContainingSectionTipo(tipo);
	if (owner === null) return;
	out.add(owner);
	if (getColumnNameByModel(model) !== 'relation') return;
	for (const target of await linkedSections(tipo, model, owner)) out.add(target);
}

export const __test = { collectSectionTipos };
