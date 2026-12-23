/**
 * ddinfo — the thesaurus-target breadcrumb item (PHP dd_info): for each
 * resolved locator whose target lives in a THESAURUS section, the list-cell
 * subdatum emits the target's ANCESTOR CHAIN — parent terms closest-first,
 * ending with the hierarchy's own label — so the UI can show "Hispania
 * Citerior → Hispaniae → Provincias romanas → Toponimia histórica".
 *
 * Resolution (user-confirmed): the parent walk uses the target section's
 * section_map (thesaurus scope `parent` component, `term` component(s)) with
 * the generic hierarchy components as the fallback (hierarchy36 parent,
 * hierarchy25 term); the trailing label is the hierarchy registry record
 * (hierarchy1, matched by its target-section value hierarchy53) `hierarchy5`
 * name.
 *
 * WHAT A SCOPED READER GETS (WC-2026-12-23-ddinfo-reader-scope; owner decision
 * 2026-12-23, RDA-179): for a target they may read, or were just served (a picker
 * without the thesaurus grant), the LABELS of its ancestors. In a thesaurus record
 * (matrix_hierarchy) the term text asks no section or component grant; a record of any
 * other table still does. The record's own scope is always asked, and the chain is CUT
 * at the first ancestor refused. The hierarchy's label closes a chain that reached its
 * root, under the same rule; it is left out after a cut. Nothing else of an ancestor
 * leaves here: no id, no other field.
 */

import { chargeRequestBudget } from '../api/request_budget.ts';
import { compareLocators, type Locator } from '../concepts/locator.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import { sql } from '../db/postgres.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import {
	currentOntologyGeneration,
	memoizeAtGeneration,
	registerOntologyCacheClearer,
} from '../ontology/cache_invalidation.ts';
import { findRecordTable } from '../ontology/resolver.ts';
import type { Principal } from '../security/permissions.ts';
import { ddoIsAuthorized, getSectionPermissions } from '../security/permissions.ts';
import { principalCanAccessRecord } from '../security/record_scope.ts';
import { currentPrincipal } from '../security/request_context.ts';
import { redactStoredSlice } from '../security/secret_value.ts';
import { stringTermFragment } from '../ts_object/term_resolver.ts';

/** Generic thesaurus components (PHP hierarchyNN family defaults). */
const DEFAULT_PARENT_COMPONENT = 'hierarchy36';
const DEFAULT_TERM_COMPONENTS = ['hierarchy25'];

interface ThesaurusMapConfig {
	parent: string;
	terms: string[];
}

const mapCache = createOntologyCache<string, ThesaurusMapConfig>();

/** Drop the ontology-derived thesaurus section_map cache. */
export function clearDdInfoCache(): void {
	mapCache.clear();
}
registerOntologyCacheClearer(clearDdInfoCache);

/** The section's parent/term components (section_map thesaurus scope). */
async function getThesaurusMap(sectionTipo: string): Promise<ThesaurusMapConfig> {
	const cached = mapCache.get(sectionTipo);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	// Canonical (virtual-aware, cached) section_map accessor — S2-27: the raw
	// `WHERE parent = tipo` copy missed virtual sections' real-section map.
	const { getSectionMap } = await import('../ontology/section_map.ts');
	const sectionMap = (await getSectionMap(sectionTipo)) as {
		thesaurus?: { parent?: string; term?: string | string[] };
	} | null;
	const scope = sectionMap?.thesaurus;
	const term = scope?.term;
	const resolved: ThesaurusMapConfig = {
		parent: scope?.parent ?? DEFAULT_PARENT_COMPONENT,
		terms:
			term === undefined || term === null
				? DEFAULT_TERM_COMPONENTS
				: Array.isArray(term)
					? term
					: [term],
	};
	await memoizeAtGeneration(mapCache, sectionTipo, resolved, generation, sectionTipo);
	return resolved;
}

/** Whether `principal` holds the read grant of a section (true in system scope). */
async function canReadDdInfoSection(
	principal: Principal | undefined,
	sectionTipo: string,
): Promise<boolean> {
	return principal === undefined || (await getSectionPermissions(principal, sectionTipo)) >= 1;
}

/** Whether a record is inside `principal`'s scope (projects, record lists; true in system scope). */
async function inDdInfoScope(
	principal: Principal | undefined,
	sectionTipo: string,
	sectionId: number,
): Promise<boolean> {
	return (
		principal === undefined || principalCanAccessRecord(sectionTipo, sectionId, principal, 'read')
	);
}

/** Whether `principal` may read one component of a section it was already judged on. */
async function canReadDdInfoComponent(
	principal: Principal | undefined,
	sectionTipo: string,
	component: string,
): Promise<boolean> {
	return principal === undefined || ddoIsAuthorized(principal, sectionTipo, component);
}

/** Who asks, and in which language: constant for one walk. */
interface ChainReader {
	readonly principal: Principal | undefined;
	readonly lang: string;
}

/** Who judges the components of one record: nobody when its labels are open (a thesaurus record). */
type GrantHolder = Principal | undefined;

/** Where the walk goes from one record. */
type ChainStep =
	/** This parent record is next. */
	| { readonly kind: 'parent'; readonly address: ChainAddress }
	/** A root term: the chain is complete. */
	| { readonly kind: 'root' }
	/** The reader may not follow this record (or it names no address): the chain is CUT. */
	| { readonly kind: 'cut' };

/** What one record of the walk contributes: its own term, and the step after it. */
interface ChainNode {
	readonly term: string | null;
	readonly step: ChainStep;
}

const REFUSED_NODE: ChainNode = { term: null, step: { kind: 'cut' } };

/**
 * The answers one READ keeps while it walks (RDA-125): each record and each
 * registry label is judged and read ONCE, whatever number of rows, columns and
 * children lead to it. It belongs to the read's emission (`ddInfoMemoOf`), never
 * to the request: a request may write between two reads.
 */
export interface DdInfoMemo {
	readonly nodes: Map<string, Promise<ChainNode>>;
	readonly labels: Map<string, Promise<string | null>>;
}

function newDdInfoMemo(): DdInfoMemo {
	return { nodes: new Map(), labels: new Map() };
}

const DDINFO_MEMO = Symbol('dd_info.memo');

/** The walk memo of one emission (one per read; see DdInfoMemo). */
export function ddInfoMemoOf(emission: { readonly scratch: Map<symbol, unknown> }): DdInfoMemo {
	const held = emission.scratch.get(DDINFO_MEMO) as DdInfoMemo | undefined;
	if (held !== undefined) return held;
	const memo = newDdInfoMemo();
	emission.scratch.set(DDINFO_MEMO, memo);
	return memo;
}

/**
 * The request-budget weight of ONE record of the walk (a scope probe and a read),
 * charged before both; a record the memo already holds is not charged again. The
 * same weight as a hop of the related closure (relations/related.ts).
 */
const DDINFO_NODE_UNITS = 5;

/** `memo`'s answer for `key`, computed once and charged before it is computed. */
function chargedOnce<T>(
	memo: Map<string, Promise<T>>,
	key: string,
	compute: () => Promise<T>,
): Promise<T> {
	const held = memo.get(key);
	if (held !== undefined) return held;
	chargeRequestBudget(DDINFO_NODE_UNITS, 'dd_info.node');
	const fresh = compute();
	memo.set(key, fresh);
	return fresh;
}

/** The stored parent locators and term slices of one record; null when it does not exist. */
async function readChainRow(
	address: ChainAddress,
	map: ThesaurusMapConfig,
): Promise<{ parents: unknown; terms: unknown[] } | null> {
	const table = await findRecordTable(address.section_tipo);
	if (table === null) return null;
	const terms = map.terms.map(
		(_, index) => `COALESCE(string->$${index + 4}, data->$${index + 4}) AS term_${index}`,
	);
	const rows = (await sql.unsafe(
		`SELECT ${['relation->$3 AS parents', ...terms].join(', ')}
		 FROM "${table}" WHERE section_tipo = $1 AND section_id = $2`,
		[address.section_tipo, address.section_id, map.parent, ...map.terms],
	)) as Record<string, unknown>[];
	const row = rows[0];
	if (row === undefined) return null;
	return { parents: row.parents, terms: map.terms.map((_, index) => row[`term_${index}`]) };
}

/** The first non-empty term the reader may read, redacted, in the reader's language. */
async function readableTerm(
	sectionTipo: string,
	components: readonly string[],
	slices: readonly unknown[],
	reader: { readonly principal: GrantHolder; readonly lang: string },
): Promise<string | null> {
	for (const [index, component] of components.entries()) {
		if (!(await canReadDdInfoComponent(reader.principal, sectionTipo, component))) continue;
		const redacted = await redactStoredSlice(component, slices[index] ?? []);
		const value = await localizedLabel(sectionTipo, component, redacted, reader.lang);
		if (value !== null) return value;
	}
	return null;
}

/** The step after a record, from its stored parent locators (the FIRST one leads). */
async function chainStepOf(
	sectionTipo: string,
	parentComponent: string,
	parents: unknown,
	principal: GrantHolder,
): Promise<ChainStep> {
	if (!(await canReadDdInfoComponent(principal, sectionTipo, parentComponent))) {
		return { kind: 'cut' };
	}
	const first = Array.isArray(parents) ? parents[0] : undefined;
	if (first === undefined || first === null) return { kind: 'root' };
	const address = chainAddressOf(first);
	return address === null ? { kind: 'cut' } : { kind: 'parent', address };
}

/** Judge and read one record of the walk. */
async function resolveChainNode(address: ChainAddress, reader: ChainReader): Promise<ChainNode> {
	const { section_tipo: sectionTipo, section_id: sectionId } = address;
	if (!(await inDdInfoScope(reader.principal, sectionTipo, sectionId))) return REFUSED_NODE;
	const holder: GrantHolder = (await isThesaurusTarget(sectionTipo)) ? undefined : reader.principal;
	if (!(await canReadDdInfoSection(holder, sectionTipo))) return REFUSED_NODE;
	const map = await getThesaurusMap(sectionTipo);
	const row = await readChainRow(address, map);
	if (row === null) return REFUSED_NODE;
	return {
		term: await readableTerm(sectionTipo, map.terms, row.terms, {
			principal: holder,
			lang: reader.lang,
		}),
		step: await chainStepOf(sectionTipo, map.parent, row.parents, holder),
	};
}

/**
 * The label a stored slice gives in `lang`, by the tree's own law (term_resolver.ts
 * stringTermFragment): a translation cleared to `''` falls back to another language, so
 * its rank does not vanish from the chain (RDA-672). Null when no language holds one.
 */
async function localizedLabel(
	sectionTipo: string,
	component: string,
	slice: unknown,
	lang: string,
): Promise<string | null> {
	const items = Array.isArray(slice) ? (slice as { lang?: string; value?: unknown }[]) : [];
	const { text } = await stringTermFragment(sectionTipo, component, items, lang);
	return text === '' ? null : text;
}

/** Trailing hierarchy registry label for a target section: an ancestor's label, subject to the record's scope. */
async function readHierarchyLabel(
	targetSectionTipo: string,
	{ lang, principal }: ChainReader,
): Promise<string | null> {
	const labelRows = (await sql.unsafe(
		`SELECT section_id, COALESCE(string->'hierarchy5', data->'hierarchy5') AS label
		 FROM matrix_hierarchy_main
		 WHERE section_tipo = 'hierarchy1'
		   AND COALESCE(data->'hierarchy53', string->'hierarchy53')->0->>'value' = $1
		 LIMIT 1`,
		[targetSectionTipo],
	)) as { section_id: number; label: { lang?: string; value?: string }[] | null }[];
	const row = labelRows[0];
	if (row === undefined) return null;
	if (!(await inDdInfoScope(principal, 'hierarchy1', Number(row.section_id)))) return null;
	return localizedLabel('hierarchy1', 'hierarchy5', row.label, lang);
}

/** The most ranks a breadcrumb names; past it the chain is served cut. */
const MAX_CHAIN_DEPTH = 20;

/** The ancestors' terms, closest first, and whether the walk REACHED the root. */
async function walkAncestors(
	start: ChainAddress,
	reader: ChainReader,
	memo: DdInfoMemo,
): Promise<{ terms: string[]; reachedRoot: boolean }> {
	const nodeOf = (address: ChainAddress): Promise<ChainNode> =>
		chargedOnce(memo.nodes, `${addressKey(address)}|${reader.lang}`, () =>
			resolveChainNode(address, reader),
		);
	const terms: string[] = [];
	let node = await nodeOf(start);
	for (let depth = 0; depth < MAX_CHAIN_DEPTH && node.step.kind === 'parent'; depth++) {
		node = await nodeOf(node.step.address);
		if (node.term !== null) terms.push(node.term);
	}
	return { terms, reachedRoot: node.step.kind === 'root' };
}

/**
 * The ancestor-chain value of one thesaurus target (see module doc). [] when the
 * target is a root term, and when the reader may not read it (module doc, WHAT A
 * SCOPED READER GETS).
 *
 * `withHierarchyLabel`: the PORTAL-CELL ddinfo (autocomplete_hi edit widget)
 * ends the chain with the hierarchy registry record's own name (the module
 * doc's user-confirmed shape); the SECTION-ROWS ddinfo (the picker's
 * value_with_parents breadcrumb, PHP get_ddinfo_parents via get_locator_value
 * show_parents) ends at the ROOT TERM — no trailing label (byte-diffed vs the
 * live oracle on fr1, 2026-07-09: PHP […,"France"], never […,"France","Francia"]).
 *
 * `targetServed`: the emission just served this reader a value of the target (servesRecord) —
 * what lets a picker without the section grant see where the term belongs.
 *
 * `memo`: the read's own (ddInfoMemoOf) — one memo serves ONE reader.
 */
export async function buildDdInfoChain(
	targetSectionTipo: string,
	targetSectionId: number | string,
	lang: string,
	options: {
		withHierarchyLabel?: boolean;
		principal?: Principal;
		memo?: DdInfoMemo;
		targetServed?: boolean;
	} = {},
): Promise<string[]> {
	const start = chainAddressOf({ section_tipo: targetSectionTipo, section_id: targetSectionId });
	if (start === null) return [];
	const reader: ChainReader = { principal: options.principal ?? currentPrincipal(), lang };
	const admitted =
		options.targetServed === true ||
		(await canReadDdInfoSection(reader.principal, targetSectionTipo));
	if (!admitted) return [];
	const memo = options.memo ?? newDdInfoMemo();
	const { terms, reachedRoot } = await walkAncestors(start, reader, memo);
	// The registry's name CLOSES the chain: after a cut it would make a partial
	// chain read as a whole one (RDA-126).
	if (options.withHierarchyLabel === false || !reachedRoot || terms.length === 0) return terms;
	const label = await chargedOnce(memo.labels, `${targetSectionTipo}|${lang}`, () =>
		readHierarchyLabel(targetSectionTipo, reader),
	);
	return label === null ? terms : [...terms, label];
}

/**
 * Whether one emitted entry carries real content. An entry with a `value` face
 * must have it non-null/non-empty (a 'self' ddo resolved against a section it
 * doesn't belong to yields empty/null values); an entry with no `value` face
 * (locator-shaped) counts as filled. Mirrors the v6 PHP guard shape
 * (`common::get_subdatum` `$is_filled_value`).
 */
function entryFilled(entry: unknown): boolean {
	if (entry === null || entry === undefined || entry === '') return false;
	if (typeof entry === 'object') {
		const value = (entry as { value?: unknown }).value;
		if (value === undefined) return true;
		return value !== null && value !== '';
	}
	return true;
}

/** Whether an emitted data item resolved a REAL value (entries or the
 * lang-fallback face) — the WC-052 ddinfo suppression predicate. */
export function emittedItemHasValue(item: object): boolean {
	const { entries, fallback_value } = item as {
		entries?: unknown[];
		fallback_value?: unknown[];
	};
	return (entries ?? []).some(entryFilled) || (fallback_value ?? []).some(entryFilled);
}

/** Whether these emitted items gave the reader a value OF this record (`targetServed`). */
export function servesRecord(
	items: readonly object[],
	sectionTipo: string,
	sectionId: number | string,
): boolean {
	const record = { section_tipo: sectionTipo, section_id: sectionId };
	return items.some(
		(item) =>
			compareLocators(item as Locator, record, ['section_tipo', 'section_id']) &&
			emittedItemHasValue(item),
	);
}

/** Whether ddinfo applies: the target lives in a thesaurus table. */
export async function isThesaurusTarget(sectionTipo: string): Promise<boolean> {
	return (await findRecordTable(sectionTipo)) === 'matrix_hierarchy';
}

/**
 * One address of the ancestor chain — a canonical int (W5 checkpoint review #1:
 * narrowed, no union). A stored parent whose id converts to no integer addresses
 * no record of the matrix, has no ancestors to walk and is not emitted.
 */
export type ChainAddress = { section_tipo: string; section_id: number };

/** A stored section id as a chain id: its canonical safe integer, else null. */
function chainIdOf(value: unknown): number | null {
	const canonical = canonicalizeStoredSectionId(value);
	return typeof canonical === 'number' && Number.isSafeInteger(canonical) ? canonical : null;
}

/** A stored parent locator as a chain address; null when it addresses no record. */
function chainAddressOf(parent: unknown): ChainAddress | null {
	const { section_tipo: sectionTipo, section_id: sectionId } = (parent ?? {}) as {
		section_tipo?: unknown;
		section_id?: unknown;
	};
	const id = chainIdOf(sectionId);
	return typeof sectionTipo === 'string' && id !== null
		? { section_tipo: sectionTipo, section_id: id }
		: null;
}

/**
 * EVERY ancestor of each thesaurus record, nearest generation first — the walk
 * behind the relation_search ancestor INDEX (relations/save.ts
 * deriveRelationSearch). Each record's parents are read through its own
 * section's section_map parent component, and ALL of them are followed (a
 * polyhierarchy term files under each broader term), breadth-first, each
 * ancestor once, a cycle ending its own branch — and no depth ceiling: a
 * 30-level taxonomy keeps its 30 ancestors (RCX-043,
 * WC-2026-11-30-ancestor-index-every-parent). Before, only the FIRST parent was
 * followed and the walk stopped at 20 hops, silently: a search on a second
 * broader term, or on a rank above hop 20, missed the record.
 *
 * The chain is emitted in CANONICAL form (int addresses,
 * WC-2026-08-10-section-id-int-canonical) — it feeds the relation_search
 * ancestor INDEX, so its type is storage-visible.
 *
 * The emitted section_id is an INT: a stored parent id that converts to no
 * integer (canonicalizeStoredSectionId would keep it verbatim) addresses no
 * record — it is dropped, never indexed and never corrupted into a wrong
 * address (W5 checkpoint review #1; it was emitted verbatim).
 *
 * MANY targets, in their order — the walk of one
 * indexed relation value. The union of their ancestors is read generation by
 * generation, one statement per section and generation, each record once: asked per
 * target and per ancestor, a value of 1,000 links ran thousands of sequential queries
 * under its record's row lock (RDA-233). Each chain is then walked in memory, so its
 * order is the single walk's. A target that addresses no record has no ancestors.
 */
export async function parentChainsOf(
	targets: readonly { section_tipo: unknown; section_id: unknown }[],
): Promise<ChainAddress[][]> {
	const starts = targets.map(chainAddressOf);
	const parentsOf = await loadAncestorGraph(starts.filter((start) => start !== null));
	return starts.map((start) => (start === null ? [] : chainFrom(start, parentsOf)));
}

/** The direct parents of every record reachable upwards from `starts`, by address key. */
async function loadAncestorGraph(
	starts: readonly ChainAddress[],
): Promise<Map<string, ChainAddress[]>> {
	const parentsOf = new Map<string, ChainAddress[]>();
	let generation = starts;
	while (generation.length > 0) {
		const bySection = new Map<string, Set<number>>();
		for (const { section_tipo, section_id } of generation) {
			const ids = bySection.get(section_tipo) ?? new Set<number>();
			bySection.set(section_tipo, ids.add(section_id));
		}
		const next = new Map<string, ChainAddress>();
		for (const [sectionTipo, ids] of bySection) {
			const found = await directParentsOf(sectionTipo, [...ids]);
			for (const id of ids) {
				const parents = found.get(id) ?? [];
				parentsOf.set(addressKey({ section_tipo: sectionTipo, section_id: id }), parents);
				for (const parent of parents) next.set(addressKey(parent), parent);
			}
		}
		generation = [...next].filter(([key]) => !parentsOf.has(key)).map(([, address]) => address);
	}
	return parentsOf;
}

/** One target's ancestors, breadth-first over the loaded graph. */
function chainFrom(
	start: ChainAddress,
	parentsOf: ReadonlyMap<string, ChainAddress[]>,
): ChainAddress[] {
	const seen = new Set<string>([addressKey(start)]);
	const walk: ChainAddress[] = [start];
	// `walk` grows while it is read: a queue, so nearest generation first.
	for (const node of walk) {
		for (const parent of parentsOf.get(addressKey(node)) ?? []) {
			if (seen.has(addressKey(parent))) continue;
			seen.add(addressKey(parent));
			walk.push(parent);
		}
	}
	return walk.slice(1);
}

function addressKey(address: ChainAddress): string {
	return `${address.section_tipo}|${String(address.section_id)}`;
}

/** Ids per parent-slot statement: a bounded `ANY(...)` list. */
const PARENT_READ_CHUNK = 5_000;

/**
 * The direct parents (the section_map parent slot, canonical ints, malformed ones
 * skipped) of many records of one section, by section_id.
 */
async function directParentsOf(
	sectionTipo: string,
	sectionIds: readonly number[],
): Promise<Map<number, ChainAddress[]>> {
	const found = new Map<number, ChainAddress[]>();
	const table = await findRecordTable(sectionTipo);
	if (table === null) return found;
	const map = await getThesaurusMap(sectionTipo);
	for (let from = 0; from < sectionIds.length; from += PARENT_READ_CHUNK) {
		const chunk = sectionIds.slice(from, from + PARENT_READ_CHUNK);
		chargeRequestBudget(chunk.length, 'dd_info.ancestor_index');
		const rows = (await sql.unsafe(
			`SELECT section_id, relation->$3 AS parents FROM "${table}"
			  WHERE section_tipo = $1 AND section_id = ANY(string_to_array($2, ',')::bigint[])`,
			[sectionTipo, chunk.join(','), map.parent],
		)) as { section_id: number | string; parents: unknown }[];
		for (const row of rows) {
			// the raw stored locator may hold the legacy string form: chainAddressOf reads it
			const parents = Array.isArray(row.parents) ? row.parents : [];
			found.set(
				Number(row.section_id),
				parents.map(chainAddressOf).filter((address) => address !== null),
			);
		}
	}
	return found;
}

/** Reached by the gates only. */
export const __test = { DDINFO_NODE_UNITS, newDdInfoMemo };
