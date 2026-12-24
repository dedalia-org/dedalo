/**
 * SEARCH tools — the full search surface for agents: a typed recursive
 * AND/OR filter (labels or tipos, optional multi-hop portal paths) and a
 * `raw_sqo` escape hatch for canonical Dédalo SQO fragments.
 *
 * Both roads meet the SAME chokepoints as a human search:
 *   - `sanitizeClientSqo` (server-only key strip, tree bounds, limit clamp) —
 *     the exact §7.5 gate the HTTP dispatch applies to client SQOs;
 *   - a leaf-walk identifier gate over every filter/order path step (the
 *     assertValidTipo* family), so no unvalidated identifier reaches the
 *     assembler;
 *   - `buildSearchSql({...}, {principal})`, which applies the per-record
 *     projects filter (§7.4) exactly as the web search does;
 *   - AND, BEFORE any of that, the SECTION read grant (closure Step 3, SEC-1):
 *     the projects filter is a RECORD key only — the human read's Gate B
 *     refuses a section the profile holds 0 on, and this door did not, so a
 *     readerless profile listed, counted and value-probed the section. The
 *     grant is asked through the read door (`authorizeComponentRead`) when the
 *     SQO is built, and the page/count runners accept ONLY an SQO that went
 *     through that builder (the `GatedSqo` brand) — a new runner cannot skip it.
 */

import { z } from 'zod';
import { chargeRequestBudget } from '../../../core/api/request_budget.ts';
import { getSearchBuilderFamily } from '../../../core/components/registry.ts';
import { isValidTipo } from '../../../core/concepts/ontology.ts';
import { SCALAR_BOUNDS } from '../../../core/concepts/scalar_bounds.ts';
import type { Sqo, SqoFilterLeaf, SqoFilterNode } from '../../../core/concepts/sqo.ts';
import { sanitizeClientSqo } from '../../../core/concepts/sqo.ts';
import { DedaloError } from '../../../core/errors/dedalo_error.ts';
import { getModelByTipo, type OntologySubtreeNode } from '../../../core/ontology/resolver.ts';
import { readsAsNumberSearch } from '../../../core/search/builders/builder_number.ts';
import {
	assertValidLang,
	assertValidTipo,
	assertValidTipoOrColumn,
} from '../../../core/search/identifier_gate.ts';
import { runSearch } from '../../../core/search/search_statement.ts';
import { buildSearchSql } from '../../../core/search/sql_assembler.ts';
import type { Principal } from '../../../core/security/permissions.ts';
import { authorizeComponentRead } from '../../../core/security/read_door.ts';
import { buildPagination, Page } from '../envelope.ts';
import {
	type LabelCandidate,
	PreparedFieldLabels,
	pickUnambiguous,
	resolveFieldCandidates,
} from '../label_resolution.ts';
import { defineTool, type ToolSpec, toolSearchLang } from '../tool_spec.ts';
import { readableCandidates, sectionFieldNodes } from './discovery.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// ---------------------------------------------------------------------------
// Typed filter — the agent-friendly recursive shape.
// ---------------------------------------------------------------------------

export type McpFilter = { and: McpFilter[] } | { or: McpFilter[] } | McpFilterRule;

export interface McpFilterRule {
	/** Field tipo or human label (resolved within the searched section). */
	field?: string;
	/**
	 * Comparison (default 'contains'). `identical` is the engine's own (no caller can
	 * send it): the value AS STORED — find_or_create's question, where `1936` is not a
	 * day of 1936. It is `eq` in every family whose `eq` already asks that.
	 */
	op?: 'contains' | 'eq' | 'identical' | 'not_empty' | 'empty';
	value?: string;
	lang?: string;
	/** Multi-hop path from dedalo_resolve_path: `field`, if given, is the tipo it ends at. */
	path?: { section_tipo: string; component_tipo: string }[];
}

// STRICT (RDA-671): a key a node does not have — or `and` beside `or` — is refused by name.
// A plain object dropped it, and the search answered a wider set as if it were the question.
const pathStepSchema = z.strictObject({
	section_tipo: z.string(),
	component_tipo: z.string(),
});

const filterSchema: z.ZodType<McpFilter> = z.lazy(() =>
	z.union([
		// bounded as the SQO they become is (RCZ-024): sqoOrderSchema / the filter clauses
		z.strictObject({ and: z.array(filterSchema).min(1).max(SCALAR_BOUNDS.sqoClauses) }),
		z.strictObject({ or: z.array(filterSchema).min(1).max(SCALAR_BOUNDS.sqoClauses) }),
		z.strictObject({
			field: z.string().optional(),
			op: z.enum(['contains', 'eq', 'not_empty', 'empty']).optional(),
			value: z.string().optional(),
			lang: toolSearchLang().optional(),
			path: z.array(pathStepSchema).max(SCALAR_BOUNDS.pathSteps).optional(),
		}),
	]),
);

/**
 * The field-reference resolver of ONE search build (RCZ-024, class K1): the
 * section's labels normalized once (PreparedFieldLabels), each DISTINCT
 * reference resolved once, and each fresh resolution charged to the request
 * budget at its real weight — one comparison per field — BEFORE it runs. Only a field
 * the caller may read is a candidate (discovery.ts readableCandidates, RDA-780). It was
 * every label of the section re-normalized for every order clause and filter
 * leaf, uncharged, before sanitizeClientSqo bounded the tree.
 */
class FieldResolver {
	readonly #prepared: PreparedFieldLabels;
	readonly #resolved = new Map<string, LabelCandidate[]>();

	constructor(
		private readonly principal: Principal,
		private readonly sectionTipo: string,
		fieldNodes: readonly OntologySubtreeNode[],
	) {
		this.#prepared = new PreparedFieldLabels(
			fieldNodes.map((node) => ({ tipo: node.tipo, term: node.term ?? null })),
		);
	}

	async candidates(reference: string): Promise<LabelCandidate[]> {
		// a tipo is an identifier, never compared against the labels
		if (isValidTipo(reference)) return resolveFieldCandidates(reference, this.#prepared);
		const held = this.#resolved.get(reference);
		if (held !== undefined) return held;
		chargeRequestBudget(Math.max(1, this.#prepared.fields.length), 'mcp.search.field_reference');
		const fresh = await readableCandidates(
			this.principal,
			this.sectionTipo,
			resolveFieldCandidates(reference, this.#prepared),
		);
		this.#resolved.set(reference, fresh);
		return fresh;
	}
}

/** Resolve one rule's field reference to a component tipo within the section. */
async function resolveRuleField(
	rule: McpFilterRule,
	sectionTipo: string,
	fields: FieldResolver,
): Promise<string> {
	if (rule.field === undefined) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'A filter rule needs `field` or `path`.',
		});
	}
	const candidates = await fields.candidates(rule.field);
	const picked = pickUnambiguous(candidates);
	if (picked === null) {
		throw new DedaloError(candidates.length === 0 ? 'resource.not_found' : 'mcp.label_ambiguous', {
			publicMessage: `Filter field '${rule.field}' of section '${sectionTipo}' ${candidates.length === 0 ? 'does not exist' : 'is ambiguous'}.`,
			extend: candidates.length === 0 ? undefined : { candidates: candidates.slice(0, 10) },
		});
	}
	return picked.tipo;
}

/** The equality each search family reads as "exactly this value" ('==' elsewhere). */
const FAMILY_EQUALITY: Readonly<Record<string, string>> = {
	date: '=',
	number: '=',
	section_id: '=',
};

/**
 * One typed rule's `q` + `q_operator`, in the spelling the FIELD's family reads
 * (RDA-030/031). The operator travels in q_operator, never glued to q: '==1936' is
 * no date and '==5' was read as 0, so an identity clause vanished or matched the
 * wrong record. What the family cannot express is refused by the search itself
 * (search/leaf_law.ts); a non-number on a number field is refused here.
 */
async function ruleQuestion(
	rule: McpFilterRule,
	componentTipo: string,
): Promise<Pick<SqoFilterLeaf, 'q' | 'q_operator'>> {
	const op = rule.op ?? 'contains';
	if (op === 'not_empty') return { q: null, q_operator: '*' };
	if (op === 'empty') return { q: null, q_operator: '!*' };
	const value = rule.value ?? '';
	if (value.trim() === '') {
		throw new DedaloError('request.invalid', {
			publicMessage: `Filter op '${op}' needs a non-empty value.`,
		});
	}
	if (op === 'contains') return fieldQuery(componentTipo, value);
	const family = await searchFamilyOf(componentTipo);
	assertNumberValue(family, componentTipo, value);
	if (op === 'identical' && family === 'date') return { q: value, q_operator: '==' };
	return { q: value, q_operator: FAMILY_EQUALITY[family ?? ''] ?? '==' };
}

/**
 * One typed query on ONE field, as the search panel would read it. The caller named
 * the field, so text the field cannot hold is refused, not dropped: free text that
 * is no date contributes nothing only in the picker's many-field search (RCZ-100).
 */
export async function fieldQuery(
	componentTipo: string,
	value: string,
): Promise<Pick<SqoFilterLeaf, 'q' | 'q_operator'>> {
	const text = value.trim();
	if (text === '*' || text === '!*') return { q: null, q_operator: text };
	const family = await searchFamilyOf(componentTipo);
	assertNumberValue(family, componentTipo, value);
	return family === 'date' ? dateQuery(text) : { q: value };
}

/**
 * A date's text with its operator apart: `>=1936` asks `>=`, plain text the period (`=`).
 * '==1936' is the exact spelling of the shared query grammar: a date reads '=' there.
 */
function dateQuery(text: string): Pick<SqoFilterLeaf, 'q' | 'q_operator'> {
	const typed = /^(?:[<>]=?|!=|==?)/.exec(text)?.[0] ?? '=';
	const q = text.startsWith(typed) ? text.slice(typed.length).trim() : text;
	return { q, q_operator: typed === '==' ? '=' : typed };
}

/** A number field compares numbers: any other text would be read as 0 (SEARCH-02). */
function assertNumberValue(family: string | undefined, componentTipo: string, value: string): void {
	if (family !== 'number' || readsAsNumberSearch(value)) return;
	throw new DedaloError('request.invalid', {
		publicMessage: `The filter on field '${componentTipo}' needs a number.`,
	});
}

/** The search builder family of a rule's field (undefined: a relation, or unknown). */
async function searchFamilyOf(componentTipo: string): Promise<string | undefined> {
	if (componentTipo === 'section_id') return 'section_id';
	const model = await getModelByTipo(componentTipo);
	return model === null ? undefined : getSearchBuilderFamily(model);
}

/** A rule's `path` is what it asks; a `field` beside it that names another one is refused (RDA-1054). */
function refuseFieldOffPath({ field, path }: McpFilterRule, asked: string): void {
	if (field === undefined || (path ?? []).length === 0 || field === asked) return;
	throw new DedaloError('request.invalid', {
		publicMessage: `A filter rule gives field '${field}' and a path that ends at '${asked}': give one of the two.`,
	});
}

/** Map one typed rule to an SQO filter leaf (validated identifiers only). */
async function ruleToLeaf(
	rule: McpFilterRule,
	sectionTipo: string,
	fields: FieldResolver,
): Promise<SqoFilterLeaf> {
	const path =
		rule.path !== undefined && rule.path.length > 0
			? rule.path.map((step, index) => ({
					section_tipo: assertValidTipo(step.section_tipo, `mcp.search.path[${index}].section`),
					component_tipo: assertValidTipoOrColumn(
						step.component_tipo,
						`mcp.search.path[${index}].component`,
					),
				}))
			: [
					{
						section_tipo: sectionTipo,
						component_tipo: assertValidTipo(
							await resolveRuleField(rule, sectionTipo, fields),
							'mcp.search.field',
						),
					},
				];
	const field = (path[path.length - 1] as { component_tipo: string }).component_tipo;
	refuseFieldOffPath(rule, field);
	const leaf: SqoFilterLeaf = { ...(await ruleQuestion(rule, field)), path };
	if (rule.lang !== undefined) leaf.lang = assertValidLang(rule.lang, 'mcp.search.lang');
	return leaf;
}

/** Conform the typed recursive filter to the engine's SqoFilterNode. */
export async function conformTypedFilter(
	filter: McpFilter,
	sectionTipo: string,
	fields: FieldResolver,
): Promise<SqoFilterNode> {
	if ('and' in filter && Array.isArray(filter.and)) {
		return {
			$and: await conformTypedFilters(filter.and, sectionTipo, fields),
		};
	}
	if ('or' in filter && Array.isArray(filter.or)) {
		return {
			$or: await conformTypedFilters(filter.or, sectionTipo, fields),
		};
	}
	return { $and: [await ruleToLeaf(filter as McpFilterRule, sectionTipo, fields)] };
}

/** A group's children, in order (one after the other: each may charge the budget). */
async function conformTypedFilters(
	children: readonly McpFilter[],
	sectionTipo: string,
	fields: FieldResolver,
): Promise<SqoFilterNode[]> {
	const nodes: SqoFilterNode[] = [];
	for (const child of children) nodes.push(await conformTypedFilter(child, sectionTipo, fields));
	return nodes;
}

// ---------------------------------------------------------------------------
// raw_sqo — the canonical-SQO escape hatch, gated like a client SQO.
// ---------------------------------------------------------------------------

/**
 * Walk a sanitized SQO filter tree and assert every path identifier at the
 * chokepoint (the TS twin of PHP sanitize_client_sqo's downstream conform:
 * nothing reaches the assembler with an unvalidated tipo/lang).
 */
function assertFilterIdentifiers(node: unknown, where: string): void {
	if (node === null || node === undefined) return;
	if (Array.isArray(node)) {
		for (const [index, child] of node.entries()) {
			assertFilterIdentifiers(child, `${where}[${index}]`);
		}
		return;
	}
	if (typeof node !== 'object') return;
	const record = node as Record<string, unknown>;
	if (Array.isArray(record.$and)) {
		assertFilterIdentifiers(record.$and, `${where}.$and`);
		return;
	}
	if (Array.isArray(record.$or)) {
		assertFilterIdentifiers(record.$or, `${where}.$or`);
		return;
	}
	// Leaf: validate path steps + lang.
	if (Array.isArray(record.path)) {
		for (const [index, rawStep] of record.path.entries()) {
			const step = (rawStep ?? {}) as Record<string, unknown>;
			if (step.section_tipo !== undefined) {
				assertValidTipo(step.section_tipo, `${where}.path[${index}].section_tipo`);
			}
			if (step.component_tipo !== undefined) {
				assertValidTipoOrColumn(step.component_tipo, `${where}.path[${index}].component_tipo`);
			}
		}
	}
	if (record.lang !== undefined && record.lang !== null) {
		assertValidLang(record.lang, `${where}.lang`);
	}
}

/**
 * STRICT (RDA-671): a part this door does not take (`filter_by_locators`, a server-only key)
 * is refused by name, never dropped — the answer would be to a wider question.
 */
const rawSqoSchema = z.strictObject({
	filter: z.unknown().optional(),
	order: z.unknown().optional(),
	limit: z.number().optional(),
	offset: z.number().optional(),
	full_count: z.boolean().optional(),
	/** A whole SQO names its section: taken only when it is the searched one. */
	section_tipo: z.union([z.string(), z.array(z.string()).min(1).max(1)]).optional(),
});

/** The raw fragment, conformed; its `section_tipo` can restate the target, never change it. */
function conformRawSqo(raw: unknown, sectionTipo: string): Record<string, unknown> {
	if (raw === undefined) return {};
	const parsed = rawSqoSchema.safeParse(raw);
	if (!parsed.success) {
		throw new DedaloError('request.invalid', {
			publicMessage: `raw_sqo accepts only {filter, order, limit, offset, full_count}: ${parsed.error.message}`,
		});
	}
	const { section_tipo: named, ...fragment } = parsed.data;
	if (named !== undefined && [named].flat()[0] !== sectionTipo) {
		throw new DedaloError('request.invalid', {
			publicMessage: `raw_sqo names another section than the searched one ('${sectionTipo}').`,
		});
	}
	return fragment;
}

/** The parts of a search both the tool's own arguments and a raw fragment can state. */
const TWICE_STATABLE = ['filter', 'order', 'limit', 'offset', 'full_count'] as const;

/** Whether the total is asked for, wherever it was stated (RDA-1054). */
function asksTotal(argument: unknown, raw: unknown): boolean {
	return (argument ?? raw) === true;
}

/** A part stated in both places is refused: one of the two would answer nothing (RDA-1054). */
function refuseAskedTwice(
	input: Partial<Record<(typeof TWICE_STATABLE)[number], unknown>>,
	raw: Record<string, unknown>,
): void {
	const twice = TWICE_STATABLE.find((key) => input[key] !== undefined && raw[key] !== undefined);
	if (twice === undefined) return;
	throw new DedaloError('request.invalid', {
		publicMessage: `'${twice}' and 'raw_sqo.${twice}' are both given: state it once, in one of the two.`,
	});
}

/** Typed order: a label picks its field; a tipo/data-column passes the identifier gate. */
async function conformTypedOrder(
	order: readonly { field: string; direction?: 'ASC' | 'DESC' }[],
	sectionTipo: string,
	fields: FieldResolver,
): Promise<Record<string, unknown>[]> {
	const clauses: Record<string, unknown>[] = [];
	for (const clause of order) {
		const picked = pickUnambiguous(await fields.candidates(clause.field));
		const component = assertValidTipoOrColumn(picked?.tipo ?? clause.field, 'mcp.search.order');
		clauses.push({
			direction: clause.direction ?? 'ASC',
			path: [{ section_tipo: sectionTipo, component_tipo: component }],
		});
	}
	return clauses;
}

declare const gatedSqoBrand: unique symbol;

/** An SQO whose section read grant was asked for its principal (buildGatedSqo only). */
export type GatedSqo = Sqo & { readonly [gatedSqoBrand]: true };

/**
 * Build the engine SQO from the tool input: typed filter and/or raw_sqo, both
 * gated. `section_tipo` is ALWAYS the validated argument — a raw_sqo can never
 * retarget the search. The SECTION read grant is asked FIRST — before the
 * ontology is walked for field labels — through the read door, which throws
 * `perm.denied` (a typed, single question: "may you read this section?").
 */
export async function buildGatedSqo(
	principal: Principal,
	input: {
		section_tipo: string;
		filter?: McpFilter;
		raw_sqo?: unknown;
		limit?: number;
		offset?: number;
		order?: { field: string; direction?: 'ASC' | 'DESC' }[];
		full_count?: boolean;
	},
	door: string,
): Promise<{
	sqo: GatedSqo;
	sectionTipo: string;
	limit: number;
	offset: number;
	/** Asked for by the tool's argument or by the raw fragment. */
	fullCount: boolean;
}> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.search.section_tipo');
	await authorizeComponentRead({ principal, door }, { sectionTipo, componentTipo: sectionTipo });
	const fields = new FieldResolver(principal, sectionTipo, await sectionFieldNodes(sectionTipo));

	// Start from the raw_sqo fragment when given (client-SQO sanitized), else empty.
	const candidate = conformRawSqo(input.raw_sqo, sectionTipo);

	refuseAskedTwice(input, candidate);
	if (input.filter !== undefined) {
		candidate.filter = await conformTypedFilter(input.filter, sectionTipo, fields);
	}

	if (input.order !== undefined) {
		candidate.order = await conformTypedOrder(input.order, sectionTipo, fields);
	}

	if (input.limit !== undefined) candidate.limit = input.limit;
	if (input.offset !== undefined) candidate.offset = input.offset;
	const fullCount = asksTotal(input.full_count, candidate.full_count);
	// full_count NEVER enters the page SQO (it would turn the locator page into
	// a count query); runGatedCount sets it on its own copy.
	candidate.full_count = undefined;
	// The target is the validated argument alone (conformRawSqo).
	candidate.section_tipo = [sectionTipo];

	// The client-SQO gate: strips server-only keys, bounds the tree, clamps limit.
	const sqo = sanitizeClientSqo(candidate);
	// Leaf-walk identifier gate over whatever filter survived the sanitize.
	assertFilterIdentifiers(sqo.filter ?? null, 'mcp.search.raw_sqo.filter');
	if (Array.isArray(sqo.order)) {
		for (const [index, clause] of sqo.order.entries()) {
			for (const [stepIndex, step] of (clause.path ?? []).entries()) {
				if (step.section_tipo !== undefined) {
					assertValidTipo(step.section_tipo, `mcp.search.order[${index}][${stepIndex}].section`);
				}
				if (step.component_tipo !== undefined) {
					assertValidTipoOrColumn(
						step.component_tipo,
						`mcp.search.order[${index}][${stepIndex}].component`,
					);
				}
			}
		}
	}

	// MCP page clamp (tighter than the client ceiling).
	const requestedLimit = typeof sqo.limit === 'number' ? sqo.limit : DEFAULT_LIMIT;
	const limit =
		input.limit === undefined && input.raw_sqo === undefined
			? DEFAULT_LIMIT
			: Math.min(Math.max(1, requestedLimit), MAX_LIMIT);
	sqo.limit = limit;
	const offset = typeof sqo.offset === 'number' ? sqo.offset : 0;

	return { sqo: sqo as GatedSqo, sectionTipo, limit, offset, fullCount };
}

export async function runLocatorPage(
	principal: Principal,
	sqo: GatedSqo,
): Promise<{ section_tipo: string; section_id: number }[]> {
	const pageQuery = await buildSearchSql(sqo, { principal });
	// matrix.section_id is an INT column, so the row carries the address typed
	// (WC-2026-08-10-section-id-int-canonical); `full_count` below stays
	// union-typed because count(*) is bigint and arrives as text.
	const rows = (await runSearch(pageQuery)) as { section_id: number; section_tipo: string }[];
	return rows.map((row) => ({
		section_tipo: row.section_tipo,
		section_id: Number(row.section_id),
	}));
}

export async function runGatedCount(principal: Principal, sqo: GatedSqo): Promise<number> {
	const countQuery = await buildSearchSql(
		{ ...sqo, full_count: true, limit: undefined, offset: undefined },
		{ principal },
	);
	const rows = (await runSearch(countQuery)) as { full_count: number | string }[];
	return rows.reduce((sum, row) => sum + Number(row.full_count), 0);
}

/**
 * Search a section with the full filter surface. Returns a locator page plus
 * the pagination block (`total` only when `full_count` — the gated count costs
 * a second query).
 */
export async function searchRecords(
	principal: Principal,
	input: {
		section_tipo: string;
		filter?: McpFilter;
		raw_sqo?: unknown;
		limit?: number;
		offset?: number;
		order?: { field: string; direction?: 'ASC' | 'DESC' }[];
		full_count?: boolean;
	},
): Promise<Page<{ section_tipo: string; hits: { section_tipo: string; section_id: number }[] }>> {
	const { sqo, sectionTipo, limit, offset, fullCount } = await buildGatedSqo(
		principal,
		input,
		'mcp.dedalo_search_records',
	);
	const hits = await runLocatorPage(principal, sqo);
	const total = fullCount ? await runGatedCount(principal, sqo) : null;
	return new Page(
		{ section_tipo: sectionTipo, hits },
		buildPagination(total, offset, hits.length, limit),
	);
}

/** Count the records matching a filter (gated total only, no page). */
export async function countRecords(
	principal: Principal,
	input: { section_tipo: string; filter?: McpFilter; raw_sqo?: unknown },
): Promise<{ section_tipo: string; total: number }> {
	const { sqo, sectionTipo } = await buildGatedSqo(principal, input, 'mcp.dedalo_count_records');
	return { section_tipo: sectionTipo, total: await runGatedCount(principal, sqo) };
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

const READ_ANNOTATIONS = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
} as const;

const FILTER_DESCRIPTION =
	'Recursive filter: {and:[...]} / {or:[...]} / rule {field (tipo or label), ' +
	'op: contains|eq|not_empty|empty, value, lang?} or, for ' +
	'cross-section hops, the same rule with path: [{section_tipo, component_tipo}] ' +
	'from dedalo_resolve_path in place of field. A number field ' +
	'takes a number, a date field a date (1936, 1936-05, 1936-05-03: eq matches the whole ' +
	'period), a link field only not_empty|empty; anything else is refused, never ignored.';

export const SEARCH_SPECS: ToolSpec[] = [
	defineTool({
		name: 'dedalo_search_records',
		title: 'Search records',
		description:
			'Search a section with recursive AND/OR filters over fields (by tipo ' +
			'or human label), multi-hop portal paths, ordering and pagination. ' +
			'Returns locator hits; open one with dedalo_read_record. Set ' +
			'full_count:true to also get the gated total. raw_sqo accepts a ' +
			'canonical Dédalo SQO fragment (power users; same security gates).',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			section_tipo: z.string().describe('The section tipo to search, e.g. "rsc197".'),
			filter: filterSchema.optional().describe(FILTER_DESCRIPTION),
			raw_sqo: rawSqoSchema
				.optional()
				.describe(
					'Canonical SQO fragment escape hatch ($and/$or/q/path leaves). A part given here ' +
						'(filter, order, limit, offset, full_count) is not given as an argument too.',
				),
			limit: z.number().optional().describe('Page size (default 20, max 100).'),
			offset: z.number().optional().describe('Records to skip (default 0).'),
			order: z
				.array(
					z.strictObject({
						field: z.string().describe('Field tipo or label to order by.'),
						direction: z.enum(['ASC', 'DESC']).optional(),
					}),
				)
				.max(SCALAR_BOUNDS.sqoClauses)
				.optional(),
			full_count: z
				.boolean()
				.optional()
				.describe('Also compute the gated total (extra query; default false).'),
		},
		handler: searchRecords,
	}),
	defineTool({
		name: 'dedalo_count_records',
		title: 'Count records',
		description:
			'Count the records matching a filter in a section (projects-filtered ' +
			'total the configured user may see). Same filter surface as ' +
			'dedalo_search_records.',
		tier: 'agent',
		write: false,
		annotations: { ...READ_ANNOTATIONS },
		inputShape: {
			section_tipo: z.string().describe('The section tipo to count in.'),
			filter: filterSchema.optional().describe(FILTER_DESCRIPTION),
			raw_sqo: rawSqoSchema
				.pick({ filter: true, section_tipo: true })
				.optional()
				.describe('Canonical SQO filter fragment (escape hatch), in place of `filter`.'),
		},
		handler: countRecords,
	}),
];
