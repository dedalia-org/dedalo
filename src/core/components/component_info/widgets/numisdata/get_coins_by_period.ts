/**
 * get_coins_by_period widget (PHP core/widgets/numisdata/get_coins_by_period).
 *
 * Grouped coin count per chronological period. The thesaurus target_sections
 * load whole; roots come from the hierarchy1 registry records pointing at
 * them; terms flatten depth-first — over the COMPUTED children
 * (relations/children.ts getChildren, RCY-166: never a stored hierarchy49) —
 * with parent locator stamps; each qualifying
 * coin routes its period locator to the matching term. EVERY locator match
 * (coin period → term, tree child → row, parent stamp → term) is the locator
 * law — compareLocators on section_tipo (strict) + section_id (loose: int 187
 * == "187"), so INT-canonical locators (WC-2026-08-10) and surviving legacy
 * string ones both match; the "duplicated" flag is isFlagSet. use_parent rolls
 * counts up to the ancestor whose model — the FIRST hierarchy27 locator, v6
 * semantics (resolveModelSectionId) — is the target section_id. PHP's strict
 * === over string rows and frozen v7's is_object() model check (never true
 * for the array relation bag) made the widget route everything to '?':
 * WC-2026-11-12-numisdata-widgets-locator-law.
 *
 * PHP array_filter KEY-PRESERVATION quirk: the emitted 'period' value is a
 * JSON OBJECT keyed by original index when the surviving terms are not a
 * 0-based contiguous prefix, an ARRAY otherwise. Replicated verbatim.
 *
 * Pure seams (extracted 2026-08-08, gate test/unit/coins_by_period_widget_native.test.ts):
 * routeCoinsToPeriods / buildPeriodValue / expandHierarchyChildren /
 * findParentWithModel. The two recursive ones carry CYCLE GUARDS — the only
 * behaviour change; read each function header before touching them, above all
 * why expandHierarchyChildren's guard is PATH-scoped and must never become a
 * traversal-global de-duplicator.
 */

import { compareLocators, type Locator } from '../../../../concepts/locator.ts';
import { sql } from '../../../../db/postgres.ts';
import { getMatrixTableFromTipo } from '../../../../ontology/resolver.ts';
import {
	findTyped,
	type InfoWidgetDescriptor,
	isFlagSet,
	readWidgetComponentData,
	type TypedInput,
	type WidgetContext,
	type WidgetItem,
} from '../widget_common.ts';

export interface HierarchyEntry {
	section_id: unknown;
	section_tipo: unknown;
	parent: { section_tipo?: unknown; section_id?: unknown } | null;
	label: string | null;
	count: number | null;
	model_section_id: unknown;
}

const HIERARCHY_SECTION = 'hierarchy1';
const HIERARCHY_TARGET_SECTION = 'hierarchy53';
const HIERARCHY_CHILDREN = 'hierarchy45';
const TS_MODEL = 'hierarchy27';

/** The `period` input of a block (ontology-authored widget config). */
type PeriodInput = TypedInput & {
	target_sections?: string[];
	// KEPT UNION: ontology-authored widget config (properties.widgets[].ipo),
	// where the shipped bytes are strings; compared numerically only.
	target_model_section_id?: number | string;
	use_parent?: boolean;
};

/** One ipo block's inputs, or null when a required one is missing. */
interface CoinsByPeriodInputs {
	source: TypedInput;
	period: PeriodInput;
	duplicated: TypedInput;
	coinSection: string;
}

function readInputs(input: unknown[]): CoinsByPeriodInputs | null {
	const source = findTyped(input, 'source');
	const period = findTyped(input, 'period') as PeriodInput | undefined;
	const duplicated = findTyped(input, 'duplicated');
	if (duplicated === undefined || source === undefined || period === undefined) return null;
	const coinSection = findTyped(input, 'target_component_section_id')?.section_tipo ?? '';
	return { source, period, duplicated, coinSection };
}

async function computeGetCoinsByPeriod(
	ipo: unknown[],
	context: WidgetContext,
): Promise<WidgetItem[]> {
	const data: WidgetItem[] = [];
	for (const [key, entry] of ipo.entries()) {
		const block = entry as { input?: unknown; output?: unknown };
		const inputs = readInputs(Array.isArray(block.input) ? block.input : []);
		if (inputs === null) continue;
		const value = await computePeriodValue(inputs, context);
		if (value === SKIP_BLOCK) continue;
		if (value === EMPTY_SOURCE) return [];
		data.push(...periodItems(key, block.output, value));
	}
	return data;
}

/** The widget items of one block: each declared output id, `period` valued. */
function periodItems(key: number, output: unknown, value: unknown): WidgetItem[] {
	const outputs = (Array.isArray(output) ? output : []) as { id?: string }[];
	return outputs.map((dataMap) => {
		const id = dataMap.id ?? '';
		return {
			widget: 'get_coins_by_period',
			key,
			widget_id: id,
			value: id === 'period' ? value : null,
		};
	});
}

/** computePeriodValue: the block declares no source component (skipped). */
const SKIP_BLOCK: unique symbol = Symbol('get_coins_by_period.skip_block');
/** computePeriodValue: the source portal is empty (the widget answers []). */
const EMPTY_SOURCE: unique symbol = Symbol('get_coins_by_period.empty_source');

/** One block's `period` value, or one of the two early outcomes above. */
async function computePeriodValue(
	inputs: CoinsByPeriodInputs,
	context: WidgetContext,
): Promise<unknown> {
	const { period } = inputs;
	const targetSections = period.target_sections ?? [];
	const targetModelSectionId = period.target_model_section_id ?? 0;
	const tsRows = await loadThesaurusRows(targetSections);
	const orderedHierarchy = await loadOrderedHierarchy(targetSections, tsRows);
	const arHierarchies = await projectHierarchy(
		orderedHierarchy,
		targetModelSectionId,
		context.lang,
	);

	const coinRows = await readSourceCoins(inputs, context);
	if (typeof coinRows === 'symbol') return coinRows;

	// route each coin (counts are stamped onto arHierarchies in place)
	const emptyPeriodCount = routeCoinsToPeriods(
		arHierarchies,
		coinRows,
		period.component_tipo ?? '',
		inputs.duplicated.component_tipo ?? '',
		period.use_parent === true,
		targetModelSectionId,
	);
	return buildPeriodValue(arHierarchies, emptyPeriodCount);
}

/** source portal → coin id list → bulk rows (or the early outcome). */
async function readSourceCoins(
	inputs: CoinsByPeriodInputs,
	context: WidgetContext,
): Promise<CoinRow[] | typeof SKIP_BLOCK | typeof EMPTY_SOURCE> {
	const { source } = inputs;
	if (source.component_tipo === undefined) return SKIP_BLOCK;
	const portalData = (await readWidgetComponentData(
		source.section_tipo ?? context.sectionTipo,
		context.sectionId,
		source.component_tipo,
	)) as { section_id?: unknown }[];
	if (portalData.length === 0) return EMPTY_SOURCE;
	return await loadCoinRows(inputs.coinSection, portalData);
}

/** Every record of every target thesaurus section (section_id order). */
async function loadThesaurusRows(targetSections: readonly string[]): Promise<ThesaurusRow[]> {
	const tsRows: ThesaurusRow[] = [];
	for (const tsSection of targetSections) {
		const table = await getMatrixTableFromTipo(tsSection);
		if (table === null) continue;
		// section_id is the INT record address (emitted as such, WC-2026-08-10);
		// the matching below is the locator law, so string locators still match.
		const rows = (await sql.unsafe(
			`SELECT section_id, section_tipo, relation FROM "${table}" WHERE section_tipo = $1 ORDER BY section_id`,
			[tsSection],
		)) as ThesaurusRow[];
		tsRows.push(...rows);
	}
	return tsRows;
}

/**
 * The terms, depth-first from the roots of the hierarchy1 registry records
 * whose hierarchy53 names a target section — over the COMPUTED children
 * (RCY-166: never a stored hierarchy49, which v7 does not hold).
 */
async function loadOrderedHierarchy(
	targetSections: readonly string[],
	tsRows: ThesaurusRow[],
): Promise<ThesaurusRow[]> {
	const roots: AddressLocator[] = [];
	for (const tsSection of targetSections) {
		const registry = (await sql.unsafe(
			`SELECT relation->$2 AS children FROM matrix_hierarchy_main
			 WHERE section_tipo = $1
			   AND COALESCE(data->$3, string->$3)->0->>'value' = $4`,
			[HIERARCHY_SECTION, HIERARCHY_CHILDREN, HIERARCHY_TARGET_SECTION, tsSection],
		)) as { children: AddressLocator[] | null }[];
		for (const root of registry) roots.push(...(root.children ?? []));
	}
	const childrenIndex = await loadComputedChildren(tsRows, roots);
	const orderedHierarchy: ThesaurusRow[] = [];
	for (const locator of roots) {
		expandHierarchyChildren(tsRows, locator, null, orderedHierarchy, childrenIndex);
	}
	return orderedHierarchy;
}

/** Project the flattened terms to hierarchy entries with label + model. */
async function projectHierarchy(
	orderedHierarchy: readonly ThesaurusRow[],
	targetModelSectionId: number | string,
	lang: string,
): Promise<HierarchyEntry[]> {
	const arHierarchies: HierarchyEntry[] = [];
	for (const section of orderedHierarchy) {
		arHierarchies.push({
			section_id: section.section_id,
			section_tipo: section.section_tipo,
			parent: section.parent ?? null,
			label: await resolveThesaurusTerm(section.section_tipo, section.section_id, lang),
			count: null,
			model_section_id: resolveModelSectionId(section.relation, targetModelSectionId),
		});
	}
	return arHierarchies;
}

/** The coin rows the source portal lists, in one bulk read. */
async function loadCoinRows(
	coinSection: string,
	portalData: readonly { section_id?: unknown }[],
): Promise<CoinRow[]> {
	const coinTable = (await getMatrixTableFromTipo(coinSection)) ?? 'matrix';
	const idList = portalData
		.map((item) => Number(item.section_id))
		.filter((id) => Number.isFinite(id));
	return (await sql.unsafe(
		`SELECT section_id, relation FROM "${coinTable}"
		 WHERE section_tipo = $1 AND section_id = ANY($2::int[])
		 ORDER BY section_id`,
		[coinSection, `{${idList.join(',')}}`],
	)) as CoinRow[];
}

/** A thesaurus row as loaded from the target sections (pre-projection). */
export interface ThesaurusRow {
	section_id: unknown;
	section_tipo: string;
	relation: Record<string, unknown[]> | null;
	parent?: { section_tipo?: unknown; section_id?: unknown } | null;
}

/** A coin row: its relation bag is where the period + duplicated locators live. */
export interface CoinRow {
	section_id: unknown;
	relation: Record<string, unknown[]> | null;
}

/** Locator-law match on the address pair (section_tipo strict, section_id loose). */
function sameAddress(
	a: { section_tipo?: unknown; section_id?: unknown },
	b: { section_tipo?: unknown; section_id?: unknown },
): boolean {
	return compareLocators(a as Locator, b as Locator, ['section_tipo', 'section_id']);
}

/**
 * The use_parent MODEL of a thesaurus term: the section_id of its FIRST
 * hierarchy27 locator (v6 get_coins_by_period: array_find over the relations
 * by from_component_tipo hierarchy27 → that locator). The v7 relation bag
 * stores hierarchy27 as an ARRAY; frozen PHP v7 checked is_object() on it and
 * so never found a model — a regression, not a contract. A legacy non-array
 * object is still read. No model → target + 1, a value that can never match
 * (the PHP sentinel), so the term is skipped by the roll-up walk.
 */
export function resolveModelSectionId(
	relation: Record<string, unknown> | null | undefined,
	targetModelSectionId: number | string,
): unknown {
	const model = relation?.[TS_MODEL];
	const first: unknown = Array.isArray(model) ? model[0] : model;
	if (first !== null && typeof first === 'object' && 'section_id' in first) {
		return (first as { section_id?: unknown }).section_id;
	}
	return Number(targetModelSectionId) + 1;
}

/** Path key for the cycle guards — the row's OWN fields, so a locator whose
 * section_id is typed differently than the row never aliases another node. */
function pathKey(sectionTipo: unknown, sectionId: unknown): string {
	return `${String(sectionTipo)}/${String(sectionId)}`;
}

/**
 * Route every coin's period locators onto `arHierarchies`, stamping `count`
 * IN PLACE, and return the '?' catch-all total (null when nothing fell
 * through — the sentinel is only emitted when this is non-null).
 *
 * Catch-all feeders: a coin with no period locators at all, a locator with no
 * matching term (locator law), and — under use_parent — a term with no
 * matching-model ancestor. A coin whose "duplicated" flag is set is skipped
 * entirely (it feeds nothing).
 */
export function routeCoinsToPeriods(
	arHierarchies: HierarchyEntry[],
	coinRows: CoinRow[],
	periodTipo: string,
	duplicatedTipo: string,
	useParent: boolean,
	targetModelSectionId: number | string,
): number | null {
	let emptyPeriodCount: number | null = null;
	for (const row of coinRows) {
		if (isFlagSet(row.relation?.[duplicatedTipo] ?? [])) continue;

		const periodData = (row.relation?.[periodTipo] ?? []) as {
			section_tipo?: unknown;
			section_id?: unknown;
		}[];
		if (periodData.length === 0) {
			emptyPeriodCount = (emptyPeriodCount ?? 0) + 1;
			continue;
		}
		for (const currentPeriod of periodData) {
			const tsTerm = arHierarchies.find((el) => sameAddress(el, currentPeriod));
			if (tsTerm === undefined) {
				emptyPeriodCount = (emptyPeriodCount ?? 0) + 1;
				continue;
			}
			if (useParent) {
				const areaTerm = findParentWithModel(arHierarchies, tsTerm, targetModelSectionId);
				if (areaTerm === null) {
					emptyPeriodCount = (emptyPeriodCount ?? 0) + 1;
				} else {
					areaTerm.count = (areaTerm.count ?? 0) + 1;
				}
			} else {
				tsTerm.count = (tsTerm.count ?? 0) + 1;
			}
		}
	}
	return emptyPeriodCount;
}

/**
 * The emitted `period` value: the counted terms plus the '?' sentinel.
 *
 * PHP array_filter KEY PRESERVATION: the surviving terms keep their ORIGINAL
 * index. When those indices are a 0-based contiguous prefix the value is a
 * JSON ARRAY; otherwise it is an OBJECT keyed by the original index, and the
 * sentinel takes MAX(index)+1 (NOT surviving.length). Rewriting this as a
 * plain `.filter()` flips the wire shape — it is a contract, not a style.
 */
export function buildPeriodValue(
	arHierarchies: HierarchyEntry[],
	emptyPeriodCount: number | null,
): unknown {
	const surviving: [number, HierarchyEntry][] = [];
	arHierarchies.forEach((el, index) => {
		if (el.count !== null) surviving.push([index, el]);
	});
	const sentinel =
		emptyPeriodCount !== null
			? {
					section_id: null,
					section_tipo: null,
					parent: null,
					label: '?',
					count: emptyPeriodCount,
				}
			: null;
	const contiguous = surviving.every(([index], position) => index === position);
	if (contiguous) {
		return sentinel ? [...surviving.map(([, el]) => el), sentinel] : surviving.map(([, el]) => el);
	}
	const asObject: Record<string, unknown> = {};
	for (const [index, el] of surviving) asObject[String(index)] = el;
	if (sentinel) {
		const nextKey = surviving.length > 0 ? Math.max(...surviving.map(([i]) => i)) + 1 : 0;
		asObject[String(nextKey)] = sentinel;
	}
	return asObject;
}

/** A term's children, keyed by {@link childrenKey} of the term's row. */
export type ChildrenIndex = ReadonlyMap<string, readonly AddressLocator[]>;

type AddressLocator = { section_tipo?: unknown; section_id?: unknown };

/** The {@link ChildrenIndex} key of a thesaurus row (its OWN fields). */
export function childrenKey(row: { section_tipo: unknown; section_id: unknown }): string {
	return pathKey(row.section_tipo, row.section_id);
}

/** The one engine of a term's children: relations/children.ts getChildren. */
async function readComputedChildren(row: ThesaurusRow): Promise<AddressLocator[]> {
	const { getChildren } = await import('../../../../relations/children.ts');
	const children = await getChildren(row.section_id as number | string, row.section_tipo);
	return children.map((child) => ({
		section_tipo: child.section_tipo,
		section_id: child.section_id,
	}));
}

/**
 * The CHILDREN of every term reachable from `roots` (breadth-first, each term
 * read once), keyed by {@link childrenKey}. RCY-166 / RCX-178: the walk used to
 * read each term's STORED `relation.hierarchy49`; component_relation_children
 * is DERIVED in v7 (computed per read from "who declares me as parent",
 * relations/children.ts — RELATIONS_SPEC §6.3), so on v7 data no term below a
 * root was expanded and every coin filed under one was counted under '?'. The
 * children now come from getChildren, the read's own engine (its order: the
 * section_map thesaurus.order component, else the sibling order).
 * `readChildren` is the seam a pure gate substitutes.
 */
export async function loadComputedChildren(
	tsRows: ThesaurusRow[],
	roots: readonly AddressLocator[],
	readChildren: (row: ThesaurusRow) => Promise<AddressLocator[]> = readComputedChildren,
): Promise<Map<string, AddressLocator[]>> {
	const index = new Map<string, AddressLocator[]>();
	const queue: AddressLocator[] = [...roots];
	for (let locator = queue.shift(); locator !== undefined; locator = queue.shift()) {
		const row = tsRows.find((el) => sameAddress(el, locator as AddressLocator));
		if (row === undefined || index.has(childrenKey(row))) continue;
		const children = await readChildren(row);
		index.set(childrenKey(row), children);
		queue.push(...children);
	}
	return index;
}

/**
 * Depth-first flatten of one locator's subtree, stamping direct parents. The
 * children of a term are `childrenIndex`'s (the COMPUTED children,
 * {@link loadComputedChildren}).
 *
 * CYCLE GUARD (behaviour change, 2026-08-08): `seen` is PATH-SCOPED — a key is
 * added before descending and DELETED on the way back up. It stops a term that
 * is its own ancestor (a curator-made loop in hierarchy49) from recursing
 * forever; it deliberately does NOT de-duplicate. A term reachable from two
 * roots, or from two disjoint branches, is LEGITIMATELY expanded twice, and a
 * traversal-global Set would silently drop those real periods.
 */
export function expandHierarchyChildren(
	tsRows: ThesaurusRow[],
	locator: AddressLocator,
	parent: AddressLocator | null,
	out: ThesaurusRow[],
	childrenIndex: ChildrenIndex,
	seen: Set<string> = new Set<string>(),
): void {
	const row = tsRows.find((el) => sameAddress(el, locator));
	if (row === undefined) return;
	const key = childrenKey(row);
	if (seen.has(key)) return; // already on THIS path → the edge closes a cycle
	row.parent = parent;
	out.push(row);
	seen.add(key);
	for (const child of childrenIndex.get(key) ?? []) {
		expandHierarchyChildren(tsRows, child, locator, out, childrenIndex, seen);
	}
	seen.delete(key);
}

/**
 * Ancestor whose model_section_id matches (int-cast compare), else null.
 *
 * CYCLE GUARD (behaviour change, 2026-08-08): `seen` is call-scoped — this is
 * a single upward WALK, so a term met twice can only mean a parent loop and
 * revisiting it can never find a new answer. Returning null is safe by
 * construction: under use_parent a null routes that coin to the '?' catch-all,
 * exactly like a term with no matching-model ancestor.
 */
export function findParentWithModel(
	arHierarchies: HierarchyEntry[],
	term: HierarchyEntry,
	targetModelSectionId: number | string,
	seen: Set<string> = new Set<string>(),
): HierarchyEntry | null {
	// a model id (vocabulary record), not a locator: plain numeric identity
	const termModel = Number(term.model_section_id);
	if (termModel === Number(targetModelSectionId)) return term;
	const key = pathKey(term.section_tipo, term.section_id);
	if (seen.has(key)) return null; // parent loop → no ancestor answer exists
	seen.add(key);
	const parent = term.parent;
	if (parent === null || parent === undefined) return null;
	const parentTerm = arHierarchies.find((el) => sameAddress(el, parent));
	if (parentTerm === undefined) return null;
	return findParentWithModel(arHierarchies, parentTerm, targetModelSectionId, seen);
}

/** Thesaurus term label (PHP ts_object::get_term_by_locator): section_map term slice. */
async function resolveThesaurusTerm(
	sectionTipo: unknown,
	sectionId: unknown,
	lang: string,
): Promise<string | null> {
	const table = await getMatrixTableFromTipo(String(sectionTipo));
	if (table === null) return null;
	// Canonical (virtual-aware, cached) section_map accessor — S2-27: a raw
	// `WHERE parent = tipo` query returns nothing for a VIRTUAL thesaurus
	// section, silently falling back to hierarchy25 (wrong/empty term).
	const { getSectionMap } = await import('../../../../ontology/section_map.ts');
	const sectionMap = (await getSectionMap(String(sectionTipo))) as {
		thesaurus?: { term?: string | string[] };
	} | null;
	const declared = sectionMap?.thesaurus?.term;
	const termComponents =
		declared === undefined || declared === null
			? ['hierarchy25']
			: Array.isArray(declared)
				? declared
				: [declared];
	const rows = (await sql.unsafe(
		`SELECT string, data FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[String(sectionTipo), Number(sectionId)],
	)) as { string: Record<string, unknown[]> | null; data: Record<string, unknown[]> | null }[];
	const record = rows[0];
	if (record === undefined) return null;
	for (const component of termComponents) {
		const items = (record.string?.[component] ?? record.data?.[component] ?? []) as {
			lang?: string;
			value?: string;
		}[];
		const match = items.find((item) => item.lang === lang) ?? items[0];
		if (match?.value !== undefined && match.value !== '') return match.value;
	}
	return null;
}

export const get_coins_by_period: InfoWidgetDescriptor = {
	name: 'get_coins_by_period',
	path: '/numisdata/get_coins_by_period',
	computeData: computeGetCoinsByPeriod,
};
