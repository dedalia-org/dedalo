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

import { config } from '../../../../../config/config.ts';
import { chargeRequestBudget } from '../../../../api/request_budget.ts';
import { compareLocators, type Locator, locatorAddressKey } from '../../../../concepts/locator.ts';
import { int4RowIds } from '../../../../concepts/section_id.ts';
import { sql } from '../../../../db/postgres.ts';
import { DedaloError } from '../../../../errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../../../../ontology/resolver.ts';
import type { Principal } from '../../../../security/permissions.ts';
import {
	filterLocatorsInScope,
	type ScopeAddress,
	scopeRecords,
} from '../../../../security/record_scope.ts';
import { assertEmissionScoped } from '../../../../security/scope_ledger.ts';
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
	const arHierarchies = projectHierarchy(orderedHierarchy, targetModelSectionId);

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
	// coins are routed over the STORED tree (a roll-up crosses a term the reader may
	// not open); what is EMITTED is judged per record, before any label is read
	const withheldCount = await withholdUnreadableTerms(arHierarchies, context.principal);
	await labelCountedTerms(arHierarchies, context.lang);
	return buildPeriodValue(arHierarchies, addCounts(emptyPeriodCount, withheldCount));
}

/** Two '?' totals added; null when nothing fell into either. */
function addCounts(a: number | null, b: number | null): number | null {
	return a === null ? b : a + (b ?? 0);
}

/**
 * RDA-012: only a term the reader may open is emitted — section grant, projects
 * filter and dd478 list, the one record-scope predicate (scopeRecords). A counted
 * term outside it loses its row (address, label, parent) and its coins are
 * returned to be counted under '?', as a coin with no known period is; a readable
 * term under one emits `parent: null`. Returns the withheld coins, null when none.
 */
async function withholdUnreadableTerms(
	entries: readonly HierarchyEntry[],
	principal: Principal | undefined,
): Promise<number | null> {
	if (principal === undefined) return null; // nobody to judge (WidgetContext.principal)
	const counted = entries.filter((entry) => entry.count !== null);
	const emitted = counted
		.flatMap((entry) => [entry, entry.parent ?? entry])
		.map(
			({ section_tipo, section_id }): ScopeAddress => ({
				section_tipo: String(section_tipo),
				section_id: section_id as ScopeAddress['section_id'],
			}),
		);
	const admitted = await scopeRecords(principal, emitted);
	const readable = new Set(admitted.map(addressKey));
	const withheld = counted.filter((entry) => !readable.has(addressKey(entry)));
	const coins = withheld.reduce((sum, entry) => sum + Number(entry.count), 0);
	for (const entry of withheld) entry.count = null;
	const kept = counted.filter((entry) => entry.count !== null);
	for (const entry of kept) admitEmittedTerm(entry, readable);
	return withheld.length === 0 ? null : coins;
}

/** Ledger one emitted term; its parent is named only when it is readable too. */
function admitEmittedTerm(entry: HierarchyEntry, readable: ReadonlySet<string | null>): void {
	assertEmissionScoped('get_coins_by_period.term', String(entry.section_tipo), entry.section_id);
	if (entry.parent !== null && !readable.has(addressKey(entry.parent))) entry.parent = null;
}

/** Stamp the label of every term that is emitted (a counted one), and of no other. */
async function labelCountedTerms(entries: readonly HierarchyEntry[], lang: string): Promise<void> {
	const counted = entries.filter((entry) => entry.count !== null);
	const labels = await resolveThesaurusTerms(counted, lang);
	for (const entry of counted) {
		entry.label = labels.get(termLabelKey(entry.section_tipo, entry.section_id)) ?? null;
	}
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
	const { principal } = context;
	let scopedPortal = portalData;
	if (principal !== undefined) {
		const locators = portalData
			.map((item) => ({
				section_tipo: inputs.coinSection,
				section_id: Number(item.section_id),
			}))
			.filter((loc) => Number.isInteger(loc.section_id) && loc.section_id > 0);
		const kept = await filterLocatorsInScope(locators, principal, config.usersSectionTipo);
		const allowed = new Set(kept.map((loc) => Number(loc.section_id)));
		scopedPortal = portalData.filter((item) => allowed.has(Number(item.section_id)));
	}
	if (scopedPortal.length === 0) return EMPTY_SOURCE;
	return await loadCoinRows(inputs.coinSection, scopedPortal);
}

/**
 * Every record of every target thesaurus section (section_id order) — the routing
 * index, not an answer: what leaves is judged by {@link withholdUnreadableTerms}.
 */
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
		// the whole thesaurus is loaded (the routing index); weighed per row read
		chargeRequestBudget(rows.length, 'get_coins_by_period.thesaurus_rows');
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
	// ONE walk state for every root: the emitted-row bound counts the whole flatten
	const walk = newHierarchyWalk(tsRows);
	for (const locator of roots) {
		expandHierarchyChildren(
			tsRows,
			locator,
			null,
			orderedHierarchy,
			childrenIndex,
			new Set(),
			walk,
		);
	}
	return orderedHierarchy;
}

/** Project the flattened terms to hierarchy entries (label: {@link labelCountedTerms}). */
function projectHierarchy(
	orderedHierarchy: readonly ThesaurusRow[],
	targetModelSectionId: number | string,
): HierarchyEntry[] {
	return orderedHierarchy.map((section) => ({
		section_id: section.section_id,
		section_tipo: section.section_tipo,
		parent: section.parent ?? null,
		label: null,
		count: null,
		model_section_id: resolveModelSectionId(section.relation, targetModelSectionId),
	}));
}

/** The coin rows the source portal lists, in one bulk read (exported for int4_row_ids_native). */
export async function loadCoinRows(
	coinSection: string,
	portalData: readonly { section_id?: unknown }[],
): Promise<CoinRow[]> {
	const coinTable = (await getMatrixTableFromTipo(coinSection)) ?? 'matrix';
	// the int4 row-id law: a portal id no row can hold names no coin
	const idList = int4RowIds(portalData.map((item) => Number(item.section_id)));
	if (idList.length === 0) return [];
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

/**
 * THE ADDRESS KEY of the locator law on (section_tipo, section_id): two values
 * have the same key EXACTLY when {@link sameAddress} holds. The law's own key
 * (concepts/locator.ts), never a second spelling of it: it turns the O(n)
 * `find(sameAddress)` per lookup into one map read (RCZ-011); the equivalence is
 * pinned by coins_by_period_lattice_native.
 */
export const addressKey = locatorAddressKey;

/** The FIRST element of `list` at each address key — `find(sameAddress)` as a map. */
export function firstByAddress<T>(list: readonly T[]): Map<string, T> {
	const index = new Map<string, T>();
	for (const element of list) {
		const key = addressKey(element);
		if (key !== null && !index.has(key)) index.set(key, element);
	}
	return index;
}

/** `list.find((el) => sameAddress(el, address))`, answered from its {@link firstByAddress} index. */
function findByAddress<T>(index: ReadonlyMap<string, T>, address: unknown): T | undefined {
	const key = addressKey(address);
	return key === null ? undefined : index.get(key);
}

/** Locator-law match on the address pair (section_tipo strict, section_id loose). */
export function sameAddress(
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
	const termsByAddress = firstByAddress(arHierarchies);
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
			const tsTerm = findByAddress(termsByAddress, currentPeriod);
			if (tsTerm === undefined) {
				emptyPeriodCount = (emptyPeriodCount ?? 0) + 1;
				continue;
			}
			if (useParent) {
				const areaTerm = findParentWithModel(
					arHierarchies,
					tsTerm,
					targetModelSectionId,
					new Set(),
					termsByAddress,
				);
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

/**
 * The {@link ChildrenIndex} key of a thesaurus row (its OWN fields) — the SAME
 * text as relations/children.ts subtreeNodeKey, the key the computed adjacency
 * files children under (pinned by coins_by_period_computed_children_native).
 */
export function childrenKey(row: { section_tipo: unknown; section_id: unknown }): string {
	// a numeric id in its canonical int text ('05' and 5 are one node); any other
	// id verbatim (never collapsed to NaN)
	const id = Number(row.section_id);
	return `${String(row.section_tipo)}_${Number.isFinite(id) ? id : String(row.section_id)}`;
}

/**
 * The ORDERED children of every term below `roots` (those `tsRows` holds),
 * keyed by {@link childrenKey}. RCY-166 / RCX-178: the walk used to read each
 * term's STORED `relation.hierarchy49`; component_relation_children is DERIVED
 * in v7 (computed per read from "who declares me as parent", relations/children.ts
 * — RELATIONS_SPEC §6.3), so on v7 data no term below a root was expanded and
 * every coin filed under one was counted under '?'. The children now come from
 * the children engine's own subtree adjacency (getSubtreeAdjacency: one edge
 * fetch + one order read per group whatever the thesaurus size — never one
 * query per term; its order is the tree's: section_map thesaurus.order, else
 * the sibling order; past the subtree caps it refuses loudly).
 */
export async function loadComputedChildren(
	tsRows: readonly ThesaurusRow[],
	roots: readonly AddressLocator[],
): Promise<ChildrenIndex> {
	const held = new Set(tsRows.map(childrenKey));
	const walkRoots = roots
		.filter((root) => root.section_tipo !== undefined && root.section_id !== undefined)
		.map((root) => ({
			section_tipo: String(root.section_tipo),
			section_id: Number(root.section_id),
		}))
		.filter((root) => held.has(childrenKey(root)));
	const { getSubtreeAdjacency } = await import('../../../../relations/children.ts');
	return getSubtreeAdjacency(walkRoots);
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
	walk: HierarchyWalk = newHierarchyWalk(tsRows),
): void {
	const row = findByAddress(walk.rows, locator);
	if (row === undefined) return;
	const key = childrenKey(row);
	if (seen.has(key)) return; // already on THIS path → the edge closes a cycle
	emitHierarchyRow(walk, locator);
	row.parent = parent;
	out.push(row);
	seen.add(key);
	for (const child of childrenIndex.get(key) ?? []) {
		expandHierarchyChildren(tsRows, child, locator, out, childrenIndex, seen, walk);
	}
	seen.delete(key);
}

/**
 * ONE flatten's shared state (RCZ-011): the rows by address (one map read per
 * term, not a scan of the thesaurus) and the EMITTED-ROW BOUND. The guard above
 * is path-scoped by design — a term under two branches is a real period twice —
 * so a poly-hierarchy DIAMOND LATTICE (A0→{B1,C1}→A1→…, legal) flattens to one
 * row per PATH: 2^k rows for k diamonds, synchronous. Every emitted row is
 * charged on the request budget before it is pushed, and past `maxRows`
 * (CHILDREN_RECURSIVE_MAX_NODES — the children engine's own bound) the widget
 * REFUSES `relation.subtree_too_large` instead of blocking the event loop.
 */
export interface HierarchyWalk {
	readonly rows: ReadonlyMap<string, ThesaurusRow>;
	emitted: number;
	readonly maxRows: number;
}

/**
 * The bound on one flatten's emitted rows — the children engine's node bound
 * (CHILDREN_RECURSIVE_MAX_NODES, equal by gate; not imported: this module reaches
 * the children engine only through a dynamic import).
 */
export const COINS_BY_PERIOD_MAX_ROWS = 200_000;

export function newHierarchyWalk(
	tsRows: readonly ThesaurusRow[],
	maxRows: number = COINS_BY_PERIOD_MAX_ROWS,
): HierarchyWalk {
	return { rows: firstByAddress(tsRows), emitted: 0, maxRows };
}

/** Count (charge, bound) one emitted row BEFORE it is pushed. */
function emitHierarchyRow(walk: HierarchyWalk, locator: AddressLocator): void {
	walk.emitted++;
	if (walk.emitted > walk.maxRows) {
		throw new DedaloError('relation.subtree_too_large', {
			message: `get_coins_by_period: the period thesaurus flattens to more than ${walk.maxRows} rows (a poly-hierarchy expanded once per path)`,
			coordinates: {
				section_tipo: String(locator.section_tipo),
				// log-only coordinate: the address key, never a minted section_id
				address: addressKey(locator) ?? '',
			},
			details: { limit: 'nodes', cap: walk.maxRows },
		});
	}
	chargeRequestBudget(1, 'get_coins_by_period.term_row');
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
	termsByAddress: ReadonlyMap<string, HierarchyEntry> = firstByAddress(arHierarchies),
): HierarchyEntry | null {
	// a model id (vocabulary record), not a locator: plain numeric identity
	const termModel = Number(term.model_section_id);
	if (termModel === Number(targetModelSectionId)) return term;
	const key = pathKey(term.section_tipo, term.section_id);
	if (seen.has(key)) return null; // parent loop → no ancestor answer exists
	seen.add(key);
	const parent = term.parent;
	if (parent === null || parent === undefined) return null;
	const parentTerm = findByAddress(termsByAddress, parent);
	if (parentTerm === undefined) return null;
	return findParentWithModel(arHierarchies, parentTerm, targetModelSectionId, seen, termsByAddress);
}

/** The label map key of a term (its own section_tipo + numeric section_id). */
function termLabelKey(sectionTipo: unknown, sectionId: unknown): string {
	return `${String(sectionTipo)}/${Number(sectionId)}`;
}

/**
 * Every given term's label (PHP ts_object::get_term_by_locator: the
 * section_map term slice), ONE READ PER SECTION (RCZ-011): a term emitted on
 * several paths, and every term of a section, share one statement — it was one
 * statement + one section_map lookup per emitted row. Each distinct term is
 * charged before the read.
 */
async function resolveThesaurusTerms(
	rows: readonly { section_tipo: unknown; section_id: unknown }[],
	lang: string,
): Promise<Map<string, string | null>> {
	const idsBySection = new Map<string, number[]>();
	for (const row of rows) {
		const ids = idsBySection.get(String(row.section_tipo)) ?? [];
		ids.push(Number(row.section_id));
		idsBySection.set(String(row.section_tipo), ids);
	}
	const labels = new Map<string, string | null>();
	for (const [sectionTipo, sectionIds] of idsBySection) {
		const ids = int4RowIds(sectionIds);
		chargeRequestBudget(ids.length, 'get_coins_by_period.term_labels');
		for (const [sectionId, label] of await readSectionTermLabels(sectionTipo, ids, lang)) {
			labels.set(termLabelKey(sectionTipo, sectionId), label);
		}
	}
	return labels;
}

/** One section's term labels for `ids`, in one statement (absent records: no entry). */
async function readSectionTermLabels(
	sectionTipo: string,
	ids: readonly number[],
	lang: string,
): Promise<Map<number, string | null>> {
	const labels = new Map<number, string | null>();
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null || ids.length === 0) return labels;
	const termComponents = await termComponentsOf(sectionTipo);
	const rows = (await sql.unsafe(
		`SELECT section_id, string, data FROM "${table}"
		 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[sectionTipo, `{${ids.join(',')}}`],
	)) as TermRecord[];
	for (const record of rows) {
		const label = await termLabelOf(sectionTipo, record, termComponents, lang);
		labels.set(Number(record.section_id), label);
	}
	return labels;
}

/** A thesaurus record's label columns. */
interface TermRecord {
	section_id: unknown;
	string: Record<string, unknown[]> | null;
	data: Record<string, unknown[]> | null;
}

/**
 * The term components of a thesaurus section: its section_map `thesaurus.term`,
 * else hierarchy25. Canonical (virtual-aware, cached) section_map accessor —
 * S2-27: a raw `WHERE parent = tipo` query returns nothing for a VIRTUAL
 * thesaurus section, silently falling back to hierarchy25 (wrong/empty term).
 */
async function termComponentsOf(sectionTipo: string): Promise<string[]> {
	const { getSectionMap } = await import('../../../../ontology/section_map.ts');
	const sectionMap = (await getSectionMap(sectionTipo)) as {
		thesaurus?: { term?: string | string[] };
	} | null;
	const declared = sectionMap?.thesaurus?.term;
	if (declared === undefined || declared === null) return ['hierarchy25'];
	return Array.isArray(declared) ? declared : [declared];
}

/** The first term of the record that holds a text, in `lang` or its fallback (the tree's law, RDA-672). */
async function termLabelOf(
	sectionTipo: string,
	record: TermRecord,
	termComponents: readonly string[],
	lang: string,
): Promise<string | null> {
	// lazy:cycle the term resolver reads components, and an info widget is one
	const { stringTermFragment } = await import('../../../../ts_object/term_resolver.ts');
	for (const component of termComponents) {
		const items = (record.string?.[component] ?? record.data?.[component] ?? []) as {
			lang?: string;
			value?: unknown;
		}[];
		const { text } = await stringTermFragment(sectionTipo, component, items, lang);
		if (text !== '') return text;
	}
	return null;
}

export const get_coins_by_period: InfoWidgetDescriptor = {
	name: 'get_coins_by_period',
	path: '/numisdata/get_coins_by_period',
	computeData: computeGetCoinsByPeriod,
};
