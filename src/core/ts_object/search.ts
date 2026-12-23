/**
 * TREE SEARCH (PHP area_thesaurus::search_thesaurus :551 + get_hierarchy_terms_sqo
 * :764) — resolve keyword/pinned search hits into a partial tree the client can
 * render: every hit plus the full ancestor chain of each hit (top-down), with the
 * sibling list at each ancestor level — BOUNDED (RCX-109): a level past
 * TREE_SEARCH_SIBLINGS_PER_LEVEL, or past the answer's node budget, is a page,
 * described in `level_pagination` (RCY-224).
 *
 * searchThesaurus runs the (sanitized) client SQO, then per hit walks
 * getParentsRecursive, dedups nodes by `${tipo}:${id}` in insertion order, and
 * builds a TsNodeData for each. Root-level nodes get their display order from the
 * hierarchy main record (getMainOrder); children get a POSITIONAL order (index+1,
 * NOT the stored order value — PHP quirk preserved).
 *
 * getHierarchyTermsSqo builds the pinned-nodes SQO (an $or of $and groups). It
 * reproduces the PHP SHARED-$path MUTATION QUIRK: the `path` object is reused
 * across loop iterations by reference, so in the serialized SQO every group's
 * path.section_tipo ends up equal to the LAST node's section_tipo. Parity over
 * "fixing" (ledgered) — the live PHP JSON is the contract.
 */

import type { StoredSectionId } from '../concepts/locator.ts';
import { canonicalizeStoredSectionId, isSectionId } from '../concepts/section_id.ts';
import { sanitizeClientSqo } from '../concepts/sqo.ts';
import { sql } from '../db/postgres.ts';
import { hierarchyTldEqualsSql } from '../ontology/ontology_tipos.ts';
import { getTldFromTipo, safeTld } from '../ontology/tld.ts';
import { getChildren } from '../relations/children.ts';
import {
	getParentsRecursive,
	type ParentLocator,
	type RecursionError,
} from '../relations/parent.ts';
import { runSearch } from '../search/search_statement.ts';
import { buildSearchSql } from '../search/sql_assembler.ts';
import type { Principal } from '../security/permissions.ts';
import { scopeRecords } from '../security/record_scope.ts';
import { fetchNodeInfo } from './node_repository.ts';
import { buildNodeData, type TsNodeData, withheldNodeData } from './ts_object.ts';

/**
 * The main display order of a TLD (PHP hierarchy::get_main_order → ontology::
 * get_main_order, since `hierarchy extends ontology`). It reads the ONTOLOGY MAIN
 * record (matrix_ontology_main / ontology35) for the TLD — NOT matrix_hierarchy_main
 * — then its hierarchy48 order. A thesaurus TLD with no ontology-main record (the
 * common case, e.g. 'tchi') resolves to NULL → the tree root order is null. Only
 * when an ontology main exists is the numeric hierarchy48 (default 0) returned.
 */
async function getMainOrder(tld: string | null): Promise<number | null> {
	const safe = tld === null ? null : safeTld(tld.trim().toLowerCase());
	if (safe === null) return null;
	const rows = (await sql.unsafe(
		`SELECT "number"->'hierarchy48'->0->>'value' AS ord
		 FROM matrix_ontology_main
		 WHERE section_tipo = 'ontology35'
		   AND ${hierarchyTldEqualsSql('$1')}
		 ORDER BY section_id LIMIT 1`,
		[safe],
	)) as { ord: string | null }[];
	if (rows.length === 0) return null; // no ontology main → null (order null)
	const value = rows[0]?.ord;
	return value !== null && value !== undefined ? Math.trunc(Number(value)) : 0;
}

export interface SearchThesaurusResult {
	result: TsNodeData[];
	msg: string;
	errors: RecursionError[];
	total: number;
	/** The raw hits: `section_id` is the matrix table's own int PK column. */
	found: { section_tipo: string; section_id: number }[];
	/**
	 * A sibling level was cut at TREE_SEARCH_SIBLINGS_PER_LEVEL, or the answer
	 * reached TREE_SEARCH_MAX_NODES (RCX-109): the tree is partial — the levels
	 * open in full through get_children_data.
	 */
	truncated: boolean;
	/**
	 * Per CUT level (RC delta re-audit RCY-224), keyed by the ancestor's ts_id:
	 * the level is a page of the ancestor's children — `total` the stored count
	 * (inverse relations always complete), `offset` 0, `limit` the leading
	 * positions this answer covers (TREE_SEARCH_SIBLINGS_PER_LEVEL, fewer when
	 * the node budget ran out inside the level). A position in that page that
	 * is absent was pruned by the record scope; the hit's own path node may
	 * also ride past it. The client keeps the level's pager from it, so the
	 * rest of the level opens through get_children_data at offset `limit`.
	 * A level shown whole has no entry — nor has one under an ancestor
	 * withheld as out of scope (its stored count is not the caller's to know).
	 */
	level_pagination: Record<string, LevelPagination>;
}

/** One cut level's page (SearchThesaurusResult.level_pagination). */
export interface LevelPagination {
	total: number;
	limit: number;
	offset: 0;
}

/**
 * THE SEARCH TREE'S BOUNDS (RC deep audit RCX-109). Before them every hit
 * re-expanded every ancestor level (an unpaged children read + a node-info
 * batch per hit, per level, even for an ancestor already expanded), so the cost
 * was O(hits × depth × siblings). Now an ancestor's siblings are expanded ONCE
 * per search, a level shows at most {@link TREE_SEARCH_SIBLINGS_PER_LEVEL}
 * siblings (the children door's default page) plus the node on the hit's path,
 * and one answer holds at most {@link TREE_SEARCH_MAX_NODES} sibling nodes.
 * A cut is said: `truncated: true` on the answer, and the cut level's own
 * page in `level_pagination` (RCY-224) — the client keeps that level's pager
 * and opens the rest through get_children_data.
 */
export const TREE_SEARCH_SIBLINGS_PER_LEVEL = 300;
export const TREE_SEARCH_MAX_NODES = 5000;

/** One search's expansion state, shared by every hit. */
interface SearchWalk {
	readonly principal: Principal;
	/** Sections the picker scope opened (treeSearchAdmission 'scoped'): LEG 1 of the scope. */
	readonly admittedSections: ReadonlySet<string> | undefined;
	readonly nodes: Map<string, TsNodeData>;
	/** Ancestor key → its children list, read ONCE per search (its sibling level is expanded then). */
	readonly expanded: Map<string, readonly { section_tipo: string; section_id: StoredSectionId }[]>;
	/** Record keys (`tipo:id`) the record-scope predicate was asked about → its answer. */
	readonly inScope: Map<string, boolean>;
	/** Cut levels, keyed by the ancestor's ts_id (SearchThesaurusResult.level_pagination). */
	readonly levelPagination: Map<string, LevelPagination>;
	truncated: boolean;
}

const nodeKey = (locator: { section_tipo: string; section_id: StoredSectionId }) =>
	`${locator.section_tipo}:${Math.trunc(Number(locator.section_id))}`;

/**
 * Ask the ONE record-scope predicate (security/record_scope.ts scopeRecords)
 * about every address not asked yet in this search; remember each answer.
 */
async function judgeScope(
	walk: SearchWalk,
	addresses: readonly { section_tipo: string; section_id: number }[],
): Promise<void> {
	const unknown = addresses.filter((address) => !walk.inScope.has(nodeKey(address)));
	if (unknown.length === 0) return;
	const kept = await scopeRecords(
		walk.principal,
		unknown,
		walk.admittedSections === undefined ? {} : { admittedSections: walk.admittedSections },
	);
	for (const address of unknown) walk.inScope.set(nodeKey(address), false);
	for (const address of kept) walk.inScope.set(nodeKey(address), true);
}

/**
 * The sibling page of one level: the first TREE_SEARCH_SIBLINGS_PER_LEVEL, plus
 * the node on the hit's path when it falls past them — each with its POSITIONAL
 * index (the PHP quirk: order is the index + 1, not the stored value).
 */
function siblingPage(
	siblings: readonly { section_tipo: string; section_id: StoredSectionId }[],
	pathKey: string,
	walk: SearchWalk,
): { section_tipo: string; section_id: number; index: number }[] {
	const page: { section_tipo: string; section_id: number; index: number }[] = [];
	for (const [index, sibling] of siblings.entries()) {
		const sectionId = canonicalizeStoredSectionId(sibling.section_id);
		if (!isSectionId(sectionId)) continue;
		const address = { section_tipo: sibling.section_tipo, section_id: sectionId, index };
		if (index < TREE_SEARCH_SIBLINGS_PER_LEVEL || nodeKey(address) === pathKey) page.push(address);
	}
	if (siblings.length > TREE_SEARCH_SIBLINGS_PER_LEVEL) walk.truncated = true;
	return page;
}

/**
 * Expand the sibling level under `ancestor` ONCE per search: the page of its
 * children, scoped (a sibling outside the caller's scope is dropped), each
 * built as a node parented to the ancestor. Past the node budget only the
 * path's own node is still added.
 */
async function expandSiblings(
	ancestorTipo: string,
	ancestorId: number,
	pathKey: string,
	walk: SearchWalk,
): Promise<void> {
	const ancestorKey = `${ancestorTipo}:${ancestorId}`;
	const known = walk.expanded.get(ancestorKey);
	const children = known ?? (await getChildren(ancestorId, ancestorTipo));
	if (known === undefined) walk.expanded.set(ancestorKey, children);
	// Expanded already: only this hit's path node can still be missing (it may
	// lie past an earlier hit's page).
	const page = siblingPage(children, pathKey, walk).filter(
		(sibling) => known === undefined || nodeKey(sibling) === pathKey,
	);
	await judgeScope(walk, page);
	const visible = page.filter((sibling) => walk.inScope.get(nodeKey(sibling)) === true);
	const prefetched = await fetchNodeInfo(visible, null);
	const tsParent = `${ancestorTipo}_${ancestorId}`;
	// The leading positions this answer covers: the page, or up to the first
	// sibling the node budget refused.
	let covered = Math.min(children.length, TREE_SEARCH_SIBLINGS_PER_LEVEL);
	for (const sibling of visible) {
		const placed = await placeSibling(walk, sibling, pathKey, tsParent, prefetched);
		if (!placed) covered = Math.min(covered, sibling.index);
	}
	if (known === undefined && covered < children.length) {
		await describeCutLevel(walk, ancestorTipo, ancestorId, {
			total: children.length,
			limit: covered,
			offset: 0,
		});
	}
}

/**
 * Record a cut level's page — ONLY under an ancestor the caller may see
 * (RCY-224 review DE8). The stored count of an ancestor withheld as out of
 * scope (withheldNodeData, RCX-110) is a fact of a record the caller cannot
 * read — get_children_data on it answers as for a missing record (RCZ-125: the
 * parent is record-scoped there too) — so its level gets no entry; the
 * answer's `truncated` still says the tree is partial.
 */
async function describeCutLevel(
	walk: SearchWalk,
	ancestorTipo: string,
	ancestorId: number,
	page: LevelPagination,
): Promise<void> {
	const address = { section_tipo: ancestorTipo, section_id: ancestorId };
	await judgeScope(walk, [address]);
	if (walk.inScope.get(nodeKey(address)) !== true) return;
	walk.levelPagination.set(`${ancestorTipo}_${ancestorId}`, page);
}

/**
 * Build one in-scope sibling into the walk unless it is already there; past
 * the node budget only the hit's own path node is still placed (the answer is
 * then marked truncated). False when the BUDGET refused the sibling.
 */
async function placeSibling(
	walk: SearchWalk,
	sibling: { section_tipo: string; section_id: number; index: number },
	pathKey: string,
	tsParent: string,
	prefetched: Awaited<ReturnType<typeof fetchNodeInfo>>,
): Promise<boolean> {
	const key = nodeKey(sibling);
	if (walk.nodes.has(key)) return true;
	if (walk.nodes.size >= TREE_SEARCH_MAX_NODES && key !== pathKey) {
		walk.truncated = true;
		return false;
	}
	const nodeInfo = prefetched.get(`${sibling.section_tipo}_${sibling.section_id}`);
	walk.nodes.set(
		key,
		await buildNodeData(
			sibling.section_tipo,
			sibling.section_id,
			{ order: sibling.index + 1, is_indexable: nodeInfo?.is_indexable },
			tsParent,
			walk.principal,
			walk.admittedSections,
		),
	);
	return true;
}

/**
 * Expand ONE level of a hit's top-down ancestor path: the ancestor's sibling
 * level (once per search), then the ancestor node itself, parented to the
 * level above (or 'root', which takes its display order from the hierarchy
 * main record). An ancestor OUTSIDE the caller's scope keeps its place in the
 * path but carries no content (withheldNodeData — RC deep audit RCX-110): the
 * hit still renders under it, and nothing of the record is emitted.
 */
async function expandAncestorLevel(
	path: ParentLocator[],
	parentKey: number,
	pathKey: string,
	walk: SearchWalk,
): Promise<void> {
	const currentParent = path[parentKey] as ParentLocator;
	// The walk cursor comes off STORED parent locators (ParentLocator keeps the
	// pre-sweep string leg), so the address is canonicalized here, once, before
	// it addresses a record or builds a node. A non-address ancestor cannot be a
	// tree node at all — skip it (WC-2026-08-10-section-id-int-canonical).
	const ancestorId = canonicalizeStoredSectionId(currentParent.section_id);
	if (!isSectionId(ancestorId)) return;
	const ancestorTipo = currentParent.section_tipo;
	await expandSiblings(ancestorTipo, ancestorId, pathKey, walk);

	// the ancestor node itself.
	const ancestorKey = `${ancestorTipo}:${ancestorId}`;
	if (walk.nodes.has(ancestorKey)) return;
	const previous = path[parentKey - 1] as ParentLocator | undefined;
	const tsParent =
		previous === undefined ? 'root' : `${previous.section_tipo}_${previous.section_id}`;
	const options: { order?: number } = {};
	if (tsParent === 'root') {
		const rootOrder = await getMainOrder(getTldFromTipo(ancestorTipo));
		if (rootOrder) options.order = rootOrder;
	}
	const address = { section_tipo: ancestorTipo, section_id: ancestorId };
	await judgeScope(walk, [address]);
	walk.nodes.set(
		ancestorKey,
		walk.inScope.get(ancestorKey) === true
			? await buildNodeData(
					ancestorTipo,
					ancestorId,
					options,
					tsParent,
					walk.principal,
					walk.admittedSections,
				)
			: withheldNodeData(ancestorTipo, ancestorId, options.order ?? null, tsParent),
	);
}

/** The search options of a thesaurus search: the principal, plus a picker scope's read floor when present. */
function searchOptionsOf(
	principal: Principal,
	readFloor: ReadonlySet<string> | undefined,
): { principal: Principal; readFloor?: ReadonlySet<string> } {
	return readFloor === undefined ? { principal } : { principal, readFloor };
}

/** A picker scope's search inputs (area/read.ts confineTreeSearch). */
export interface TreeSearchScope {
	/**
	 * The filter-path read floor of a tree PICKER's scope (owner decision (i),
	 * area/read.ts ResolvedPickerCaller.treeScope): the pairs its writer
	 * component shows / searches.
	 */
	readonly readFloor?: ReadonlySet<string>;
	/** The sections the picker's scope ALONE opened — admitted as LEG 1 of the record scope. */
	readonly admittedSections?: ReadonlySet<string>;
}

/**
 * Run a thesaurus search and assemble the ancestor-expanded partial tree (PHP
 * search_thesaurus). `sqo` is the untrusted client SQO (sanitized here). The
 * principal gates the search (projects filter), every expanded node (the one
 * record-scope predicate) and the per-node permissions.
 */
export async function searchThesaurus(
	sqo: Record<string, unknown>,
	principal: Principal,
	scope: TreeSearchScope = {},
): Promise<SearchThesaurusResult> {
	const sanitized = sanitizeClientSqo(structuredClone(sqo));
	const built = await buildSearchSql(sanitized, searchOptionsOf(principal, scope.readFloor));
	const hits = (await runSearch(built)) as {
		section_tipo: string;
		// The int PK column of the matrix table — never a stored jsonb value.
		section_id: number;
	}[];

	const walk: SearchWalk = {
		principal,
		admittedSections: scope.admittedSections,
		nodes: new Map(),
		expanded: new Map(),
		inScope: new Map(),
		levelPagination: new Map(),
		truncated: false,
	};
	const found: { section_tipo: string; section_id: number }[] = [];
	const errors: RecursionError[] = [];

	for (const row of hits) {
		const sectionTipo = row.section_tipo;
		const sectionId = row.section_id;
		// The DB row's own int address, emitted verbatim — repeals "PHP pushes
		// the DB row section_id (a string)" (WC-2026-08-10-section-id-int-canonical).
		found.push({ section_tipo: sectionTipo, section_id: sectionId });
		// A hit came out of the principal-scoped search: it IS in scope.
		walk.inScope.set(nodeKey(row), true);

		const walked = await getParentsRecursive(sectionId, sectionTipo);
		errors.push(...walked.errors);
		const ancestors = walked.ancestors;

		if (ancestors.length === 0) {
			// a hit with no parents is itself a root term.
			const key = nodeKey(row);
			if (!walk.nodes.has(key)) {
				walk.nodes.set(
					key,
					await buildNodeData(sectionTipo, sectionId, {}, 'root', principal, walk.admittedSections),
				);
			}
			continue;
		}

		// walk top-down: [root, …, immediate parent]; the node each level leads to.
		const path = [...ancestors].reverse();
		for (let parentKey = 0; parentKey < path.length; parentKey++) {
			const next = path[parentKey + 1] ?? row;
			await expandAncestorLevel(path, parentKey, nodeKey(next), walk);
		}
	}

	return {
		result: [...walk.nodes.values()],
		msg: `Records found: ${hits.length}`,
		errors,
		total: hits.length,
		found,
		truncated: walk.truncated,
		level_pagination: Object.fromEntries(walk.levelPagination),
	};
}

/**
 * One pinned hierarchy_terms group (as stored in an area button's properties).
 *
 * KEPT UNION (WC-2026-08-10-section-id-int-canonical): these locators are
 * ONTOLOGY-AUTHORED bytes in `properties`, not matrix data — nothing sweeps
 * them, and the shipped configs hold the string form. The id travels into the
 * SQO `q` verbatim, where builder_relation probes both typed forms.
 */
export interface HierarchyTerm {
	value?: { section_tipo: string; section_id: number | string }[];
}

/**
 * Build the pinned-nodes SQO from a hierarchy_terms selection (PHP
 * get_hierarchy_terms_sqo :764). Emits an `$or` of `$and` groups (numeric
 * section_id via hierarchy22 + section_tipo via the virtual `section` column).
 *
 * SHARED-$path QUIRK (ledgered, parity-preserved): the `path` object is a SINGLE
 * shared reference mutated in the loop, exactly like PHP — so the serialized SQO
 * has every group's path[0].section_tipo equal to the LAST node's section_tipo.
 * Do not "fix" this; the live PHP JSON is the differential contract.
 */
export function getHierarchyTermsSqo(hierarchyTerms: HierarchyTerm[]): Record<string, unknown> {
	const arSectionTipos: string[] = [];

	// path for matching by numeric section_id (component_section_id 'hierarchy22').
	// ONE shared object reference, mutated per iteration (the PHP quirk source).
	const path: Record<string, unknown> = {
		component_tipo: 'hierarchy22',
		model: 'component_section_id',
		name: 'Id',
	};
	// path for matching by section_tipo (virtual 'section' model column).
	const pathSection: Record<string, unknown> = {
		model: 'section',
		name: 'Section tipo column',
	};

	const orGroups: Record<string, unknown>[] = [];
	for (const currentTerm of hierarchyTerms) {
		for (const item of currentTerm.value ?? []) {
			const currentSectionTipo = item.section_tipo;
			const currentSectionId = item.section_id;

			// mutate the SHARED path object (PHP `$path->section_tipo = …`).
			path.section_tipo = currentSectionTipo;
			arSectionTipos.push(currentSectionTipo);

			const filterItem = { q: currentSectionId, path: [path] };
			const filterItemSection = { q: currentSectionTipo, path: [pathSection] };
			orGroups.push({ $and: [filterItem, filterItemSection] });
		}
	}

	return {
		id: 'thesaurus',
		section_tipo: arSectionTipos,
		limit: 100,
		filter: { $or: orGroups },
		select: [],
	};
}
