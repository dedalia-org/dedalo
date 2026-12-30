/**
 * THE LINK SEARCH — when a search made through a link is not limited by the
 * caller's projects (owner ruling 2026-12-30,
 * WC-2026-12-30-link-targets-not-project-scoped).
 *
 * THE RULING. Whoever may use a link (a portal, an autocomplete, any relation
 * component) may search every record of its target sections and pick one,
 * whatever project that record is in. Opening or editing the record still needs
 * access to it; searching and setting it does not.
 *
 * WHAT THIS MODULE DECIDES. One question, for the rows read and for the count
 * alike ({@link linkSearchReadFloor} is the only door, so the two cannot
 * disagree): does THIS request run with a link floor
 * (frontier_scope.ts LinkReadFloor), which lifts the projects rule on the
 * searched sections? Yes only when all of these hold:
 *
 *  1. it is a plain component-sourced SEARCH (`source.action === 'search'`, not
 *     a Time Machine or related read, no `source.properties` beyond keys that
 *     only change how the component is drawn — PRESENTATION_ONLY_PROPERTIES);
 *  2. the server VERIFIES the link: the component is one the caller's profile
 *     reads (read_floor.ts verifiedLinkSource: membership + the read pair + the
 *     caller chain), or one the caller writes through a verified chain
 *     (writer_chain_scope.ts). Reading the component is enough: a reader uses it
 *     to pick filter values;
 *  3. the component's config targets EVERY searched section, exactly (never the
 *     virtual / real equivalence), and each is granted or opened by Gate B;
 *  4. THE WHOLE REQUEST STAYS INSIDE WHAT THE LINK PUTS IN FRONT OF THE CALLER.
 *     The read floor (read_floor.ts) lets a caller filter by every field the
 *     config names, grant or not; the PROJECT LIFT is narrower. A field the
 *     config only filters, orders by or hides is never shown, so a client value
 *     there must not tell hit from miss for a record of another project:
 *       - every result column is a show / search / choose pair of the config
 *         (the client displays the `search` map when there is no `choose`);
 *         never a `hide` one;
 *       - a filter the CLIENT authors starts on such a pair or on the record id;
 *       - a leaf on any other field is admitted only when it is, key for key,
 *         one the SERVER resolves from the config's own fixed_filter for this
 *         caller and record (the client copies those verbatim; the server does
 *         not apply them itself) — another q there is not;
 *       - a `format: 'relation'` leaf (a checked filter_by_list box) only on a
 *         one-step path, every locator of its `q` naming that step's component;
 *         on a field that is only a filter_by_list one, only locators of the
 *         sections that list offers. Never a text q there;
 *       - `fixed_children_filter` exactly as the config declares it, else it is
 *         judged as a client filter;
 *       - an order on a show / choose pair or the record id, or exactly an order
 *         entry the config declares;
 *       - no clause this module cannot bound: `referenced_by`, `references`,
 *         any other `format`, an order by a data column, a `children_recursive`
 *         the config does not declare, an sqo key it does not know.
 *     Past its first step a path is judged hop by hop (search/hop_scope.ts): a
 *     hop is free of projects only where the link names the field as a column,
 *     or the component the hop goes through SHOWS it.
 *
 * NOT BOUNDED = NOT LIFTED, NEVER REFUSED. A request that steps outside runs as
 * the ordinary project-limited search it was before this ruling.
 *
 * WHAT STAYS. The caller's own dd478 record list, the Users section's rule and
 * the owner of a private preset bind every search, this one too
 * (search/sql_assembler.ts linkSearchGates). No client flag lifts anything:
 * `skip_projects_filter` is server-only and stripped from a client sqo.
 *
 * Gate: test/unit/link_search_native.test.ts.
 */

import { isJsonObject, isObjectLike } from '../concepts/guards.ts';
import type { Rqo } from '../concepts/rqo.ts';
import { LOG_SECTION_POLICY } from '../concepts/section.ts';
import { SERVER_ONLY_SQO_KEYS } from '../concepts/sqo.ts';
import { getEffectivePropertiesByTipo } from '../ontology/alias.ts';
import { getAncestorSectionTipo, tipoBelongsToSection } from '../ontology/resolver.ts';
import { expandFixedFilter } from '../relations/request_config/filters.ts';
import { currentDataLang } from '../resolve/request_lang.ts';
import { recordAllowList } from './filter_records.ts';
import { getPermissions, type Principal } from './permissions.ts';
import {
	asCaller,
	declaredSqos,
	floorOfLinkSource,
	namedLinkFloor,
	ownConfigOf,
	RECORD_WIDE_TIPOS,
	slotPairsOf,
	type VerifiedLinkSource,
	verifiedLinkSource,
	withScopedPairs,
} from './read_floor.ts';
import {
	dedaloTargetsOfConfig,
	resolveWriterChainScope,
	type WriterChainScope,
} from './writer_chain_scope.ts';

/** What a verified link names: the bounds of a search made through it. */
interface SearchLink {
	/** The sections its config targets (dedalo items), exact. */
	readonly targets: ReadonlySet<string>;
	/** `${section}_${component}` pairs it shows, searches or offers to choose: the columns. */
	readonly columnPairs: ReadonlySet<string>;
	/** The pairs it shows or offers to choose: where an order the client authors may start. */
	readonly orderPairs: ReadonlySet<string>;
	/** What its config declares beyond its columns, or null (a tree picker: nothing). */
	readonly declared: DeclaredClauses | null;
	/** The columns its config shows with their parents' breadcrumb (`value_with_parents`). */
	readonly breadcrumbTipos: ReadonlySet<string>;
	/** Its config asks for the matched records' descendants (`sqo.children_recursive`). */
	readonly childrenRecursive: boolean;
}

/** The rqo pieces a link search is judged from. */
type LinkSearchRequest = Pick<Rqo, 'source' | 'sqo' | 'show'>;

/** The sections Gate B opened without a grant (writer_chain_scope.ts TargetSearchScope). */
type OpenedSections =
	| {
			readonly sections: ReadonlySet<string>;
			readonly filterPairs: ReadonlySet<string>;
			/** The writer scope Gate B verified for this same request, when it resolved one. */
			readonly writerScope?: WriterChainScope;
	  }
	| null
	| undefined;

/** The slots whose ddos are a link's columns (never hide: the client is not shown them). */
const COLUMN_SLOTS = ['show', 'search', 'choose'] as const;

/** The slots an order the client authors may start on (never a search-only or filter-only field). */
const ORDER_SLOTS = ['show', 'choose'] as const;

/**
 * The clauses a link's own config declares on fields it may not show. They are
 * the SERVER's: a request carrying one exactly as declared reads nothing the
 * link's own search does not read.
 */
interface DeclaredClauses {
	/** The component's ontology properties: nothing of the request. */
	readonly properties: unknown;
	/** The record the search is made from (a `component_data` fixed_filter reads it). */
	readonly owner: { readonly sectionTipo: string; readonly sectionId: number | string | null };
	readonly principal: Principal;
	/** filter_by_list fields: component tipo → the section it is declared at. */
	readonly listFields: ReadonlyMap<string, string>;
	/** Canonical form of every declared order entry and fixed_children_filter. */
	readonly verbatim: ReadonlySet<string>;
}

/**
 * THE READ FLOOR OF A SEARCH — the one function the rows read and the count
 * call. The ordinary subdatum floor (read_floor.ts), narrowed on the sections a
 * writer scope opened; minted as a LINK floor when the request is a bounded
 * link search (module header). A global admin is not limited by projects, so
 * nothing is lifted for one.
 */
export async function linkSearchReadFloor(
	principal: Principal | undefined,
	rqo: LinkSearchRequest,
	opened?: OpenedSections,
): Promise<ReadonlySet<string> | undefined> {
	const source = await verifiedLinkSource(principal, rqo.source);
	const floor = withScopedPairs(
		source === undefined ? undefined : floorOfLinkSource(source),
		opened,
	);
	if (principal === undefined || principal.isGlobalAdmin) return floor;
	const link = await boundedSearchLink(principal, rqo, source, opened);
	return link === null ? floor : namedLinkFloor(floor, link.columnPairs);
}

/** A verified tree picker's link, as the search of its tree is bounded by it. */
export interface PickerLink {
	/** The link's configured target sections (writer_chain_scope.ts targets). */
	readonly targets: readonly string[];
	/** `${section}_${component}` pairs a picker search may filter by: what the tree and the link display. */
	readonly searchPairs: ReadonlySet<string>;
	/** The pairs among them it may order by (shown, never search-only). */
	readonly orderPairs: ReadonlySet<string>;
}

/**
 * THE READ FLOOR OF A TREE PICKER'S SEARCH (area/read.ts confineTreeSearch): the
 * same ruling for the link whose picker is the thesaurus tree. `floor` is minted
 * as a link floor when every searched section is one of the picker link's
 * targets and the whole sqo stays on `searchPairs` (the same bounding a link
 * search passes, {@link sqoBounded}; no declared `children_recursive`, so a
 * request asking for it keeps the projects rule). Anything else: `floor`
 * unchanged, the ordinary project-limited tree search. A global admin is not
 * limited by projects, so nothing is lifted for one.
 */
export async function pickerSearchReadFloor(
	principal: Principal,
	sqo: Record<string, unknown>,
	floor: ReadonlySet<string> | undefined,
	picker: PickerLink,
): Promise<ReadonlySet<string> | undefined> {
	if (principal.isGlobalAdmin || !isMatrixSearch(sqo)) return floor;
	const sections = plainSections(sqo.section_tipo);
	if (sections === null || !sections.every((section) => picker.targets.includes(section))) {
		return floor;
	}
	const link: SearchLink = {
		targets: new Set(picker.targets),
		columnPairs: picker.searchPairs,
		orderPairs: picker.orderPairs,
		declared: null,
		breadcrumbTipos: new Set(),
		childrenRecursive: false,
	};
	const request: PlainLinkSearch = { tipo: '', sectionTipo: '', sqo, sections };
	const bounded = await sqoBounded(sqo, newBounds(link, request));
	return bounded ? namedLinkFloor(floor, picker.searchPairs) : floor;
}

/** The link this request searches through when the request stays inside it, else null. */
async function boundedSearchLink(
	principal: Principal,
	rqo: LinkSearchRequest,
	source: VerifiedLinkSource | undefined,
	opened: OpenedSections,
): Promise<SearchLink | null> {
	const request = plainLinkSearch(rqo);
	if (request === null) return null;
	const link = await searchLinkOf(principal, rqo, request, source, opened?.writerScope);
	if (link === null || !(await sectionsOfLink(principal, request, link, opened))) return null;
	const bounds = newBounds(link, request);
	if (!(await sqoBounded(request.sqo, bounds))) return null;
	return (await columnsBounded(rqo.show, bounds)) ? link : null;
}

/** Every searched section is a target of the link, and granted or opened by Gate B. */
async function sectionsOfLink(
	principal: Principal,
	request: PlainLinkSearch,
	link: SearchLink,
	opened: OpenedSections,
): Promise<boolean> {
	if (!request.sections.every((section) => link.targets.has(section))) return false;
	return sectionsOpened(principal, request.sections, opened);
}

/** A link search request, read off the rqo. */
interface PlainLinkSearch {
	readonly tipo: string;
	readonly sectionTipo: string;
	readonly sqo: Record<string, unknown>;
	/** The searched sections (`sqo.section_tipo`). */
	readonly sections: readonly string[];
}

/**
 * The request as a plain link search, or null: not a SEARCH action, a Time
 * Machine or related read, a section source, a `source.properties` that names
 * more than presentation (it could declare a config or an order of its own),
 * or no plain section to search.
 */
function plainLinkSearch(rqo: LinkSearchRequest): PlainLinkSearch | null {
	const sqo = rqo.sqo as Record<string, unknown> | null | undefined;
	const link = linkSourceOf(rqo.source);
	if (link === null || sqo === undefined || sqo === null || !isMatrixSearch(sqo)) return null;
	const sections = plainSections(sqo.section_tipo);
	return sections === null ? null : { ...link, sqo, sections };
}

/**
 * The component a search is made through, or null: not a SEARCH action, a
 * section source (it names itself), a source in a log section (the Time Machine
 * and the activity log are read as they are, never through a link), or
 * `source.properties` that name more than presentation.
 */
function linkSourceOf(
	source: LinkSearchRequest['source'],
): { tipo: string; sectionTipo: string } | null {
	if (source?.action !== 'search' || !presentationOnly(source.properties)) return null;
	const { tipo, section_tipo: sectionTipo } = source;
	if (typeof tipo !== 'string' || typeof sectionTipo !== 'string') return null;
	return isLinkOfSection(tipo, sectionTipo) ? { tipo, sectionTipo } : null;
}

/** A component of a section (not the section itself), outside the log sections. */
function isLinkOfSection(tipo: string, sectionTipo: string): boolean {
	return tipo !== sectionTipo && !LOG_SECTION_POLICY.has(sectionTipo);
}

/**
 * `source.properties` keys that only change how the component is DRAWN: none of
 * them reaches the request_config a search is built from, the columns it reads
 * or the order of its rows. The client echoes such properties on ordinary
 * requests (a tool's caller carries its css). An allow-list: `source` (the
 * request_config), `mode` (a config is built per mode) and every key not named
 * here keep the projects rule.
 */
const PRESENTATION_ONLY_PROPERTIES: ReadonlySet<string> = new Set([
	'css',
	'view',
	'children_view',
	'default_view',
	'show_interface',
	'label',
	'with_value',
	'fields_separator',
	'records_separator',
]);

/** No `source.properties`, or a plain object of presentation keys only. */
function presentationOnly(properties: unknown): boolean {
	if (!isPresent(properties)) return true;
	if (typeof properties !== 'object' || Array.isArray(properties)) return false;
	return Object.keys(properties as object).every((key) => PRESENTATION_ONLY_PROPERTIES.has(key));
}

function isMatrixSearch(sqo: Record<string, unknown>): boolean {
	return sqo.mode !== 'tm' && sqo.mode !== 'related';
}

/** `sqo.section_tipo` as a non-empty list of plain tipos, else null. */
function plainSections(declared: unknown): string[] | null {
	const list = typeof declared === 'string' ? [declared] : declared;
	if (!Array.isArray(list) || list.length === 0) return null;
	return list.every((entry) => typeof entry === 'string' && entry !== '')
		? [...new Set(list as string[])]
		: null;
}

/** A value that asks for something: not absent, not null, not `false`. */
function isPresent(value: unknown): boolean {
	return value !== undefined && value !== null && value !== false;
}

/**
 * The link of the request: the verified profile-read source when there is one,
 * else the component the caller WRITES through a verified chain (the raised
 * cell of a writer, writer_chain_scope.ts), else null. `resolved` is that
 * writer scope when Gate B already verified it for this request: the chain is
 * then not resolved a second time.
 */
async function searchLinkOf(
	principal: Principal,
	rqo: LinkSearchRequest,
	request: PlainLinkSearch,
	source: VerifiedLinkSource | undefined,
	resolved: WriterChainScope | undefined,
): Promise<SearchLink | null> {
	const declaredBy = (properties: unknown) =>
		declaredClausesOf(properties, principal, rqo, request);
	if (source !== undefined) return linkOfConfigs(source.configs, declaredBy(source.properties));
	const scope = resolved ?? (await writerScopeOf(principal, rqo, request));
	if (scope === null) return null;
	return linkOfConfigs(
		[scope.node.effectiveConfig],
		declaredBy(await getEffectivePropertiesByTipo(request.tipo)),
	);
}

/** What the configs of one link name ({@link SearchLink}). */
async function linkOfConfigs(
	configs: readonly (readonly object[])[],
	declared: DeclaredClauses,
): Promise<SearchLink> {
	const targets = new Set<string>();
	const columnPairs = new Set<string>();
	const orderPairs = new Set<string>();
	for (const config of configs) {
		for (const target of await dedaloTargetsOfConfig(config)) targets.add(target);
		for (const pair of slotPairsOf(config, COLUMN_SLOTS)) columnPairs.add(pair);
		for (const pair of slotPairsOf(config, ORDER_SLOTS)) orderPairs.add(pair);
	}
	return {
		targets,
		columnPairs,
		orderPairs,
		declared,
		breadcrumbTipos: breadcrumbTiposOf(configs),
		childrenRecursive: declaresChildrenRecursive(configs, declared.properties),
	};
}

/** What the component's ONTOLOGY properties declare beyond its columns (nothing of the request's sqo). */
function declaredClausesOf(
	properties: unknown,
	principal: Principal,
	rqo: LinkSearchRequest,
	request: PlainLinkSearch,
): DeclaredClauses {
	const listFields = new Map<string, string>();
	const verbatim = new Set<string>();
	for (const sqo of declaredSqos(properties)) {
		const declared = sqo as Record<string, unknown>;
		addListFields(listFields, declared.filter_by_list);
		for (const entry of ddoListOf(declared.order)) verbatim.add(canonical(entry));
		if (isPresent(declared.fixed_children_filter)) {
			verbatim.add(canonical(declared.fixed_children_filter));
		}
	}
	const owner = { sectionTipo: request.sectionTipo, sectionId: ownerRecordIdOf(rqo) };
	return { properties, owner, principal, listFields, verbatim };
}

/** The declared filter_by_list fields: component tipo → the section it is declared at. */
function addListFields(listFields: Map<string, string>, declared: unknown): void {
	for (const field of ddoListOf(declared)) {
		const { component_tipo: tipo, section_tipo: section } = field;
		if (typeof tipo === 'string' && typeof section === 'string') listFields.set(tipo, section);
	}
}

/** The record the search is made from (`source.section_id`), or null. */
function ownerRecordIdOf(rqo: LinkSearchRequest): number | string | null {
	const sectionId = (rqo.source as { section_id?: unknown } | undefined)?.section_id;
	return typeof sectionId === 'number' || typeof sectionId === 'string' ? sectionId : null;
}

/** A value as text that is the same for the same content, whatever its key order. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, entry) =>
		entry !== null && typeof entry === 'object' && !Array.isArray(entry)
			? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)))
			: entry,
	);
}

/**
 * THE FILTER LEAVES THE SERVER ITSELF RESOLVES for this link, caller and record:
 * the config's fixed_filter, expanded the way the emitted request_config carries
 * it (relations/request_config/filters.ts expandFixedFilter, audience 'reader').
 * The client copies those groups into its filter verbatim, so a leaf equal to
 * one of them, key for key, is the link's own narrowing and not a question the
 * client authored. Canonical text of each leaf.
 */
async function serverFilterLeaves(declared: DeclaredClauses): Promise<ReadonlySet<string>> {
	const leaves = new Set<string>();
	const { sectionTipo, sectionId } = declared.owner;
	await asCaller(declared.principal, async () => {
		for (const sqo of declaredSqos(declared.properties)) {
			const descriptors = (sqo as { fixed_filter?: unknown }).fixed_filter;
			collectLeaves(leaves, await expandFixedFilter(descriptors, sectionTipo, sectionId));
		}
	});
	return leaves;
}

/** Every leaf (an object with a `path`) under a filter tree. */
function collectLeaves(leaves: Set<string>, node: unknown): void {
	if (!isObjectLike(node)) return;
	if (!Array.isArray(node) && Array.isArray(node.path)) {
		leaves.add(canonical(node));
		return;
	}
	// a list of clauses, or a group: every entry / every operator's clauses
	for (const entry of Object.values(node)) collectLeaves(leaves, entry);
}

/**
 * The sections a filter_by_list field offers boxes of: the targets of that
 * field's own config, at the section the link declares it at.
 */
async function listOfferedSections(tipo: string, sectionTipo: string): Promise<Set<string>> {
	const config = await ownConfigOf(sectionTipo, tipo, await getEffectivePropertiesByTipo(tipo));
	return new Set(await dedaloTargetsOfConfig(config));
}

/** The verified chain the caller writes the request's component through, or null. */
async function writerScopeOf(
	principal: Principal,
	rqo: LinkSearchRequest,
	request: PlainLinkSearch,
): Promise<WriterChainScope | null> {
	const lang = rqo.source?.lang;
	return resolveWriterChainScope(principal, {
		tipo: request.tipo,
		sectionTipo: request.sectionTipo,
		callers: rqo.source?.callers,
		lang: typeof lang === 'string' ? lang : currentDataLang(),
	});
}

type ConfigItemLike = Partial<Record<string, { ddo_map?: unknown } | null>> & {
	sqo?: { children_recursive?: unknown } | null;
};

/** The tipos a config's columns show with `value_with_parents`. */
function breadcrumbTiposOf(configs: readonly (readonly unknown[])[]): Set<string> {
	const tipos = new Set<string>();
	for (const item of configs.flat() as ConfigItemLike[]) {
		for (const slot of COLUMN_SLOTS) {
			for (const ddo of ddoListOf(item?.[slot]?.ddo_map)) {
				if (ddo.value_with_parents === true && typeof ddo.tipo === 'string') tipos.add(ddo.tipo);
			}
		}
	}
	return tipos;
}

function ddoListOf(ddoMap: unknown): Record<string, unknown>[] {
	if (!Array.isArray(ddoMap)) return [];
	return ddoMap.filter(isObjectLike);
}

function declaresChildrenRecursive(
	configs: readonly (readonly unknown[])[],
	properties: unknown,
): boolean {
	const sqos = [
		...declaredSqos(properties),
		...(configs.flat() as ConfigItemLike[]).map((item) => item?.sqo),
	];
	return sqos.some(
		(sqo) => (sqo as { children_recursive?: unknown } | null)?.children_recursive === true,
	);
}

/** Every searched section is read-granted, or one Gate B opened through the writer's chain. */
async function sectionsOpened(
	principal: Principal,
	sections: readonly string[],
	opened: OpenedSections,
): Promise<boolean> {
	for (const section of sections) {
		if (opened?.sections.has(section) === true) continue;
		if ((await getPermissions(principal, section, section)) < 1) return false;
	}
	return true;
}

/** One request against one link, and what was already asked of the ontology. */
interface LinkBounds {
	readonly link: SearchLink;
	readonly request: PlainLinkSearch;
	/** `${tipo}\u0000${section}` → can a record of the section hold the component? */
	readonly tipoOnSection: Map<string, Promise<boolean>>;
	/** The server's own fixed_filter leaves, resolved once and only when a leaf needs them. */
	serverLeaves?: Promise<ReadonlySet<string>>;
}

function newBounds(link: SearchLink, request: PlainLinkSearch): LinkBounds {
	return { link, request, tipoOnSection: new Map() };
}

/** Is `value`, key for key, a leaf the server resolves from the link's own fixed_filter? */
async function isServerLeaf(value: unknown, bounds: LinkBounds): Promise<boolean> {
	const declared = bounds.link.declared;
	if (declared === null) return false;
	bounds.serverLeaves ??= serverFilterLeaves(declared);
	return (await bounds.serverLeaves).has(canonical(value));
}

/** Is `value`, key for key, an order entry or the fixed_children_filter the config declares? */
function isDeclaredVerbatim(value: unknown, bounds: LinkBounds): boolean {
	return bounds.link.declared?.verbatim.has(canonical(value)) === true;
}

/** The sqo keys this module knows how to bound; any other present key keeps the projects rule. */
const BOUNDED_SQO_KEYS: ReadonlySet<string> = new Set([
	'id',
	'section_tipo',
	'mode',
	'filter',
	'fixed_children_filter',
	'order',
	'limit',
	'offset',
	'total',
	'full_count',
	// record pins: an address, no field is read
	'filter_by_locators',
	'filter_by_locators_op',
	'allow_sub_select_by_id',
	'children_recursive',
	'parsed',
	'generated_time',
]);

/** Keys the sanitizer strips from a client sqo before anything reads them. */
const STRIPPED_KEYS: ReadonlySet<string> = new Set(SERVER_ONLY_SQO_KEYS);

/** The keys of a client object that reach the search and ask for something. */
function askedKeys(value: Record<string, unknown>): string[] {
	return Object.keys(value).filter((key) => !STRIPPED_KEYS.has(key) && isPresent(value[key]));
}

/** The whole sqo inside the link: known keys only, every filter and order path on its pairs. */
async function sqoBounded(sqo: Record<string, unknown>, bounds: LinkBounds): Promise<boolean> {
	if (!askedKeys(sqo).every((key) => BOUNDED_SQO_KEYS.has(key))) return false;
	if (sqo.children_recursive === true && !bounds.link.childrenRecursive) return false;
	if (!(await filterBounded(sqo.filter, bounds))) return false;
	if (!(await childrenFilterBounded(sqo.fixed_children_filter, bounds))) return false;
	return orderBounded(sqo.order, bounds);
}

/** `fixed_children_filter`: the one the config declares, or a filter judged like the client's own. */
async function childrenFilterBounded(filter: unknown, bounds: LinkBounds): Promise<boolean> {
	if (!isPresent(filter) || isDeclaredVerbatim(filter, bounds)) return true;
	return filterBounded(filter, bounds);
}

const BOOLEAN_OPERATORS: ReadonlySet<string> = new Set(['$and', '$or', '$not', '$nand', '$nor']);

/**
 * Leaf forms that read something a path does not name: another section's
 * records (`referenced_by`, `references`) or the legacy flattened locator key
 * (`use_function`, format 'function'). A `format` leaf is bounded only in its
 * 'relation' form ({@link relationLeafBounded}).
 */
const UNBOUNDED_LEAF_KEYS = ['referenced_by', 'references', 'use_function'] as const;

/** The one `format` this module bounds. */
const RELATION_FORMAT = 'relation';

/** A filter tree, at every nesting: groups of known operators over bounded leaves. */
async function filterBounded(node: unknown, bounds: LinkBounds): Promise<boolean> {
	if (!isPresent(node)) return true;
	if (Array.isArray(node)) return everyBounded(node, (clause) => filterBounded(clause, bounds));
	if (typeof node !== 'object') return false;
	const clause = node as Record<string, unknown>;
	const keys = askedKeys(clause);
	if (!keys.some((key) => key.startsWith('$'))) return leafBounded(clause, bounds);
	// a group holds operators only: a leaf key beside one is not read as written
	if (!keys.every((key) => BOOLEAN_OPERATORS.has(key))) return false;
	return everyBounded(keys, (key) => filterBounded(clause[key], bounds));
}

async function everyBounded<T>(
	list: readonly T[],
	bounded: (entry: T) => Promise<boolean>,
): Promise<boolean> {
	for (const entry of list) if (!(await bounded(entry))) return false;
	return true;
}

/**
 * One comparison. A leaf the CLIENT authors must start on a column of the link
 * or on the record id; on any other field only the server's own leaf passes
 * ({@link isServerLeaf}) — a client value on a field the caller is never shown
 * would tell hit from miss for a record of another project.
 */
async function leafBounded(leaf: Record<string, unknown>, bounds: LinkBounds): Promise<boolean> {
	if (UNBOUNDED_LEAF_KEYS.some((key) => isPresent(leaf[key]))) return false;
	if (isPresent(leaf.format)) return relationLeafBounded(leaf, bounds);
	const path = leaf.path;
	// no path: the search refuses a value there, so nothing is read
	if (!isPresent(path)) return true;
	if (!Array.isArray(path)) return false;
	if (await pathStartsOnColumn(path, bounds)) return true;
	return isServerLeaf(leaf, bounds);
}

/** An empty path (nothing is read), or one starting on a column of the link or the record id. */
async function pathStartsOnColumn(path: readonly unknown[], bounds: LinkBounds): Promise<boolean> {
	return path.length === 0 || rootStepBounded(path[0], bounds.link.columnPairs, bounds);
}

/**
 * A `format: 'relation'` leaf — what the autocomplete sends per CHECKED box of a
 * filter_by_list when not all are checked: "the row links this record".
 *
 * WHAT THE SEARCH READS THERE (search/conform.ts conformRelationLeaf): the
 * locators of `q`, matched against the row's relation index by the fields each
 * one carries (section_tipo, section_id, from_component_tipo, type — any other
 * field is refused). The PATH's component does not narrow the match; only a
 * locator's own `from_component_tipo` says which component's links are read. A
 * locator without one would match the links of EVERY component of the row, so
 * the leaf is bounded only when:
 *   - the path is exactly one step;
 *   - every locator of `q` is a plain object naming THAT component as its
 *     `from_component_tipo`;
 *   - the component is a column of the link, or one of its filter_by_list
 *     fields and every locator is a box that list offers the caller.
 * `q_operator` is not read by a relation leaf. Anything else — 'function', a
 * second step, a missing or different component — keeps the projects rule.
 */
async function relationLeafBounded(
	leaf: Record<string, unknown>,
	bounds: LinkBounds,
): Promise<boolean> {
	const tipo = relationLeafComponent(leaf);
	if (tipo === null) return false;
	const locators = relationLocatorsOf(leaf.q);
	if (!locators.every((locator) => locator?.from_component_tipo === tipo)) return false;
	if (await namedOnRows(bounds.link.columnPairs, tipo, bounds)) return true;
	return listOffers(tipo, locators, bounds);
}

/** Step values that name no relation component: nothing, or the record id. */
const NO_RELATION_COMPONENT: ReadonlySet<string> = new Set(['', 'section_id']);

/** The component of a relation leaf's ONE path step, or null: another format, another path shape. */
function relationLeafComponent(leaf: Record<string, unknown>): string | null {
	const path = leaf.path;
	if (leaf.format !== RELATION_FORMAT || !Array.isArray(path) || path.length !== 1) return null;
	const tipo = (path[0] as { component_tipo?: unknown } | null)?.component_tipo;
	return typeof tipo === 'string' && !NO_RELATION_COMPONENT.has(tipo) ? tipo : null;
}

/** `q` as its locators; a value that is no plain object stands as `null` (never bounded). */
function relationLocatorsOf(q: unknown): (Record<string, unknown> | null)[] {
	const items = Array.isArray(q) ? q : [q];
	if (items.length === 0) return [null];
	return items.map((item) => (isJsonObject(item) ? item : null));
}

/**
 * `tipo` is a filter_by_list field of the link and every locator is a box that
 * list offers THIS caller: a record of an offered section their own dd478 list
 * admits (the list drops the others, so a leaf naming one is no checked box; it
 * would tell which rows link a record the caller is never shown).
 */
async function listOffers(
	tipo: string,
	locators: readonly (Record<string, unknown> | null)[],
	bounds: LinkBounds,
): Promise<boolean> {
	const declared = bounds.link.declared;
	const declaredAt = declared?.listFields.get(tipo);
	if (declared === null || declaredAt === undefined) return false;
	const offered = await listOfferedSections(tipo, declaredAt);
	const allowed = await recordAllowList(declared.principal);
	return locators.every((locator) => {
		const section = locator?.section_tipo;
		const id = locator?.section_id;
		if (typeof section !== 'string' || !offered.has(section)) return false;
		if (typeof id !== 'number' && typeof id !== 'string') return false;
		return allowed.admits(section, Number(id));
	});
}

/** The record id: a path step that reads no field of the record. */
const RECORD_ID_TIPO = 'section_id';

/** A path's first step: the record id, or a pair of `pairs` on every searched section. */
async function rootStepBounded(
	step: unknown,
	pairs: ReadonlySet<string>,
	bounds: LinkBounds,
): Promise<boolean> {
	const tipo = (step as { component_tipo?: unknown } | null)?.component_tipo;
	if (typeof tipo !== 'string' || tipo === '') return false;
	return tipo === RECORD_ID_TIPO || namedOnRows(pairs, tipo, bounds);
}

/** The structural columns an order may name: they say nothing of a record's fields. */
const ORDER_IDENTITY_COLUMNS: ReadonlySet<unknown> = new Set(['section_id', 'id', 'section_tipo']);

/**
 * The order: each entry exactly one the config declares, or a `{direction, path}`
 * on a pair the link shows or offers to choose, or on the record id. Never a
 * field the link only searches or filters by: an order tells rank.
 */
async function orderBounded(order: unknown, bounds: LinkBounds): Promise<boolean> {
	if (!isPresent(order)) return true;
	if (!Array.isArray(order)) return false;
	return everyBounded(order, (entry) => orderEntryBounded(entry, bounds));
}

async function orderEntryBounded(entry: unknown, bounds: LinkBounds): Promise<boolean> {
	if (!isObjectLike(entry)) return false;
	if (isDeclaredVerbatim(entry, bounds)) return true;
	const path = clientOrderPath(entry);
	if (path === null) return false;
	const root = path[0] as { component_tipo?: unknown };
	return isPresent(root.component_tipo)
		? rootStepBounded(root, bounds.link.orderPairs, bounds)
		: true;
}

/** The path of a `{direction, path}` order entry whose every step is a form this module bounds, or null. */
function clientOrderPath(clause: Record<string, unknown>): unknown[] | null {
	if (!askedKeys(clause).every((key) => key === 'direction' || key === 'path')) return null;
	const path = clause.path;
	if (!Array.isArray(path) || path.length === 0) return null;
	return path.every(orderStepBounded) ? path : null;
}

/** An order step naming a `column` may name only a structural one (the engine's own ORDER_COLUMNS). */
function orderStepBounded(step: unknown): boolean {
	if (step === null || typeof step !== 'object') return false;
	const { component_tipo: tipo, column } = step as { component_tipo?: unknown; column?: unknown };
	if (isPresent(column)) return ORDER_IDENTITY_COLUMNS.has(column);
	return isPresent(tipo);
}

/**
 * The result columns, as the read serves them: the client's own non-empty
 * `show.ddo_map` (section/read.ts clientShowDdoMap). Without one the read
 * derives a default map this module has not judged, so nothing is lifted.
 */
async function columnsBounded(
	show: LinkSearchRequest['show'],
	bounds: LinkBounds,
): Promise<boolean> {
	const ddoMap = (show as { ddo_map?: unknown } | undefined)?.ddo_map;
	if (!Array.isArray(ddoMap) || ddoMap.length === 0) return false;
	return everyBounded(ddoMap, (ddo) => columnBounded(ddo, bounds));
}

/**
 * One column. A DIRECT one is read from each row's own record whatever section
 * it declares (section/read_source.ts emitRow), so it must be a column of the
 * link on every searched section. A NESTED one is read from its parent's target
 * records of the sections it declares, so each of those pairs must be one.
 */
async function columnBounded(ddo: unknown, bounds: LinkBounds): Promise<boolean> {
	const tipo = columnTipoOf(ddo, bounds);
	if (tipo === null) return false;
	const column = ddo as Record<string, unknown>;
	if (isDirectColumn(column.parent, bounds.request)) {
		return namedOnRows(bounds.link.columnPairs, tipo, bounds);
	}
	const declared = plainSections(column.section_tipo);
	if (declared === null) return false;
	return declared.every((section) => bounds.link.columnPairs.has(`${section}_${tipo}`));
}

/** A column's tipo, or null: not a ddo, no tipo, or a breadcrumb the link does not declare. */
function columnTipoOf(ddo: unknown, bounds: LinkBounds): string | null {
	if (!isObjectLike(ddo)) return null;
	const tipo = ddo.tipo;
	if (typeof tipo !== 'string' || tipo === '') return null;
	if (ddo.value_with_parents === true && !bounds.link.breadcrumbTipos.has(tipo)) return null;
	return tipo;
}

/** A column the rows emit from their own record: no parent, 'self', the source or a searched section. */
function isDirectColumn(parent: unknown, request: PlainLinkSearch): boolean {
	if (parent === undefined || parent === null || parent === 'self') return true;
	return parent === request.tipo || request.sections.includes(parent as string);
}

/**
 * Is `tipo` named by `pairs` on every searched section whose records can hold
 * it? A section the component does not belong to holds no value of it (a
 * multi-target config keeps its per-section columns), so it asks nothing there.
 */
async function namedOnRows(
	pairs: ReadonlySet<string>,
	tipo: string,
	bounds: LinkBounds,
): Promise<boolean> {
	for (const section of bounds.request.sections) {
		if (pairs.has(`${section}_${tipo}`)) continue;
		if (await recordsCanHold(tipo, section, bounds)) return false;
	}
	return true;
}

/** Can a record of `section` hold `tipo`? Unknown ownership answers yes (fails closed). */
function recordsCanHold(tipo: string, section: string, bounds: LinkBounds): Promise<boolean> {
	const key = `${tipo}\u0000${section}`;
	let answer = bounds.tipoOnSection.get(key);
	if (answer === undefined) {
		answer = ownedBySection(tipo, section);
		bounds.tipoOnSection.set(key, answer);
	}
	return answer;
}

async function ownedBySection(tipo: string, section: string): Promise<boolean> {
	if (RECORD_WIDE_TIPOS.has(tipo)) return true;
	if ((await getAncestorSectionTipo(tipo)) === null) return true;
	return tipoBelongsToSection(tipo, section);
}
