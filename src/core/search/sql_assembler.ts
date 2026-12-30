/**
 * SQL assembler (Phase B of the search pipeline) — turns a conformed SQO into
 * the final SQL string + bound params.
 *
 * PHP reference: core/search/class.search.php parse_sql_default (:1204),
 * parse_sql_full_count (:1312), parse_sql_filter_by_locators (:1382),
 * build_union_query (:998), trait.from/select/where/order.
 *
 * Load-bearing build order (normative comment at class.search.php:1174):
 *   FROM → SELECT → ORDER (may add sort-select aliases) → WHERE
 * Shape decision: a custom ORDER on a single-section, no-join query FLATTENS
 * (ORDER BY + LIMIT inline, no DISTINCT ON — section_id is unique there, and
 * PHP's windowed wrapper forced a full-table materialization before LIMIT);
 * a custom ORDER with joins or multi-section keeps the PHP
 * `SELECT * FROM (…) main_select` wrapper with the outer ORDER BY / LIMIT /
 * OFFSET; otherwise LIMIT/OFFSET sit inline on the DISTINCT-ON query.
 *
 * SCOPE NOTES (header re-dated 2026-07-07, S2-45 — the old UNCOVERED list
 * was stale; coverage-state lists live in rewrite/LEDGER.md, never here): the
 * projects-filter ACL IS built here (buildProjectsFilter +
 * buildMultiSectionProjectsFilter below — row-set parity with PHP but the
 * GIN-indexable v6 `@>` SQL shape, NOT the frozen-PHP EXISTS scan;
 * multi-section per-section predicates per WC-011, replacing the Phase
 * 5c fail-closed throw 2026-07-09; principal-scoped, skippable only via the
 * server-only sqo flag); multi-hop ORDER paths ride the conform join chain;
 * group_by/related counting live in search_related.ts (their own PHP-parity
 * engine). Anything this assembler cannot shape throws loudly with a named
 * reason.
 */

import { config, INSTALLED_DATA_LANGS } from '../../config/config.ts';
import { getComponentModel, isLangSlicedModel } from '../components/registry.ts';
import type { Sqo, SqoFilterNode } from '../concepts/sqo.ts';
import { getSectionTipos } from '../concepts/sqo.ts';
import { assertMatrixTable, isMatrixTable } from '../db/matrix.ts';
import { sql } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { createDataCache } from '../ontology/cache_factory.ts';
import { SI_NO_YES, YES_NO_SECTION } from '../ontology/ontology_tipos.ts';
import {
	getColumnNameByModel,
	getComponentFilterTipo,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
import { equivalentLangsOf } from '../resolve/lang_alias.ts';
import { currentDataLang } from '../resolve/request_lang.ts';
import { USERNAME_COMPONENT } from '../section_record/username_rule.ts';
import { getUserFilterRecords } from '../security/filter_records.ts';
import {
	FRONTIER_VISIBLE_TABLES,
	isLinkFloor,
	type SqlFrontierScope,
} from '../security/frontier_scope.ts';
import {
	getUserProjects,
	isPresetSection,
	PRESET_OWNER_COMPONENT,
	PRESET_PUBLIC_COMPONENT,
	PROFILES_SECTION,
	type Principal,
	presetPublicReadArm,
	FILTER_MASTER_COMPONENT as USERS_FILTER_MASTER_COMPONENT,
} from '../security/permissions.ts';
import { noteScopeConsulted } from '../security/scope_ledger.ts';
import { scopedBrowseCount } from './bare_count.ts';
import { BRANCH_TABLE_TOKEN } from './builders/types.ts';
import type { ConformedFilter } from './conform.ts';
import { conformFilter, leafDateMode } from './conform.ts';
import { composeContains, relationProbeGroups } from './containment.ts';
import { planDeepFilters } from './deep_path.ts';
import {
	assertOrderColumn,
	assertValidLang,
	assertValidTipo,
	assertValidTipoOrColumn,
	resolveSqlDataTipo,
} from './identifier_gate.ts';
import { fitsInt4Id } from './int4_id.ts';
import {
	NamedTokenCollector,
	ParamsCollector,
	resolveBuilderResult,
	substituteUsed,
} from './params.ts';
import { createSearchStatement, runSearch, type SearchStatement } from './search_statement.ts';
import { leafReadClassOf } from './search_store.ts';

/** Named-token prefix of a filter chain's hop ACL (`_ACL1_`…, NamedTokenCollector). */
const HOP_ACL_TOKEN_PREFIX = 'ACL';
/** Named-token prefix of an ORDER chain's hop ACL (`_OACL1_`…, RCZ-109). */
const ORDER_HOP_ACL_TOKEN_PREFIX = 'OACL';

/** Default SELECT data columns (PHP trait.select.php:122 — relation_search excluded). */
const DEFAULT_SELECT_COLUMNS = [
	'data',
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'meta',
] as const;

/** PHP trim_tipo: first 2 letters + full numeric suffix ('rsc453'→'rs453'). */
export function trimTipo(tipo: string): string | null {
	const match = /^([a-z]+)([0-9]+)$/.exec(tipo);
	if (match === null) return tipo === 'all' ? 'all' : null;
	return (match[1] as string).slice(0, 2) + (match[2] as string);
}

export interface BuiltQuery {
	sql: string;
	params: unknown[];
}

/**
 * Render one conformed filter tree to a WHERE fragment, registering its values
 * on the given collector. Exported for gates only: the text may carry a
 * `referenced_by` expansion outside any SearchStatement, so its production
 * importer set is pinned (EMPTY) by search_statement_chokepoint_tripwire, as
 * are buildScopedRowSetSql's and conform.ts conformFilter's.
 */
export function renderConformedFilter(node: ConformedFilter, params: ParamsCollector): string {
	return parseConformedFilter(node, params);
}

/** Join a group's rendered fragments by its boolean operator. */
function joinGroupFragments(op: string, fragments: string[]): string {
	const operator = op.slice(1).toUpperCase(); // '$and' → 'AND'
	switch (operator) {
		case 'AND':
			return fragments.join('\n AND ');
		case 'OR':
			return fragments.join('\n OR ');
		case 'NOT':
		case 'NAND':
			return `NOT (${fragments.join('\n AND ')})`;
		case 'NOR':
			return `NOT (${fragments.join('\n OR ')})`;
		default:
			return '';
	}
}

/** deep_path.ts semi-join: the shell around the innermost leaf predicate. */
function parseSemijoinNode(
	node: Extract<ConformedFilter, { kind: 'semijoin' }>,
	params: ParamsCollector,
): string {
	const inner = resolveBuilderResult(node.inner, params);
	if (inner === '') return '';
	// The hop ACL's named tokens ride open/close AND the inner predicate (the
	// deep '!!' aggregate carries the last hop's ACL); bind only those present.
	return substituteUsed(params, `${node.open}${inner}${node.close}`, node.tokens);
}

/**
 * The recursive filter parser (PHP filter_parser, trait.where.php:281):
 * AND/OR join; NOT/NAND wrap in NOT(...AND...); NOR wraps NOT(...OR...).
 */
function parseConformedFilter(node: ConformedFilter, params: ParamsCollector): string {
	if (node.kind === 'leaf') {
		const sentence = resolveBuilderResult(node.fragment, params);
		return node.tokens === undefined ? sentence : substituteUsed(params, sentence, node.tokens);
	}
	if (node.kind === 'semijoin') return parseSemijoinNode(node, params);
	if (node.kind === 'deep') {
		// planDeepFilters replaces every deep node before rendering; one reaching
		// here would be rendered as NOTHING, i.e. silently widen the search.
		throw new DedaloError('internal.invariant', {
			message: 'search assembler: a deep filter leaf reached rendering unplanned (deep_path.ts)',
		});
	}
	const fragments = node.items
		.map((item) => {
			const parsed = parseConformedFilter(item, params);
			// Nested groups get wrapped in parentheses (PHP :315-318).
			return item.kind === 'group' && parsed !== '' ? `( ${parsed} )` : parsed;
		})
		.filter((sqlFragment) => sqlFragment !== '');
	if (fragments.length === 0) return '';
	return joinGroupFragments(node.op, fragments);
}

/**
 * A multi-step order path whose last step names a structural `column` (no
 * component) addresses the HOP's column (RCY-154): rewritten — on a copy, the
 * caller's SQO is never mutated — to the `component_tipo` shortcut form, so it
 * rides the join chain and its keys. Before, the column branch ordered by the
 * MAIN row's column whatever the path named.
 */
function hopColumnPath<Step extends { component_tipo?: string }>(
	path: readonly Step[],
): readonly Step[] {
	const lastStep = path[path.length - 1] as (Step & { column?: unknown }) | undefined;
	if (path.length < 2 || lastStep === undefined || lastStep.component_tipo !== undefined)
		return path;
	if (typeof lastStep.column !== 'string') return path;
	return [
		...path.slice(0, -1),
		{ ...lastStep, component_tipo: assertOrderColumn(lastStep.column) },
	];
}

/** Main-row structural keys: never NULL, so never `NULLS LAST` (WC-046, buildOrderClauses). */
const NON_NULL_ORDER_KEYS: ReadonlySet<string> = new Set(['id', 'section_id', 'section_tipo']);

/**
 * Project one sort key, once (RDA-201). Every `<expr> AS <alias>` of the ORDER BY
 * goes through here: a repeated entry projected its alias twice and the windowed
 * query's outer ORDER BY was ambiguous (42702, a 500 for the whole list).
 */
function projectSortKey(selectExtra: string[], selectItem: string): void {
	if (!selectExtra.includes(selectItem)) selectExtra.push(selectItem);
}

/**
 * Add one sort key to the ORDER BY. A key already there is skipped: the first
 * one decides, a repeat orders nothing. Each NULLABLE key carries its own
 * `NULLS LAST` (RDA-213): it was appended once, after the last key, so with two
 * keys the records without the first one came first in a DESC sort.
 */
function pushOrderKey(orderClauses: string[], key: string, direction: string): void {
	if (orderClauses.some((clause) => orderClauseKey(clause) === key.toLowerCase())) return;
	const nulls = NON_NULL_ORDER_KEYS.has(key) ? '' : ' NULLS LAST';
	orderClauses.push(`${key} ${direction}${nulls}`);
}

/**
 * Refuse an order entry that names nothing to sort by (RDA-232): no known
 * `mode`, no path, or a last step without `component_tipo` or `column`. It was
 * skipped, so the caller read the default order as the one asked for.
 */
function refuseUnreadableOrder(orderEntry: unknown): never {
	const keys = orderEntry !== null && typeof orderEntry === 'object' ? Object.keys(orderEntry) : [];
	throw new DedaloError('search.invalid_sqo', {
		message: `search assembler: an order entry names no sort key (keys: ${keys.join(', ') || 'none'})`,
		publicMessage:
			"An order entry needs a path whose last step names a component_tipo or a column, or the mode 'locator_position'",
	});
}

/**
 * Emit an ORDER BY on an exact structural/flat matrix column (PHP
 * `search::$ar_direct_columns` + the `column` order convention). `section_id` /
 * `section_tipo` (and the jsonb data columns) are already projected by the inner
 * SELECT; the matrix PK `id` is NOT among DEFAULT_SELECT_COLUMNS, so surface
 * `<alias>.id AS id` once so the outer windowed query
 * (`SELECT * FROM (…) main_select ORDER BY id`) can see it.
 *
 * A HOP's column (`orderAlias` is not the main alias) is projected under its
 * own sort alias, `<hop>_<column>_order` (RCY-154): a bare `section_id` named
 * the MAIN row's id, and a hop `id` beside a main `id` emitted two `AS id`
 * output columns — an ambiguous ORDER BY (42702).
 */
function pushDirectColumnOrder(
	column: string,
	orderAlias: string,
	mainAlias: string,
	direction: string,
	selectExtra: string[],
	orderClauses: string[],
): void {
	if (orderAlias !== mainAlias) {
		const sortAlias = `${orderAlias}_${column}_order`;
		projectSortKey(selectExtra, `${orderAlias}.${column} AS ${sortAlias}`);
		pushOrderKey(orderClauses, sortAlias, direction);
		return;
	}
	if (column === 'id') projectSortKey(selectExtra, `${orderAlias}.id AS id`);
	pushOrderKey(orderClauses, column, direction);
}

/**
 * Per-family ORDER select (PHP `$model::build_order_select`): the sort key of
 * one component, as `<expr> AS <sortAlias>`.
 *
 * THE LANG RULE (T1-33 / O07): only a lang-SLICED model stores its items keyed
 * by `lang` (components/registry.ts `isLangSlicedModel` — PHP
 * component_string_common subclasses + iri; THE one definition the save path
 * slices with). Only those read the item of the asked lang (PHP string_common
 * build_order_select, lang filter). Every other literal model — number, json,
 * … — is stored lang-LESS and reads `'$[*].value'` (PHP common
 * trait.search_component_common build_order_select: `$lang` read, unused;
 * v6 `datos#>>'{path}'`). A lang predicate there matched no item: the key was
 * NULL on every row and the sort collapsed to the section_id tiebreaker.
 * `model` is the alias TARGET's (getModelByTipo hops component_alias).
 *
 * component_number sorts NUMERICALLY (owner C38 2026-11-13,
 * WC-2026-11-13-number-sort-numeric): PHP / v6 extracted the key as TEXT
 * (`#>> '{}'`), so 10 < 2 < 9 — a heritage measurement collated lexically is
 * wrong results. The `jsonb_typeof = 'number'` guard keeps a legacy string
 * item from failing the cast (it sorts as NULL, last).
 */
async function orderSelectExpression(input: {
	componentTipo: string;
	model: string;
	column: string;
	/** `<alias>.<column>->'<data tipo>'` — the component's stored item array. */
	source: string;
	sortAlias: string;
	orderAlias: string;
	/** The order entry's explicit lang, already validated. */
	langRaw: string | undefined;
	/** SearchOptions.callerIndependentOrder. */
	callerIndependent: boolean;
}): Promise<string> {
	const { model, column, source, sortAlias, orderAlias, langRaw } = input;
	if (column === 'date') {
		// A duration is stored under `period`, every other date under `start` (RDA-680).
		const period = (await leafDateMode(model, input.componentTipo)) === 'period';
		// RCY-038: `time` is computed from the saved date's fields, which the save
		// door types only as containers — a fractional or huge field stores a time
		// no bigint holds, and one record's 22P02/22003 failed the whole sorted list.
		// Typed like the number sort: a JSON number (or a numeric string, the legacy
		// spelling) sorts as numeric; anything else is NULL (sorted last).
		const time = `jsonb_path_query_first(${source}, '$[*].${period ? 'period' : 'start'}.time')`;
		return `(CASE jsonb_typeof(${time}) WHEN 'number' THEN (${time} #>> '{}')::numeric WHEN 'string' THEN (CASE WHEN (${time} #>> '{}') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (${time} #>> '{}')::numeric END) END) AS ${sortAlias}`;
	}
	if (column === 'section_id') {
		return `${orderAlias}.section_id AS ${sortAlias}`;
	}
	if (model === 'component_number') {
		const key = `jsonb_path_query_first(${source}, '$[*].value')`;
		return `(CASE WHEN jsonb_typeof(${key}) = 'number' THEN (${key} #>> '{}')::numeric END) AS ${sortAlias}`;
	}
	if (!isLangSlicedModel(model)) {
		return `(jsonb_path_query_first(${source}, '$[*].value') #>> '{}') AS ${sortAlias}`;
	}
	const translatable = await getTranslatableByTipo(input.componentTipo);
	if (translatable && input.callerIndependent) {
		return `${callerIndependentSortKey(source)} AS ${sortAlias}`;
	}
	// T2-SL-2: an order entry without `lang` sorts in the REQUEST data lang (PHP
	// DEDALO_DATA_LANG is per-request) — never the install DEDALO_DATA_LANG, which
	// answered every session the same slice.
	// The lang is INTERPOLATED into the SQL text below, so the request-scope
	// value is gated like the order entry's own (langRaw, validated at the
	// caller): a scope seeded with a malformed lang refuses, never reaches SQL
	// (T2-B10 review M5).
	const lang = assertValidLang(
		langRaw ?? (translatable ? currentDataLang() : 'lg-nolan'),
		'order lang (request scope)',
	);
	return `(jsonb_path_query_first(${source}, '$[*] ? (@.lang == $lang).value', '{"lang":"${lang}"}') #>> '{}') AS ${sortAlias}`;
}

/**
 * A translatable value's sort key that does not depend on who asks (RDA-1758): the
 * install's main data language, else the first slice of the display fallback chain
 * holding a value, the no-language one included (resolve/component_data.ts
 * findFallbackSlice). The langs are the installation's own config.
 */
function callerIndependentSortKey(source: string): string {
	// lang-law-exempt(stored-order): a stored order must not depend on the request (RDA-1758)
	const main = config.lang.dataLangDefault;
	const langs = new Set([main, ...equivalentLangsOf(main), ...INSTALLED_DATA_LANGS]);
	const slices = [...langs].map((lang) => {
		const code = assertValidLang(lang, 'order lang (installed)');
		return `NULLIF(jsonb_path_query_first(${source}, '$[*] ? (@.lang == $lang).value', '{"lang":"${code}"}') #>> '{}', '')`;
	});
	return `COALESCE(${slices.join(', ')})`;
}

/**
 * REFUSE an order by a model whose descriptor says `sortable: false` (owner C39
 * 2026-11-13, WC-2026-11-13-sort-non-scalar-refused). Those models hold no
 * `.value` scalar to sort on (iri `{iri,title}` frames, geolocation, media
 * files_info, info widgets, the ACL maps) — PHP sorted them by NULL, a silent
 * no-op — or hold a SECRET (component_password: the relative order of rows IS
 * a comparison oracle over the stored hashes). The list header offers no sort
 * on these columns (structure_context `sortable`), so the affordance and this
 * gate are one answer; an API/MCP sqo naming one is refused, never ignored.
 */
function assertSortableModel(model: string, componentTipo: string): void {
	if (getComponentModel(model)?.sortable !== false) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `search assembler: order by '${componentTipo}' refused — ${model} is not sortable (no scalar sort key, or a secret value)`,
		publicMessage: 'This field cannot be used to sort the results',
		coordinates: { tipo: componentTipo },
	});
}

/** Per-order-clause resolution: direct columns or single-step component sort. */
async function buildOrderClauses(
	sqo: Parameters<typeof buildSearchSql>[0],
	alias: string,
	selectExtra: string[],
	joinSink: Map<string, string>,
	scope?: SqlFrontierScope,
	/** The MAIN matrix table — what the root step's component key is judged on. */
	mainTable?: string,
	/**
	 * The hop ACL of the order chains, bound ONLY when a chain's join is emitted
	 * (RCZ-109): `scope` mints into `orderAcl` as named tokens and a join reaches
	 * `params` through substituteUsed the moment it enters the sink — a chain
	 * whose alias another entry already joined, or a refused one, binds nothing
	 * (it was bound positionally up front: orphan `$N`, a 500 for the list).
	 */
	acl?: {
		orderAcl: NamedTokenCollector;
		params: ParamsCollector;
		/** SearchOptions.callerIndependentOrder. */
		callerIndependent?: boolean;
	},
): Promise<string[]> {
	const orderClauses: string[] = [];
	// One output alias per DISTINCT sort expression (RCZ-099, the RCY-154 class
	// for component keys): two entries on one tipo (another lang, a main step and
	// a hop, two hops) built two expressions under ONE `<tipo>_order` alias — an
	// ambiguous ORDER BY (42702) and a 500. A repeat of the SAME expression
	// reuses its alias; a different one takes the entry's own.
	const sortAliases = new Map<string, string>();
	// PHP build_sql_query_order iterates sqo->order and tolerates a SINGLE order
	// object as well as an array (an ontology-configured default sort is often
	// authored as one `{path,direction}` object — e.g. dd542 Activity's dd549).
	// Normalize to a list so both shapes drive the same ORDER BY.
	const rawOrder = sqo.order as unknown;
	const orderList: { direction?: string; path?: { component_tipo?: string }[]; lang?: string }[] =
		Array.isArray(rawOrder)
			? (rawOrder as typeof orderList)
			: rawOrder !== null && typeof rawOrder === 'object'
				? [rawOrder as (typeof orderList)[number]]
				: [];
	if (orderList.length === 0) return orderClauses;

	for (const orderEntry of orderList) {
		// `{mode:'locator_position'}` (2026-07-22, semantic-search rank order):
		// preserve the filter_by_locators LIST POSITION — the pins arrive
		// best-first from dd_rag_api semantic_search and the rank must survive
		// pagination/count/export. Emitted as a selectExtra ALIAS (the component-
		// sort pattern below) — NEVER a raw expression carrying `alias.`: the
		// windowed wrapper strips only a LEADING alias prefix (stripAliasPrefix),
		// so a raw array_position(..., alias.section_id) clause would reference an
		// out-of-scope table there ("missing FROM-clause entry"). Ids are inlined
		// as Number.isSafeInteger-validated, int4-fitting literals (a pin past
		// int4 matches no row and is skipped) — NEVER a registered bind:
		// the count path reuses this sqo but emits no ORDER BY, so an order-time
		// bind would arrive with no $N in the SQL text and 500 every paginator
		// count (documented deviation from bind-everything; only validated
		// integers are interpolated).
		if ((orderEntry as { mode?: unknown }).mode === 'locator_position') {
			const pins = (sqo as { filter_by_locators?: unknown }).filter_by_locators;
			if (!Array.isArray(pins) || pins.length === 0) {
				continue; // silent no-op: session-merged leftover order without pins
			}
			const tipos = new Set<string>();
			const ids: number[] = [];
			for (const pin of pins as { section_tipo?: unknown; section_id?: unknown }[]) {
				if (typeof pin?.section_tipo === 'string') tipos.add(pin.section_tipo);
				const id = Number(pin?.section_id);
				if (!Number.isSafeInteger(id)) {
					throw new DedaloError('search.invalid_sqo', {
						message: `search assembler: locator_position order refuses non-integer pin section_id ${JSON.stringify(pin?.section_id)}`,
						publicMessage: 'A locator_position order pin needs an integer section_id',
					});
				}
				// int4 law (RCD-38 sibling, int4_id.ts): a pin past int4 names no
				// row — skipped, never inlined (`::int[]` would 22003 the search).
				if (fitsInt4Id(id)) ids.push(id);
			}
			if (tipos.size > 1) {
				throw new DedaloError('engine.uncovered_scope', {
					message: 'search assembler: locator_position order supports a single-tipo pin list (v1)',
				});
			}
			projectSortKey(
				selectExtra,
				`array_position(ARRAY[${ids.join(',')}]::int[], ${alias}.section_id) AS locator_position_order`,
			);
			pushOrderKey(orderClauses, 'locator_position_order', 'ASC');
			continue;
		}

		const rawDirection = String(orderEntry.direction ?? 'ASC')
			.trim()
			.toUpperCase();
		const direction = rawDirection === 'DESC' ? 'DESC' : 'ASC';
		const path = hopColumnPath(orderEntry.path ?? []);
		const lastStep = path[path.length - 1];

		// Order-by convention: `component_tipo` (a component value) WINS over an
		// explicit `column` (an exact DB column). When `component_tipo` is absent,
		// honor `column` — order by that literal structural/flat column (id,
		// section_id, …). Neither present → refused.
		if (lastStep?.component_tipo === undefined) {
			const columnField = (lastStep as { column?: unknown })?.column;
			if (typeof columnField !== 'string') refuseUnreadableOrder(orderEntry);
			const column = assertOrderColumn(columnField);
			pushDirectColumnOrder(column, alias, alias, direction, selectExtra, orderClauses);
			continue;
		}

		// THE ROOT STEP (closure Step 3, SEC-1): `path[0]` names the MAIN
		// section's own component — the sort key of a single-step order, the hop
		// component of a multi-hop one. buildJoinChain keys every hop from index
		// 1 on and never this one, so a non-admin sorted her own records by a
		// component she holds 0 on (the relative order IS a comparison oracle).
		// Refused → the entry is DROPPED, exactly as a refused hop below: the rows
		// and the count are unchanged, the ORDER BY falls back to the section_id
		// default. Loud through noteFrontierRefusal (conform.ts rootStepKey).
		if (scope?.principal !== undefined && mainTable !== undefined) {
			const { rootOrderStepAllowed } = await import('./conform.ts');
			if (
				!(await rootOrderStepAllowed(
					scope,
					path as { section_tipo?: string; component_tipo?: string }[],
				))
			) {
				continue;
			}
		}

		// Multi-hop ORDER path: sort by a RELATED section's component — build
		// the same join chain the filter leaves use and extract the sort key
		// from the LAST join alias (PHP trait.order case d).
		let orderAlias = alias;
		if (path.length > 1) {
			const { buildJoinChain } = await import('./conform.ts');
			// 'order': the locator fan-out is COLLAPSED to the record's FIRST stored
			// locator (PERF-08). A relation component holds an array, and sorting on
			// the fanned shape both picked an ARBITRARY locator's value as the sort
			// key and forced the whole related section to materialise before the
			// LIMIT. The rule lives in buildJoinChain's docstring, next to the
			// filter twin, so the two cannot drift.
			const chain = await buildJoinChain(
				path as { section_tipo?: string; component_tipo?: string }[],
				alias,
				scope,
				'order',
			);
			// SEC-02, the SEARCH refusal law: a sort key the caller may not read is
			// DROPPED, not emitted. The filter twin answers `1=0` because a leaf
			// must still contribute a truth value; an order entry contributes an
			// ORDERING, and the only answer that leaks nothing is to not sort by it
			// (the relative order of rows IS a comparison oracle over the hidden
			// values, and the sort key rides the SELECT as a `*_order` alias). The
			// rows and the row COUNT are unchanged — the ORDER BY falls back to the
			// section_id default, exactly as it does for an order path whose last
			// step names no component.
			//
			// NOT SILENT: buildJoinChain has already written the named
			// `[frontier] REFUSED …` log line and recorded the request's
			// `perm.out_of_scope` notice. The degraded sort is a FACT the operator
			// can see, which is the whole difference from the shape this replaced.
			if (!chain.authorized) continue;
			for (const join of chain.joins) {
				if (joinSink.has(join.alias)) continue;
				joinSink.set(
					join.alias,
					acl === undefined
						? join.sql
						: substituteUsed(acl.params, join.sql, acl.orderAcl.tokenValues),
				);
			}
			orderAlias = chain.lastAlias;
		}
		const componentTipo = assertValidTipoOrColumn(lastStep.component_tipo, 'order path');

		// Structural column named directly in `component_tipo` (PHP
		// search::$ar_direct_columns — the tolerated shortcut kept for back-compat
		// and PHP parity; the `column` field is the preferred, clearer form).
		if (
			componentTipo === 'section_id' ||
			componentTipo === 'section_tipo' ||
			componentTipo === 'id'
		) {
			pushDirectColumnOrder(componentTipo, orderAlias, alias, direction, selectExtra, orderClauses);
			continue;
		}

		// Component data ordering: jsonb extraction as a sort-select alias.
		assertValidTipo(componentTipo, 'order path');
		const model = await getModelByTipo(componentTipo);
		const column = model !== null ? getColumnNameByModel(model) : null;
		if (model === null || column === null) {
			throw new DedaloError('request.invalid_tipo', {
				message: `search assembler: cannot order by unknown tipo '${componentTipo}'`,
				coordinates: { tipo: componentTipo },
			});
		}
		assertSortableModel(model, componentTipo);
		const langRaw = (orderEntry as { lang?: string }).lang;
		if (langRaw !== undefined) assertValidLang(langRaw, 'order lang');
		// component_alias (WC-020): the sort value lives under the TARGET's key
		// (the emitted order path carries the alias tipo; execution hops here).
		// Re-gated as an identifier of its own (SURF-1): it names the sort alias too.
		const orderDataTipo = await resolveSqlDataTipo(componentTipo, 'order');
		const sortSelect = (sortAlias: string) =>
			orderSelectExpression({
				componentTipo,
				model,
				column,
				source: `${orderAlias}.${column}->'${orderDataTipo}'`,
				sortAlias,
				orderAlias,
				langRaw,
				callerIndependent: acl?.callerIndependent === true,
			});
		let sortAlias = `${orderDataTipo}_order`;
		let selectExpression = await sortSelect(sortAlias);
		const held = sortAliases.get(sortAlias);
		if (held !== undefined && held !== selectExpression) {
			sortAlias = `${orderDataTipo}_${sortAliases.size}_order`;
			selectExpression = await sortSelect(sortAlias);
		}
		if (!sortAliases.has(sortAlias)) {
			sortAliases.set(sortAlias, selectExpression);
			projectSortKey(selectExtra, selectExpression);
		}
		pushOrderKey(orderClauses, sortAlias, direction);
	}

	if (orderClauses.length > 0) {
		// PHP post-processing (:274-292): NULLS LAST (per key, pushOrderKey) +
		// section_id tie-breaker.
		const flat = orderClauses.join(', ');
		// A structural sort key (section_id / id) is NON-NULL (id is NOT NULL;
		// section_id is sequence-backed — every matrix row carries one). PHP's
		// blanket `NULLS LAST` is a no-op on it, but it defeats the DESC index
		// (which is NULLS FIRST): on the 33 M-row matrix_activity the dd542 list
		// then Parallel-Seq-Scans + Sorts the WHOLE table for every page (>60 s
		// even at offset 0). Emit it index-aligned — no NULLS LAST — and drop the
		// tiebreaker (it is already a unique total order). Wire-identical (no
		// nulls to reorder) and matches the section_id ASC default's shape.
		// jsonb COMPONENT values ARE nullable (a missing component) → keep NULLS
		// LAST for those. (WC-046.)
		// The identity tail is decided on the clause KEYS, never a substring of the
		// joined text: a hop's `<alias>_section_id_order` is not the row's
		// section_id (review of f1b5a49046). A multi-section search adds
		// `section_tipo`: sections sharing a table share ids, so (key, section_id)
		// alone let LIMIT/OFFSET pages repeat one record and skip another (RCY-155).
		const keys = new Set(orderClauses.map(orderClauseKey));
		const typeTail = isMultiSection(sqo) && !keys.has('section_tipo') ? ', section_tipo ASC' : '';
		if (/^(?:section_id|id) (?:asc|desc)$/i.test(flat)) {
			return [`${flat}${typeTail}`];
		}
		const idTail = keys.has('section_id') ? '' : ', section_id ASC';
		return [`${flat}${idTail}${typeTail}`];
	}
	return orderClauses;
}

/** One ORDER clause's key, lower-cased: `section_id DESC` → `section_id`. */
function orderClauseKey(clause: string): string {
	return (clause.trim().split(/\s+/)[0] ?? '').toLowerCase();
}

/** The SQO names more than one section (after the door's dedupe). */
function isMultiSection(sqo: Parameters<typeof buildSearchSql>[0]): boolean {
	const sections = (sqo as { section_tipo?: unknown }).section_tipo;
	return Array.isArray(sections) && new Set(sections).size > 1;
}

/** Strip a leading 'alias.' prefix (outer ORDER BY references bare columns). */
function stripAliasPrefix(orderClause: string): string {
	return orderClause.replace(/^[a-z0-9_]+\./, '');
}

/**
 * A sort that is EXACTLY a unique structural key column — the `id` PK or
 * `section_id` (both a total order, no ties, under the single-tipo predicate) —
 * as {key, dir}, or null for any other sort. Gates the deep-page late lookup /
 * order flip in the flattened path: those rewrites are exact only on a unique
 * monotonic key (the matrix_activity twin of read_tm.ts queryTmRows, which owns
 * the matrix_time_machine `id`-PK path). The dd542 Activity list DEFAULTS to
 * `id DESC` (insertion order); a When-header sort maps to `section_id` — both
 * must flip.
 *
 * buildOrderClauses returns ONE combined clause: an `id`/`section_id` sort is
 * `<key> <dir>` (WC-046 emits it index-aligned, no NULLS LAST, no tiebreaker —
 * already unique), whereas a component sort carries a `, section_id ASC`
 * tiebreaker and is rejected here. The flip's index-aligned `<dir>` reproduces
 * the same rows (proven byte-exact by activity_deep_offset_flip.test.ts).
 */
function singleUniqueKeyOrder(
	orderClauses: string[],
): { key: 'id' | 'section_id'; dir: 'ASC' | 'DESC' } | null {
	const only = orderClauses.length === 1 ? orderClauses[0] : undefined;
	if (only === undefined) return null;
	const match = /^(id|section_id) (asc|desc)(?: nulls (?:last|first))?$/i.exec(
		stripAliasPrefix(only).trim(),
	);
	const key = match?.[1]?.toLowerCase();
	const dir = match?.[2]?.toUpperCase();
	if ((key === 'id' || key === 'section_id') && (dir === 'ASC' || dir === 'DESC')) {
		return { key, dir };
	}
	return null;
}

/**
 * Tables whose INSERTION ORDER is served by a `("timestamp", id)` index, and
 * whose structural-key sorts are therefore re-expressed on that index (WC-054).
 * matrix_activity only: matrix_time_machine has its own emitter (read_tm.ts)
 * and cannot flatten (no UNIQUE (section_id, section_tipo) key).
 */
const TIME_ORDERED_LOG_TABLES: ReadonlySet<string> = new Set(['matrix_activity']);

/**
 * WC-054 — re-express a dd542 structural-key sort as the `("timestamp", id)`
 * order the log's own index serves.
 *
 * THE TRAP. Every dd542 list sort is a unique monotonic key — `id DESC` (the
 * dd549 default: insertion order) or `section_id <dir>` (the When header, WC-044
 * maps When→section_id). Ordered alone they are index-perfect. Combined with a
 * When SEARCH they are ruinous: the filter lives on `timestamp`, which neither
 * the `id` PK nor `(section_tipo, section_id DESC)` carries, so with a wide date
 * predicate (a year-only or year+month value expands to the WHOLE period —
 * builder_date periodBounds) the planner abandons the ("timestamp", id) index
 * and walks the ORDER BY index backwards with the dates as a Filter, betting 30
 * matches turn up within ~30/selectivity rows. That bet assumes the qualifying
 * rows are spread along the key. On an APPEND-ONLY log they are one contiguous
 * block, so any range that does not touch "now" makes the scan walk every newer
 * row first — measured on the 32.9M-row mdcat log, `When = 2023-06` (3.2M
 * matching rows, ~11.4M newer rows to skip, each a heap fetch):
 *     ORDER BY id DESC                    >300 s (statement timeout, never ran out)
 *     ORDER BY "timestamp" DESC, id DESC     1.1 ms
 * A whole YEAR is 0.7 ms on the rewritten shape — O(LIMIT), independent of the
 * range width, because the sort key IS the filtered column and the index
 * delivers the order outright (backward index-ONLY scan, no sort node).
 *
 * EQUIVALENCE, not identity. `timestamp` order ≡ insertion order ≡ id order is
 * the same WC-044 invariant that made When→section_id legal, and it is why the
 * `id` tiebreaker matters: it keeps the pair a UNIQUE total order, so pagination
 * stays stable and the deep-page rewrites below stay exact. Measured on the real
 * log, ~7 rows per million are stamped microseconds out of id order (busiest
 * bulk day: 10 inversions in 1,412,451 rows, worst 224 µs), so two
 * sub-millisecond neighbours can swap. Ledgered as WC-054.
 *
 * DIRECTION. Both columns carry the SAME direction — a btree reads forwards or
 * backwards only, so the ASC index serves `DESC, DESC` reversed but never a
 * mixed pair (the DIRECTION note in db/matrix_index_policy.ts).
 *
 * THE IMPLICIT DEFAULT COUNTS TOO. An sqo that omits `order` (an API caller —
 * the client always sends dd549's) falls through to `orderDefault`
 * (`section_id ASC`, oldest-first), which is the SAME insertion order and the
 * same trap seen from the other end: under a date filter it walks the
 * (section_tipo, section_id DESC) index backwards from the OLDEST row (cost
 * 13.6 M for a one-month range). An empty clause list therefore resolves to the
 * ASC composite order rather than being left alone.
 *
 * Returns the rewritten clauses + the unique key the deep-page rewrites page on
 * (`id` — the join back stays 1:1), or null when the table or the sort is out of
 * scope (a jsonb component sort keeps its sort alias).
 */
function timeOrderedLogOrder(
	orderClauses: string[],
	matrixTable: string,
): { clauses: string[]; key: 'id'; dir: 'ASC' | 'DESC' } | null {
	if (!TIME_ORDERED_LOG_TABLES.has(matrixTable)) return null;
	// No explicit sort → the implicit `section_id ASC` default's direction.
	const dir = orderClauses.length === 0 ? 'ASC' : singleUniqueKeyOrder(orderClauses)?.dir;
	if (dir === undefined) return null;
	return { clauses: [`"timestamp" ${dir}, id ${dir}`], key: 'id', dir };
}

/** Options that scope the search to a principal (for the per-record ACL). */
export interface SearchOptions {
	/**
	 * The requesting principal. When a NON-admin, the projects filter (§7.4
	 * per-record ACL) restricts results to the user's projects. Global admins
	 * and absent principals (internal/system searches) skip the filter — this
	 * matches PHP is_global_admin bypass, so trusted server code must pass a
	 * principal only when it intends user-scoped results.
	 */
	principal?: Principal;
	/**
	 * THE SUBDATUM READ FLOOR (closure Step 3, SEC-1) — `${section}_${component}`
	 * pairs this search may FILTER and SORT on although the principal's profile
	 * holds 0 on them: the components a Gate-A-verified source component's
	 * request_config `ddo_map` names (a portal / autocomplete searching its
	 * target section — PHP get_subdatum's floor). Computed SERVER-SIDE by the
	 * caller from the verified source (section/read_source.ts / read_facade.ts);
	 * NEVER from the client payload, never from ALS. Absent = no floor.
	 */
	readFloor?: ReadonlySet<string>;
	/**
	 * Selection-identity projection: SELECT only section_id + section_tipo
	 * (plus any sort aliases), skipping the ten wide jsonb data columns. For
	 * callers that materialize the whole selection but read only the identity
	 * (the export's record list). WHERE/ORDER/UNION logic is untouched.
	 */
	idsOnly?: boolean;
	/**
	 * KEEP THE ROOT USER RECORD (dd128 / -1) — PHP `search->include_negative`,
	 * server-only (never from the SQO: `include_negative` stays in
	 * SERVER_ONLY_SQO_KEYS). Lifts ONLY the main-section `section_id > 0` pin of
	 * {@link composeMainWhere}; the per-record ACL still applies (a non-admin's
	 * users-section rule carries its own `section_id > 0`). The one caller is the
	 * select-family option list (relations/datalist.ts — PHP select edit
	 * `include_negative=true`), so a stored "who = root" stays labelled. The
	 * caller set is PINNED (test/unit/root_user_hidden_tripwire.test.ts,
	 * INCLUDE_ROOT_USER_CALLERS): a new door passing it reddens that gate.
	 */
	includeRootUser?: boolean;
	/**
	 * WHAT THE PRINCIPAL WILL DO WITH THE ROWS — server-only, never from the SQO.
	 * 'write' (the write doors' existence probe, security/record_scope.ts
	 * assertRecordWriteTarget) narrows an OWNER-BOUND section to the rows its
	 * principal OWNS: a dd623 preset a user may READ because it is public is
	 * not one they may rewrite or delete (E3, RCY-040). Absent = 'read'.
	 */
	recordIntent?: RecordIntent;
	/**
	 * ONLY THESE RECORDS — server-only, never from the SQO: the expanded set of a
	 * `children_recursive` search, ANDed on the main alias by (section_tipo,
	 * section_id) ({@link composeRecordSetWhere}). Narrows, never widens: the
	 * section pin and every ACL part still apply. [] = no record.
	 */
	withinRecords?: readonly RecordAddress[];
	/**
	 * THE ORDER WILL BE STORED — server-only, never from the SQO: an order entry without
	 * `lang` sorts a translatable value by the install's main data language (then the
	 * fallback chain), not by the request's ({@link callerIndependentSortKey}). For a
	 * portal's declared order, which every reader sees (relations/order_locators.ts).
	 */
	callerIndependentOrder?: boolean;
}

/** One record, by its full identity. */
interface RecordAddress {
	section_tipo: string;
	section_id: number;
}

/** What a per-record ACL predicate admits rows FOR (SearchOptions.recordIntent). */
export type RecordIntent = 'read' | 'write';

/**
 * Tables EXEMPT from the projects filter (PHP search::$ar_tables_skip_projects).
 *
 * DERIVED, not declared: the shared vocabulary/infrastructure list lives in
 * `core/security/frontier_scope.ts` as {@link FRONTIER_VISIBLE_TABLES}, because
 * the frontier's COMPONENT key must read the same declaration this RECORD key
 * does — a component gate that refuses the very targets the record gate exempts
 * is the over-refusal that killed every non-admin's component_filter sort
 * (2026-08-28).
 *
 * ONE ADDENDUM, and it is added here rather than there: `matrix_stats` is
 * subsystem-owned (sql_confinement_tripwire T4, owner
 * `src/core/area_maintenance/user_stats.ts`), which makes naming it outside its
 * owner a violation everywhere except this file's long-standing name-only
 * exemption. It is unreachable as a FRONTIER (no stored locator points into
 * it), so the component key has nothing to say about it — but PHP's set names
 * it and this record-key set is PHP's set. The class gate
 * (test/unit/frontier_class_native.test.ts) asserts the two sets differ by
 * exactly one entry, so neither can drift unnoticed.
 */
export const PROJECTS_FILTER_EXEMPT_TABLES: ReadonlySet<string> = new Set([
	...FRONTIER_VISIBLE_TABLES,
	'matrix_stats',
]);

/**
 * ONE project-membership disjunction: `relation @> {"<filterTipo>":[{…}]}`
 * containments OR'd over the caller's projects. The SHARED shape behind both
 * the generic filter and the USERS filter, so the two can never drift.
 *
 * SQL shape: whole-column containment — the v6 idiom, served by the
 * `{table}_relation_gin_idx` (gin jsonb_path_ops) index. The frozen-PHP-beta
 * `EXISTS(jsonb_array_elements(…))` shape scanned every candidate row and made
 * every non-admin list/count seconds-slow; never reintroduce it. Each project
 * id is matched in BOTH typed section_id forms — `@>` containment is
 * type-strict where the old `::int` cast was not, and the stored form is a
 * string until the int sweep, an int after
 * (WC-2026-08-10-section-id-int-canonical). The dual-form assembly is
 * delegated to search/containment.ts so the idiom has exactly one home.
 *
 * Matched on section_id ALONE, never on the locator's `type`: PHP's own default
 * branch does the same (trait.where.php:895 `(item->>'section_id')::int IN …`),
 * and the live archive stores the SAME dd170 project under two different types
 * (dd675 ×52, dd151 ×2), so a type-strict predicate would deny real users.
 * Declared as WC-2026-08-09-users-section-record-scope, which is where PHP's
 * users branch DOES include the type.
 */
function projectContainmentDisjunction(
	filterTipo: string,
	alias: string,
	projects: readonly number[],
	params: ParamsCollector,
): string {
	// One dual-form containment per project, OR'd: the user sees a record when
	// it belongs to ANY of their projects.
	const bind = (payload: string) => params.getPlaceholder(payload);
	const clauses = projects.map((projectId) =>
		composeContains(
			`${alias}.relation`,
			relationProbeGroups(filterTipo, [{ section_id: projectId }]),
			bind,
		),
	);
	return `(${clauses.join(' OR ')})`;
}

/**
 * THE USERS-SECTION (dd128) VISIBILITY RULE — the ENUMERATION half of the oh1
 * beta audit's finding 3, and the ONLY statement of that rule in the engine:
 *
 *   section_id > 0 AND ( it IS my record
 *                        OR I created it   (data.created_by_user_id = me)
 *                        OR it shares one of MY projects (dd170) )
 *
 * dd128 carries NO `component_filter` child, so the GENERIC branch below
 * resolves `getComponentFilterTipo('dd128') === null` and emitted NOTHING: any
 * non-admin holding a dd128 read grant listed/searched every user record in the
 * install. This branch is the door the audit finding is about — a per-record
 * helper cannot close an enumeration. Conversely, the rule lives HERE and not
 * in security/record_scope.ts so that the list, the count, every UNION branch
 * and the per-record existence probe inherit one predicate; see that module's
 * header for why a second copy is forbidden.
 *
 * Divergences from `case USERS` (trait.where.php:775-836), all declared in
 * WC-2026-08-09-users-section-record-scope:
 *
 * - THE OWN-RECORD ARM. PHP states it one layer up, per record
 *   (security::user_can_access_record:1038-1041), and NOT in this filter — so a
 *   projects-less user whose account someone else created cannot list, and
 *   therefore cannot READ, their own row. Every door that reads a record runs a
 *   principal-scoped search, so omitting it here would lock such a user out of
 *   the self-service profile editor. It leaks nothing: the caller knows their
 *   own id by definition.
 * - THE KEY IS `created_by_user_id`. PHP's filter literal says
 *   `created_by_userID` (trait.where.php:791) but PHP's OWN metadata writer
 *   stamps `created_by_user_id` (class.section_record.php:1688) and every live
 *   row carries that spelling — the oracle's clause is dead code that matches
 *   no row in any install. Reading the real key makes this predicate LIVE where
 *   PHP's is inert.
 * - A PROJECTS-LESS CALLER degrades to the own-record/created_by clauses
 *   instead of PHP's `throw new Exception("Invalid filter master data")`
 *   (:812): they see themselves and the accounts they created — never a 500.
 *
 * `section_id > 0` is repeated here even though buildSearchSql already pushes
 * it for a users MAIN section: this predicate also rides the multi-section
 * UNION branches, where that guard is not applied.
 */
async function buildUsersProjectsFilter(
	alias: string,
	principal: Principal,
	params: ParamsCollector,
): Promise<string> {
	const access = [
		`${alias}.section_id = ${params.getPlaceholder(principal.userId)}`,
		`${alias}.data @> ${params.getPlaceholder(`{"created_by_user_id":${principal.userId}}`)}::text::jsonb`,
		`${alias}.data @> ${params.getPlaceholder(`{"created_by_user_id":"${principal.userId}"}`)}::text::jsonb`,
	];
	// The SAME reader every other ACL door uses (cached, invalidation-registered).
	const projects = await getUserProjects(principal.userId);
	if (projects.length > 0) {
		access.push(
			projectContainmentDisjunction(USERS_FILTER_MASTER_COMPONENT, alias, projects, params),
		);
	}
	return `(${alias}.section_id > 0 AND (${access.join(' OR ')}))`;
}

/**
 * THE PRESET OWNER RULE (dd655 editing presets — audit CARRY-07, TOOLS-03;
 * dd623 named presets — E3, owner ruling 2026-12-11, RCY-040; EVERY section
 * whose real section is dd623 — dd1781, dd1244, dd25, ruling 2026-12-13,
 * permissions.ts isPresetSection), and the ONLY statement of that rule in the
 * engine:
 *
 *   section_id > 0 AND ( its dd654 owner locator IS me
 *                        OR I created it   (data.created_by_user_id = me)
 *                        OR [not dd655, READ only] it is PUBLIC (dd640 → dd64/1) )
 *
 * An OWNERLESS row (no dd654) is public ONLY through dd640 — its missing owner
 * shares nothing — and writable by its creator / a global admin only.
 *
 * dd623 lives in matrix_list too, but it is user-owned: before E3 every
 * logged-in user listed every other user's PRIVATE presets (name, owner, the
 * full dd625 filter with its q values) and any dd623 writer rewrote or deleted
 * them by id. A public preset is readable by all (the client's own preset
 * panel offers public presets beside one's own) and writable by its owner only
 * — the `recordIntent: 'write'` probe drops the public arm.
 *
 * dd655 resolves to matrix_list, a PROJECTS_FILTER_EXEMPT table, and every
 * principal holds level 2 on it by rule (permissions.ts TEMP_PRESET_SECTION —
 * each user keeps ONE transient editing preset per section without an
 * install-wide grant). Until this predicate the client built the owner
 * condition INSIDE its own SQO and no server module re-imposed it, so any user
 * could list, read, rewrite or delete any other user's preset by id. The rule
 * lives HERE — like buildUsersProjectsFilter, and for the same reason — so the
 * list, the count, every UNION branch, the frontier hop, and the per-record
 * existence probe (isRecordInScope → the save/delete doors) inherit one
 * predicate. Global admins and internal searches are exempt exactly as the
 * projects filter is (the caller decides, see sectionIsOwnerBound's callers).
 *
 * The created_by arm covers the create→populate window: the client creates the
 * bare record first and writes dd654 in a second request, and the creator must
 * be able to make that second write. Both typed section_id forms are probed
 * (WC-2026-08-10-section-id-int-canonical), as everywhere in this file.
 */
function buildPresetOwnerFilter(
	sectionTipo: string,
	alias: string,
	principal: Principal,
	params: ParamsCollector,
	intent: RecordIntent,
): string {
	const bind = (payload: string) => params.getPlaceholder(payload);
	const owner = [
		composeContains(
			`${alias}.relation`,
			relationProbeGroups(PRESET_OWNER_COMPONENT, [
				{ section_tipo: config.usersSectionTipo, section_id: principal.userId },
			]),
			bind,
		),
		`${alias}.data @> ${bind(`{"created_by_user_id":${principal.userId}}`)}::text::jsonb`,
		`${alias}.data @> ${bind(`{"created_by_user_id":"${principal.userId}"}`)}::text::jsonb`,
	];
	if (intent === 'read' && presetPublicReadArm(sectionTipo)) {
		owner.push(
			composeContains(
				`${alias}.relation`,
				relationProbeGroups(PRESET_PUBLIC_COMPONENT, [
					{ section_tipo: YES_NO_SECTION, section_id: SI_NO_YES },
				]),
				bind,
			),
		);
	}
	return `(${alias}.section_id > 0 AND (${owner.join(' OR ')}))`;
}

/**
 * A section whose rows are bound to their OWNER regardless of the table they
 * live in: consulted BEFORE the PROJECTS_FILTER_EXEMPT_TABLES exemption at
 * both gating sites (the main alias and the frontier hop), because the
 * exemption is about shared vocabulary tables and dd655 merely happens to
 * live in one of them.
 */
function sectionIsOwnerBound(sectionTipo: string): Promise<boolean> {
	return isPresetSection(sectionTipo);
}

/**
 * Does the per-record ACL predicate apply to this section for a non-admin?
 * Owner-bound sections always; otherwise every section outside the shared
 * vocabulary/infrastructure tables (PHP search::$ar_tables_skip_projects).
 */
async function sectionNeedsRecordAcl(sectionTipo: string): Promise<boolean> {
	if (await sectionIsOwnerBound(sectionTipo)) return true;
	const sectionTable = (await getMatrixTableFromTipo(sectionTipo)) ?? 'matrix';
	return !PROJECTS_FILTER_EXEMPT_TABLES.has(sectionTable);
}

/**
 * The per-record ACL predicate for ONE section: the owner rule for an
 * owner-bound section, the projects filter for everything else. The ONE entry
 * every gating site calls (main alias, UNION branch, frontier hop), so the
 * owner rule can never be reached by one door and skipped by another.
 */
async function buildRecordAclFilter(
	sectionTipo: string,
	alias: string,
	principal: Principal,
	params: ParamsCollector,
	intent: RecordIntent = 'read',
): Promise<string> {
	if (await sectionIsOwnerBound(sectionTipo)) {
		return buildPresetOwnerFilter(sectionTipo, alias, principal, params, intent);
	}
	return buildProjectsFilter(sectionTipo, alias, principal, params);
}

/**
 * Projects filter (PHP build_sql_projects_filter) for one section: restrict to
 * records whose component_filter relation references one of the user's
 * projects. Returns '' when the section is not project-gated. A gated section
 * with a projects-less user yields an impossible clause (empty result).
 *
 * The switch is PHP's, arm for arm: PROFILES and PROJECTS are UNGATED for
 * everyone (`case DEDALO_SECTION_PROFILES_TIPO` / `case
 * DEDALO_FILTER_SECTION_TIPO_DEFAULT`, no filter since 2018-03-31 — a user must
 * be able to read the profile that grants them anything, and projects are
 * globally visible); USERS takes {@link buildUsersProjectsFilter}; everything
 * else takes the component_filter lookup. Both exemptions are currently
 * IMPLIED by their sections having no component_filter child, but they are
 * stated because PHP states them: adding one to dd234 must not silently start
 * gating the profiles section.
 */
async function buildProjectsFilter(
	sectionTipo: string,
	alias: string,
	principal: Principal,
	params: ParamsCollector,
): Promise<string> {
	// PHP `case DEDALO_SECTION_PROFILES_TIPO` / `case DEDALO_FILTER_SECTION_TIPO_DEFAULT`.
	if (sectionTipo === PROFILES_SECTION || sectionTipo === config.features.filterSectionTipo) {
		return '';
	}
	// PHP `case DEDALO_SECTION_USERS_TIPO`.
	if (sectionTipo === config.usersSectionTipo) {
		return buildUsersProjectsFilter(alias, principal, params);
	}
	const filterTipo = await getComponentFilterTipo(sectionTipo);
	if (filterTipo === null) return ''; // not project-gated
	const projects = await getUserProjects(principal.userId);
	if (projects.length === 0) {
		// PHP: impossible clause — a user with no projects sees no gated records.
		return `${alias}.relation ? 'IMPOSSIBLE VALUE (User without projects)'`;
	}
	return projectContainmentDisjunction(filterTipo, alias, projects, params);
}

/**
 * Multi-section projects filter (per-record ACL, §7.4) for a non-admin: each
 * searched section is scoped by its OWN component_filter tipo, gated on
 * section_tipo so the right predicate self-selects inside every UNION branch
 * (and per-row in the same-table `section_tipo IN (…)` query). Sections with
 * no component_filter child contribute a bare section_tipo guard (visible to
 * any authenticated user). Returns '' when NO searched section is gated —
 * the query stays byte-identical to the all-ungated case.
 *
 * DELIBERATE, STRICTLY-SAFER DIVERGENCE from PHP (WC-011): PHP builds ONE
 * clause from the FIRST section's filter tipo (trait.where.php:743-744) and
 * str_replace-copies it verbatim into every UNION branch
 * (class.search.php:1048-1065) — fail-OPEN when the first section is ungated
 * (gated non-first sections return unfiltered: cross-project enumeration) and
 * over-excluding when the sections' filter tipos differ. Never port that.
 */
async function buildMultiSectionProjectsFilter(
	sectionTipos: string[],
	gateableSections: string[],
	alias: string,
	principal: Principal,
	params: ParamsCollector,
	intent: RecordIntent,
): Promise<string> {
	const gateable = new Set(gateableSections);
	const predicates = new Map<string, string>();
	for (const sectionTipo of new Set(sectionTipos)) {
		// PHP $ar_tables_skip_projects sections (thesaurus/vocabulary tables)
		// pass with a bare guard — they are never project-gated.
		const sectionPredicate = gateable.has(sectionTipo)
			? await buildRecordAclFilter(sectionTipo, alias, principal, params, intent)
			: '';
		predicates.set(sectionTipo, sectionPredicate);
	}
	return guardedSectionDisjunction(predicates, alias, params);
}

/**
 * Per-section predicates ('' = that section is unrestricted) → one OR of
 * section_tipo-guarded arms; '' when NO section is restricted. DECIDED BEFORE
 * ANYTHING IS BOUND (RDA-585): a guard bound for a clause that is then dropped
 * leaves a value no `$N` names, and Postgres refuses the whole statement.
 */
function guardedSectionDisjunction(
	predicates: ReadonlyMap<string, string>,
	alias: string,
	params: ParamsCollector,
): string {
	if ([...predicates.values()].every((predicate) => predicate === '')) return '';
	const disjuncts = [...predicates].map(([sectionTipo, predicate]) => {
		const guard = `${alias}.section_tipo = ${params.getPlaceholder(sectionTipo)}::text`;
		return predicate === '' ? `(${guard})` : `(${guard} AND ${predicate})`;
	});
	return `(${disjuncts.join(' OR ')})`;
}

/**
 * Append a WHERE fragment, skipping the empty one. `whereParts.length` is READ
 * as a decision (the bare-browse and pure-ACL fast paths below), so an empty
 * string may never be pushed as a placeholder.
 */
function pushFragment(parts: string[], fragment: string): void {
	if (fragment !== '') parts.push(fragment);
}

/**
 * ROW-LEVEL ACL BY RECORD ID (PHP trait.where::build_filter_by_user_records):
 * when the caller's component_filter_records datum (dd478) names a searched
 * section, only the listed section_ids pass. Returns '' when the user has no
 * entry for ANY searched section — the overwhelmingly common case, and the
 * query then stays byte-identical to the no-filter one.
 *
 * The ids are INT-VALIDATED at the reader (security/filter_records.ts) and
 * interpolated as integer literals rather than bound: PHP does the same
 * (SEARCH-04) to avoid an N-placeholder explosion on a large allow-list, and a
 * validated integer has no injection surface. The section_tipo guards ARE
 * bound, like every other tipo in this assembler.
 *
 * Multi-section: one guarded disjunct per section — a section the user has no
 * entry for passes with a bare guard, so an allow-list on ONE branch of a UNION
 * cannot silently drop the others (the buildMultiSectionProjectsFilter shape,
 * and NOT PHP's first-section-only clause).
 */
async function buildUserRecordsFilter(
	sectionTipos: string[],
	alias: string,
	principal: Principal | undefined,
	params: ParamsCollector,
	multiSection: boolean,
): Promise<string> {
	if (principal === undefined) return ''; // internal search — never gated
	const allowed = await getUserFilterRecords(principal.userId);
	if (allowed.size === 0) return '';
	if (multiSection) return multiSectionUserRecordsFilter(sectionTipos, alias, allowed, params);
	const ids = allowed.get(sectionTipos[0] as string);
	return ids === undefined ? '' : `(${allowedIdsIn(alias, ids)})`;
}

/** The allow-list as an id predicate — validated ints, so literals (see above). */
function allowedIdsIn(alias: string, ids: number[]): string {
	return `${alias}.section_id IN (${ids.join(',')})`;
}

/**
 * THE HOP SHAPE of {@link buildUserRecordsFilter} (SEC-02).
 *
 * A join alias is reached through a stored locator, so its section_tipo is
 * whatever the locator names — NOT necessarily the path step's declared
 * section (virtual sections share a table and their real section's component
 * tipos). The dd478 allow-list is per section, so the predicate must select
 * itself off the joined ROW's own section_tipo: a row whose section the caller
 * has no entry for is unconstrained, exactly as it is on the main alias.
 *
 * Emitted for GLOBAL ADMINS too — like the main-alias twin, whose clause has no
 * admin arm (an admin with no allow-list, the normal case, is unaffected either
 * way). '' when the caller has no allow-list at all: the join then stays
 * byte-identical to the no-filter one.
 */
async function buildHopUserRecordsFilter(
	alias: string,
	principal: Principal | undefined,
	params: ParamsCollector,
): Promise<string> {
	if (principal === undefined) return ''; // internal search — never gated
	const allowed = await getUserFilterRecords(principal.userId);
	if (allowed.size === 0) return '';
	const guards: string[] = [];
	const disjuncts: string[] = [];
	for (const [sectionTipo, ids] of allowed) {
		const guard = `${alias}.section_tipo = ${params.getPlaceholder(sectionTipo)}::text`;
		guards.push(guard);
		// getUserFilterRecords never yields an empty id list (filter_records.ts
		// collectEntry drops those), so `IN (…)` can never be emitted empty.
		disjuncts.push(`(${guard} AND ${allowedIdsIn(alias, ids)})`);
	}
	return `(NOT (${guards.join(' OR ')}) OR ${disjuncts.join(' OR ')})`;
}

/** The per-branch shape of {@link buildUserRecordsFilter} for a UNION search. */
function multiSectionUserRecordsFilter(
	sectionTipos: string[],
	alias: string,
	allowed: Map<string, number[]>,
	params: ParamsCollector,
): string {
	const predicates = new Map<string, string>();
	for (const sectionTipo of sectionTipos) {
		const ids = allowed.get(sectionTipo);
		predicates.set(sectionTipo, ids === undefined ? '' : allowedIdsIn(alias, ids));
	}
	return guardedSectionDisjunction(predicates, alias, params);
}

/**
 * PROJECTS-FILTER PAGE-SHAPE probe (2026-07-19). With the ACL containment in
 * the WHERE, the planner serves `ORDER BY section_id LIMIT n` from the
 * (section_tipo, section_id) index and applies the filter PER ROW — assuming
 * matches are uniform over the id range. Project membership correlates with
 * record age, so a user's matches cluster (measured: render's numisdata4
 * matches start at id 4,926 of 181k → 155k rows discarded for one page,
 * ~630ms). The GIN bitmap path costs ~selectivity instead, so the right shape
 * DEPENDS on match density:
 *   sparse  → materialize the matching ids via the GIN bitmap, sort, page
 *             (~70ms at 5k matches) — the ordered walk would be seconds;
 *   dense   → keep the ordered index walk (sub-ms) — materializing 171k
 *             matches would cost ~700ms.
 * The probe counts matches capped at PROJECTS_DENSE_CAP through the same
 * WHERE (bitmap, early-stop: 23-42ms measured) and the verdict is cached per
 * (user, section): evicted on that section's writes (density change) and on
 * users-section writes (project membership change), the getUserProjects
 * posture.
 */
/**
 * DENSE means "the user's matches are a large FRACTION of the section" — an
 * absolute cap misclassifies (5k matches is 2.8% of numisdata4: bitmap
 * territory). The cap is therefore PROJECTS_DENSE_FRACTION of the section's
 * cached total: a probe that saturates it proves density ≥ the fraction →
 * keep the ordered walk; below it the bitmap materialization is bounded by
 * fraction × total ids. Probe cost ∝ the cap (bitmap early-stop) and both
 * verdict and section total are event-evicted caches, so it is paid once per
 * (user, section) between writes.
 */
const PROJECTS_DENSE_FRACTION = 0.05;
const PROJECTS_PROBE_FLOOR = 2000;
/**
 * BOTH verdict caches carry a TTL FLOOR as well as their save-event eviction
 * (PERF-09, copied from bare_count.ts). The eviction is exact for writes THIS
 * process sees, and blind to every other one: a sibling worker's save, an
 * importer, a diffusion job, a psql session. Without a floor a stale verdict —
 * "this user's matches are sparse", "this section holds 4 rows" — could be
 * served for the whole life of the process and quietly pick the wrong plan or
 * an undersized probe cap. `tmCountCacheTtlMs` is the same freshness backstop
 * the browse counts use; TTL 0 means EXACT (measure every call), the
 * parity-environment setting.
 */
type Timestamped<T> = { value: T; at: number };

/**
 * THE CACHE KEY of a scoped browse count — what makes two paints the same paint.
 *
 * BOTH halves are load-bearing, and the second one is the ACL. The rendered
 * WHERE carries `$1`-style PLACEHOLDERS, not values, so two principals with
 * different project grants render the SAME TEXT and differ only in what is
 * bound: a key built from the text alone would serve one curator's total to
 * another. Exported for its gate (list_count_budget_native).
 */
export function browseCountScopeSignature(whereAll: string[], boundValues: unknown[]): string {
	return `${whereAll.join(' AND ')} :: ${JSON.stringify(boundValues)}`;
}

/**
 * A stamped hit, or undefined when absent or past the floor.
 *
 * Exported for its gate (list_count_budget_native): the floor is a rule about
 * TIME, and the only way to assert it is to hand it a stamp.
 */
export function freshValue<T>(hit: Timestamped<T> | undefined): T | undefined {
	const ttl = config.ops.tmCountCacheTtlMs;
	if (ttl <= 0 || hit === undefined) return undefined;
	return Date.now() - hit.at < ttl ? hit.value : undefined;
}

const projectsDensityCache = createDataCache<string, Timestamped<boolean>>((cache, sectionTipo) => {
	if (sectionTipo === config.usersSectionTipo) {
		cache.clear();
		return;
	}
	for (const key of [...cache.keys()]) {
		if (key.endsWith(`|${sectionTipo}`)) cache.delete(key);
	}
});
const sectionTotalCache = createDataCache<string, Timestamped<number>>((cache, sectionTipo) => {
	cache.delete(sectionTipo);
});
// Schema property (data events never change an index definition) — keep entries.
const uniqueSectionKeyCache = createDataCache<string, boolean>(() => {});

/**
 * TRUE when the table carries a full (non-partial) UNIQUE index on exactly
 * (section_id, section_tipo) — the precondition that makes DISTINCT ON
 * (section_id) a no-op under a single-tipo predicate (the flattenOrder /
 * plainCount reasoning). Ordinary matrix tables have it; the versioned/derived
 * ones (matrix_time_machine, matrix_structurations, …) do NOT and must keep
 * the windowed shape. Probed once per table per process (schema is
 * boot-stable; an assets rebuild recreates the same keys).
 */
export async function tableHasUniqueSectionKey(table: string): Promise<boolean> {
	const cached = uniqueSectionKeyCache.get(table);
	if (cached !== undefined) return cached;
	const rows = (await sql.unsafe(
		`SELECT EXISTS (
			SELECT 1 FROM pg_index i
			JOIN pg_class t ON t.oid = i.indrelid
			WHERE t.relname = $1
			  AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
			  AND i.indnkeyatts = 2
			  AND ARRAY(
			    SELECT a.attname::text FROM pg_attribute a
			    WHERE a.attrelid = t.oid AND a.attnum = ANY (i.indkey::int2[])
			  ) @> ARRAY['section_id','section_tipo']
		) AS ok`,
		[table],
	)) as { ok: boolean }[];
	const ok = rows[0]?.ok === true;
	uniqueSectionKeyCache.set(table, ok);
	return ok;
}

/** Cheap per-section row total (index-only count, cached, event-evicted). */
async function sectionRowTotal(
	fromClause: string,
	alias: string,
	sectionTipo: string,
): Promise<number> {
	const cached = freshValue(sectionTotalCache.get(sectionTipo));
	if (cached !== undefined) return cached;
	const rows = (await sql.unsafe(
		`SELECT count(*) AS n FROM ${fromClause} WHERE ${alias}.section_tipo = $1::text`,
		[sectionTipo],
	)) as { n: number | string }[];
	const total = Number(rows[0]?.n ?? 0);
	sectionTotalCache.set(sectionTipo, { value: total, at: Date.now() });
	return total;
}

async function projectsFilterIsSparse(
	userId: number,
	sectionTipo: string,
	alias: string,
	fromClause: string,
	whereSql: string,
	boundParams: unknown[],
): Promise<boolean> {
	const cacheKey = `${userId}|${sectionTipo}`;
	const cached = freshValue(projectsDensityCache.get(cacheKey));
	if (cached !== undefined) return cached;
	const total = await sectionRowTotal(fromClause, alias, sectionTipo);
	const cap = Math.max(PROJECTS_PROBE_FLOOR, Math.ceil(total * PROJECTS_DENSE_FRACTION));
	const probeSql =
		`SELECT count(*) AS n FROM (SELECT 1 FROM ${fromClause}\nWHERE ${whereSql}\n` +
		`LIMIT ${cap}) density_probe`;
	const rows = (await sql.unsafe(probeSql, boundParams as (string | number | null)[])) as {
		n: number | string;
	}[];
	const sparse = Number(rows[0]?.n ?? 0) < cap;
	projectsDensityCache.set(cacheKey, { value: sparse, at: Date.now() });
	return sparse;
}

/**
 * Build the complete SQL for a sanitized SQO.
 * Covers: default listing, full_count, filter_by_locators, multi-section UNION,
 * and the per-record projects filter for non-admin principals.
 */
/**
 * Does THIS hop alias need the projects predicate?
 *
 * The same four conditions the MAIN alias applies, asked per hop — extracted so
 * the frontier scope (audit 2026-08-26, SEC-02) does not push buildSearchSql
 * past the complexity the ratchet froze for it. A global admin, an internal
 * search (no principal), an explicit server-side skip, and the tables the
 * engine declares globally visible are each exempt, exactly as on the main
 * alias; anything else is gated.
 */
async function hopNeedsProjectsFilter(
	principal: Principal | undefined,
	skipProjectsFilter: boolean,
	hopTable: string,
	hopSection: string,
): Promise<boolean> {
	if (principal === undefined || principal.isGlobalAdmin) return false;
	if (skipProjectsFilter) return false;
	// Owner-bound BEFORE the table exemption (the presets live in an exempt table).
	if (await sectionIsOwnerBound(hopSection)) return true;
	return !PROJECTS_FILTER_EXEMPT_TABLES.has(hopTable);
}

/**
 * Is the hidden root record (dd128/-1) out of this hop's or aggregate's reach
 * (SEC7-100)? Yes for its email, its name, any other field and every '!!' aggregate.
 * Not for its USERNAME read through a stored locator: every "who" and "created by"
 * column already shows it (root_user_hidden_tripwire), so a filter that could not
 * reach it answered "root did nothing", and its negation listed root's own rows
 * (RDA-190).
 */
function hidesRootUser(section: string, component: string | undefined): boolean {
	return section === config.usersSectionTipo && component !== USERNAME_COMPONENT;
}

/**
 * Is this section's record rule kept in a search made THROUGH A LINK (frontier_scope.ts
 * LinkReadFloor)? The projects containment is lifted there; two rules are not about
 * projects and stay: who may see a user, and the owner of a private preset. The dd478
 * record list is a separate clause and always applies.
 */
export async function linkSearchGates(sectionTipo: string): Promise<boolean> {
	return sectionTipo === config.usersSectionTipo || (await sectionIsOwnerBound(sectionTipo));
}

/**
 * The PATH ACL scope (SEC-02) handed to the conform stage.
 *
 * Built here rather than inline in buildSearchSql so that door keeps the
 * complexity the ratchet froze for it: the object carries two decision points
 * of its own (the optional-principal spread and the per-hop exemption), and
 * buildSearchSql is already the most branching function in the tree.
 */
function buildPathScope(
	principal: Principal | undefined,
	skipProjectsFilter: boolean,
	params: ParamsCollector,
	/** The SQO's own sections — the ROOT key binds each main row to its own (SEC-1). */
	mainSectionTipos: readonly string[],
	readFloor: ReadonlySet<string> | undefined,
): SqlFrontierScope {
	return {
		...(principal === undefined ? {} : { principal }),
		surface: 'search',
		door: 'search.path',
		mainSectionTipos,
		...(readFloor === undefined ? {} : { readFloor }),
		recordPredicate: async ({
			sectionTipo: hopSection,
			table: hopTable,
			alias: hopAlias,
			component,
			linkShown,
		}) => {
			const parts: string[] = [];
			if (hidesRootUser(hopSection, component)) parts.push(`${hopAlias}.section_id > 0`);
			// Projects are lifted PER HOP, and only where the caller of this predicate
			// proved the field read there is one a link shows (hop_scope.ts
			// linkShowsStep). Never for the whole search: a link floor frees the
			// searched rows, and an aggregate or any reader that names no shown
			// field keeps the projects rule.
			if (
				principal !== undefined &&
				(await hopNeedsProjectsFilter(principal, skipProjectsFilter, hopTable, hopSection)) &&
				(linkShown !== true || (await linkSearchGates(hopSection)))
			) {
				pushFragment(parts, await buildRecordAclFilter(hopSection, hopAlias, principal, params));
			}
			pushFragment(parts, await buildHopUserRecordsFilter(hopAlias, principal, params));
			return parts.join(' AND ');
		},
		projectsBind: async ({ sectionTipo: hopSection, table: hopTable }) =>
			(await hopNeedsProjectsFilter(principal, skipProjectsFilter, hopTable, hopSection)) &&
			!(await linkSearchGates(hopSection)),
	};
}

/**
 * One granted section's arm of {@link buildRowsInScopeSql}: a `scoped_rows`
 * row of this section whose record exists in the section's table under the
 * main alias's per-record conditions (see there for the arm-by-arm list).
 */
async function scopedRowsSectionDisjunct(
	sectionTipo: string,
	principal: Principal,
	params: ParamsCollector,
): Promise<string> {
	const alias = 'scope_record';
	assertValidTipo(sectionTipo, 'scope.section_tipo');
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_tipo', {
			message: `scoped existence: no resolvable matrix table for section '${sectionTipo}'`,
		});
	}
	assertSectionRecordTable(sectionTipo, table);
	const conditions = [
		`${alias}.section_tipo = scoped_rows.section_tipo`,
		`${alias}.section_id = scoped_rows.section_id`,
	];
	if (sectionTipo === config.usersSectionTipo) conditions.push(`${alias}.section_id > 0`);
	if (!principal.isGlobalAdmin && (await sectionNeedsRecordAcl(sectionTipo))) {
		pushFragment(conditions, await buildRecordAclFilter(sectionTipo, alias, principal, params));
	}
	pushFragment(
		conditions,
		await buildUserRecordsFilter([sectionTipo], alias, principal, params, false),
	);
	return `(scoped_rows.section_tipo = ${params.getPlaceholder(sectionTipo)}::text AND EXISTS (SELECT 1 FROM "${table}" ${alias} WHERE ${conditions.map((condition) => `(${condition})`).join(' AND ')}))`;
}

/**
 * THE PER-RECORD SCOPE OF A ROW SET, AS SQL (READ-4, D1 2026-10-21): the rows
 * of `rows` — a caller's SELECT yielding `(section_tipo, section_id, …)`,
 * already bound to its own `$1..$N` — that name a record THIS principal may
 * see, as a bound SELECT of the same columns (`scoped_rows.*`). The caller
 * counts it, windows it, or asks EXISTS of it; it never reads rows to filter
 * them in the application.
 *
 * The per-record half of the scope (record_scope.ts scopedRows decides the
 * section read grant first and passes only the GRANTED sections here) is the
 * WHERE a single-section, principal-scoped search ANDs onto its main alias
 * beyond the section_tipo guard, built from the SAME builders, arm for arm, so
 * it cannot answer one thing here and another in a list:
 *   - the Users root exclusion (`section_id > 0`, every caller — buildPlainSearchSql
 *     mainWhere);
 *   - the per-record ACL (buildRecordAclFilter: the projects filter, the owner
 *     rule of an owner-bound section) under the main alias's exemptions — a
 *     global admin and the projects-exempt tables (sectionNeedsRecordAcl);
 *     `skip_projects_filter` is server-only and this door never sets it;
 *   - the dd478 allow-list (buildUserRecordsFilter, single-section shape).
 * A row whose record does not exist in its section's table is not visible —
 * exactly as the list, whose FROM is that table. Equality with the per-hit
 * door (scopeInverseReferenceHits) is gated record by record
 * (client_page_doors_native).
 *
 * WHY SQL: the related search's count, page and past-the-page probe ask about
 * an owner set of unbounded length. Read into the application and filtered
 * there, the count cost an owner enumeration per request (the D1 finding) and
 * the page windowed the UNSCOPED sequence, so a reader's pages were short and
 * the paginator's walk never reached the total; asked here, all three are one
 * statement over the same scoped set (related_scope_equivalence_native).
 * No granted section ⇒ the empty set (`WHERE false`), never the unscoped rows.
 */
export async function buildRowsInScopeSql(
	rows: { sql: string; params: readonly unknown[] },
	grantedSectionTipos: readonly string[],
	principal: Principal,
): Promise<BuiltQuery> {
	const params = new ParamsCollector(rows.params.length + 1);
	const disjuncts: string[] = [];
	for (const sectionTipo of [...new Set(grantedSectionTipos)]) {
		disjuncts.push(await scopedRowsSectionDisjunct(sectionTipo, principal, params));
	}
	const where = disjuncts.length === 0 ? 'false' : disjuncts.join(' OR ');
	return {
		sql: `SELECT scoped_rows.* FROM (${rows.sql}) AS scoped_rows WHERE ${where}`,
		params: [...rows.params, ...params.toArray()],
	};
}

/**
 * `sqo.children_recursive` — the descendant-expanding search (PHP
 * search::search + search_children_recursive + generate_children_recursive_search,
 * core/search/class.search.php:445-711).
 *
 * A picker that hands the user a THESAURUS BRANCH means the branch's whole
 * subtree, not the branch node: the epigraphy autocomplete's glyph grid
 * (tool_numisdata_epigraphy) picks "Síl·labes" and must list every glyph under
 * it. Without this the search answers with the single picked node — a grid with
 * one empty cell, which is how the missing port surfaced.
 *
 * Two passes, exactly as PHP:
 *  1. the SAME sqo with `children_recursive:false` and NO pagination — the
 *     parent roots (pagination applies to the expanded set, never to the roots).
 *  2. every descendant of every root (getChildrenRecursive), then a rebuilt SQO
 *     whose filter is `fixed_children_filter`, run WITHIN the parents+children
 *     (SearchOptions.withinRecords), with `filter_by_locators` dropped (the roots
 *     are already resolved) so the locator pin cannot re-narrow the result back
 *     to the roots.
 *
 * THE SET IS ADDRESSED BY (section_tipo, section_id) (RDA-590). The walk crosses
 * sections (one thesaurus under another's term); PHP pooled the bare ids into one
 * section_id filter, so descendant B/33 selected the unrelated A/33 of a search
 * over A — in the list, its count, the multi-delete and the propagate alike. A
 * descendant outside the searched sections now selects nothing.
 *
 * WIRE: WC-2026-09-01-children-recursive-search — two deliberate divergences
 * from PHP, both in the caller's favour —
 * (a) the no-descendants case keeps the caller's limit/offset instead of
 * returning PHP's unbounded parents result, and (b) `full_count` is preserved
 * instead of forced false, so the count path counts the expanded set through
 * the normal assembler rather than PHP's out-of-band `sqo->total`.
 */
/** The roots of a descendant-expanding search: the SAME query, unpaginated. */
async function searchChildrenRecursiveRoots(
	base: Record<string, unknown>,
	options: SearchOptions,
): Promise<{ section_id: number; section_tipo: string }[]> {
	const rootsSqo = {
		...base,
		children_recursive: false,
		limit: 'all',
		offset: 0,
		full_count: false,
	} as unknown as Sqo;
	// The roots pass runs the caller's WHOLE filter (leaf included), so it goes
	// through the one executor like every other search statement.
	return await runSearch<{ section_id: number; section_tipo: string }>(
		await buildSearchSql(rootsSqo, { ...options, idsOnly: true }),
	);
}

/**
 * Every descendant of every root, deduplicated by locator. The walk is the
 * SHARED-visited batch (PHP search_children_recursive :604 calls
 * get_children_recursive_batch, never the by-value get_children_recursive):
 * the root set here comes straight from an unpaginated client search, so a node
 * reachable from several roots — or from several parents, which a Dédalo
 * polyhierarchy allows — must be expanded once per request, not once per path.
 */
async function collectRecursiveDescendants(
	roots: readonly { section_id: number; section_tipo: string }[],
): Promise<Map<string, { section_id: number; section_tipo: string }>> {
	const { getChildrenRecursiveBatch } = await import('../relations/children.ts');
	const byLocator = new Map<string, { section_id: number; section_tipo: string }>();
	for (const child of await getChildrenRecursiveBatch(roots)) {
		const id = Number(child.section_id);
		if (Number.isInteger(id)) {
			byLocator.set(`${child.section_tipo}_${id}`, {
				section_id: id,
				section_tipo: child.section_tipo,
			});
		}
	}
	return byLocator;
}

/** `fixed_children_filter` (a node or a bare leaf) as the filter of the expanded search. */
function fixedChildrenNode(clause: unknown): Sqo['filter'] {
	return clause === undefined || clause === null ? undefined : { $and: [clause as SqoFilterNode] };
}

async function buildChildrenRecursiveSql(
	sqo: Sqo,
	options: SearchOptions,
): Promise<SearchStatement> {
	const base = sqo as unknown as Record<string, unknown>;
	const roots = await searchChildrenRecursiveRoots(base, options);
	const byLocator = await collectRecursiveDescendants(roots);

	// No descendants: the roots ARE the answer — run the plain search so the
	// caller's own limit/offset and full_count still apply. With a fixed clause the
	// roots answer to it as they do beside descendants (RDA-1387): the combined search.
	if (byLocator.size === 0 && fixedChildrenNode(base.fixed_children_filter) === undefined) {
		return await buildSearchSql({ ...base, children_recursive: false } as unknown as Sqo, options);
	}

	// Descendants first, then the roots (PHP's [...children, ...parents] merge).
	for (const root of roots) {
		byLocator.set(`${root.section_tipo}_${root.section_id}`, root);
	}
	const { filter_by_locators: _droppedLocators, ...withoutLocators } = sqo;
	const notRecursive = { children_recursive: false };
	const combinedSqo: Sqo = {
		...withoutLocators,
		...notRecursive,
		filter: fixedChildrenNode(base.fixed_children_filter),
	};

	return await buildSearchSql(combinedSqo, {
		...options,
		withinRecords: [...byLocator.values()],
	});
}

/**
 * Build the search statement of `sqo` — an opaque {@link SearchStatement}: it
 * runs only through search/search_statement.ts (runSearch / wrapSearch /
 * searchCursorSource), which bounds it when a `referenced_by` leaf rendered
 * into it (the chokepoint; test/unit/search_statement_chokepoint_tripwire.test.ts).
 */
export async function buildSearchSql(
	sqo: Sqo,
	options: SearchOptions = {},
): Promise<SearchStatement> {
	// WHICH search, separately from HOW it is assembled (PHP search::search's
	// dedicated children_recursive path, taken before parse_sql_query): the
	// descendant-expanding search is a PRE-PASS that re-enters this same door
	// with a rewritten SQO.
	return (sqo as unknown as { children_recursive?: unknown }).children_recursive === true
		? await buildChildrenRecursiveSql(sqo, options)
		: await buildPlainSearchSql(sqo, options);
}

/**
 * ONE ROW PER RECORD IDENTITY (WC-2026-09-24-multi-section-search-identity-dedup):
 * the leading SELECT column, the full_count expression and the default inner
 * ORDER BY of a search, all decided from one place so they cannot drift.
 *
 * Record identity is (section_tipo, section_id), never section_id alone. A
 * filter join chain fans a record into one row per stored locator. A single-section
 * search folds that with DISTINCT ON (section_id), because the tipo is pinned.
 * A multi-section search folds it on the FULL identity: two sections in one
 * table may legitimately share an id, which is why PHP (:397-401) forced
 * remove_distinct there, and then served the fan-out as duplicate rows.
 * Without joins a matrix table already yields one row per identity, so no
 * DISTINCT is paid there. The ORDER BY must lead with the DISTINCT ON keys:
 * section_id stays the page order's primary key, and section_tipo only breaks ties.
 *
 * The count: UNIQUE (section_id, section_tipo) + a single section_tipo
 * predicate makes section_id unique across the scanned rows unless a join
 * chain multiplies them, so count(*) (a parallel index-only scan on the big
 * tables) is exact there. Multi-section counts IDENTITIES: PHP's
 * count(DISTINCT section_id) merged records that merely share an id, so the
 * total disagreed with the rows served.
 */
function identityShape(
	alias: string,
	multiSection: boolean,
	hasJoins: boolean,
	/** A shape where section_id is already unique (flattened) or the caller opted out. */
	skipSectionIdDistinct: boolean,
): { firstColumn: string; countColumn: string; orderDefault: string[] } {
	if (multiSection) {
		return hasJoins
			? {
					firstColumn: `DISTINCT ON (${alias}.section_id, ${alias}.section_tipo) ${alias}.section_id`,
					countColumn: `count(DISTINCT (${alias}.section_tipo, ${alias}.section_id)) as full_count`,
					orderDefault: [`${alias}.section_id ASC`, `${alias}.section_tipo ASC`],
				}
			: {
					firstColumn: `${alias}.section_id`,
					countColumn: `count(DISTINCT (${alias}.section_tipo, ${alias}.section_id)) as full_count`,
					// TOTAL (RCY-155): sections sharing a table share ids (every
					// hierarchy starts at 1) — section_id alone let LIMIT/OFFSET pages
					// repeat one record and skip another.
					orderDefault: [`${alias}.section_id ASC`, `${alias}.section_tipo ASC`],
				};
	}
	return {
		firstColumn: skipSectionIdDistinct
			? `${alias}.section_id`
			: `DISTINCT ON (${alias}.section_id) ${alias}.section_id`,
		countColumn: hasJoins
			? `count(DISTINCT ${alias}.section_id) as full_count`
			: 'count(*) as full_count',
		orderDefault: [`${alias}.section_id ASC`],
	};
}

/** What the cached browse total needs from the assembler's state. */
interface BrowseCountScope {
	matrixTable: string;
	sectionTipo: string;
	whereAll: string[];
	nonAclWhereParts: number;
	joins: number;
	multiSection: boolean;
	/** The full_count query: same countColumn, FROM and WHERE as the paint. */
	countSql: string;
}

const OPPOSITE_DIR = { ASC: 'DESC', DESC: 'ASC' } as const;

/**
 * THE CACHED BROWSE TOTAL — or null when this paint's total is not cacheable.
 *
 * Cacheable = no joins, one section, and `whereParts` holding NOTHING that is
 * not the caller's own ACL (`nonAclWhereParts === 0`): the bare browse AND the
 * non-admin's projects/filter_records browse (PERF-10). A client filter or a
 * locator list makes the total request-specific: null.
 *
 * ONE door for both consumers — the full_count paint and the deep-page ORDER
 * FLIP — so they share ONE key (browseCountScopeSignature: rendered WHERE +
 * bound values, e.g. the principal's project ids, so no principal reads
 * another's total) and the paginator's paint warms the flip. The query is the
 * assembler's own count, never re-derived as `count(*) WHERE section_tipo`:
 * `mainWhere` may carry more than the tipo pin (the users section's root-record
 * exclusion), and a re-derived count would silently drop it.
 *
 * Stale exposure is the displayed total's own (event eviction + the freshValue
 * TTL floor): a flip over a total off by k shifts a far-half page by k rows.
 */
async function cachedBrowseTotal(
	scope: BrowseCountScope,
	boundValues: unknown[],
): Promise<number | null> {
	if (scope.joins > 0 || scope.multiSection || scope.nonAclWhereParts > 0) return null;
	return scopedBrowseCount(
		scope.matrixTable,
		scope.sectionTipo,
		browseCountScopeSignature(scope.whereAll, boundValues),
		scope.countSql,
		boundValues,
	);
}

/**
 * ORDER FLIP arithmetic over a UNIQUE key: a far-half page is the same rows
 * read from the other end with a small offset. `total` null → no flip.
 */
function flipDeepPage(
	total: number | null,
	offset: number,
	limit: number,
): { flip: boolean; offset: number; limit: number } {
	const oppositeOffset = total === null ? offset : total - offset - limit;
	if (total === null || total <= offset || oppositeOffset >= offset) {
		return { flip: false, offset, limit };
	}
	return {
		flip: true,
		offset: Math.max(0, oppositeOffset), // last partial page skips 0 from the end
		limit: Math.min(limit, total - offset), // last partial page: < LIMIT rows
	};
}

/**
 * The table a section's ontology names must be a v7 RECORD table. One that is not
 * (rsc370 → the v6 `matrix_structurations`, never migrated, absent from every v7
 * database) is a DEFINITION defect the install must correct — `ontology.invalid_node`,
 * never `internal.invariant` (an engine bug) — so the section answers the "ontology
 * definition is unusable" page instead of a crash. assertMatrixTable stays as the
 * identifier gate (defense in depth).
 */
function assertSectionRecordTable(sectionTipo: string, table: string): void {
	if (!isMatrixTable(table)) {
		throw new DedaloError('ontology.invalid_node', {
			message: `section '${sectionTipo}' stores its records in '${table}', which is not a record table in this version — the ontology must retire or repoint the section`,
			coordinates: { tipo: sectionTipo, table },
		});
	}
	assertMatrixTable(table);
}

/**
 * WHERE a search reads — its sections, their tables and its main alias —
 * resolved ONCE for both consumers of the WHERE composition (the plain search
 * and the scoped row set).
 */
interface SearchTarget {
	sectionTipos: string[];
	multiSection: boolean;
	mainSectionTipo: string;
	alias: string;
	/** Resolvable tables, first = main; all of them are UNION branches. */
	tables: string[];
	matrixTable: string;
}

/**
 * Resolve the target of an SQO: gated section tipos, the main alias (`mix`
 * for several sections, the trimmed tipo for one — or the caller's own alias,
 * which the scoped row set passes so an embedded subquery never reuses the
 * outer statement's alias), and the matrix tables (first resolvable = main).
 * Each ontology-resolved table name is interpolated into FROM/JOIN, so it is
 * re-asserted against the same allowlist the write layer uses (L2 —
 * defense-in-depth: identical discipline across read and write paths).
 */
async function resolveSearchTarget(sqo: Sqo, aliasOverride?: string): Promise<SearchTarget> {
	const sectionTipos = getSectionTipos(sqo).map((tipo) =>
		assertValidTipo(tipo, 'sqo.section_tipo'),
	);
	const multiSection = sectionTipos.length > 1;
	const mainSectionTipo = sectionTipos[0] as string;
	const alias =
		aliasOverride ?? (multiSection ? 'mix' : (trimTipo(mainSectionTipo) ?? mainSectionTipo));
	const tables = await resolveSectionTables(sectionTipos);
	const matrixTable = tables[0];
	if (matrixTable === undefined) {
		throw new DedaloError('request.invalid_tipo', {
			message: 'search assembler: no resolvable matrix table for the SQO section_tipo',
		});
	}
	return { sectionTipos, multiSection, mainSectionTipo, alias, tables, matrixTable };
}

/** The distinct record tables of the sections, in first-seen order (each asserted). */
async function resolveSectionTables(sectionTipos: readonly string[]): Promise<string[]> {
	const tables: string[] = [];
	for (const tipo of sectionTipos) {
		const table = await getMatrixTableFromTipo(tipo);
		if (table !== null && !tables.includes(table)) {
			assertSectionRecordTable(tipo, table);
			tables.push(table);
		}
	}
	return tables;
}

/** Who asks, and how deep inside `referenced_by` row sets the WHERE sits. */
interface WhereOptions {
	principal?: Principal;
	readFloor?: ReadonlySet<string>;
	/** SearchOptions.includeRootUser — main searches only. */
	includeRootUser?: boolean;
	/** SearchOptions.recordIntent — main searches only (a nested row set reads). */
	recordIntent?: RecordIntent;
	/** SearchOptions.withinRecords — main searches only. */
	withinRecords?: readonly RecordAddress[];
	/** Enclosing `referenced_by` leaves (0 = a main search). */
	depth: number;
}

/**
 * THE ONE WHERE COMPOSITION of a search (shared by buildPlainSearchSql and
 * buildScopedRowSetSql, so the row set a `referenced_by` leaf embeds can never
 * answer differently from the list of the same SQO):
 *   mainWhere  — the section pin, the Users root exclusion;
 *   whereParts — in a FIXED order: [the client filter tree], [the per-record
 *                ACL], [the dd478 allow-list], [filter_by_locators], [the
 *                expanded record set, withinRecords]. Asked PER TABLE ({@link composeFilterWhere}): the filter tree alone may
 *                render differently on two tables of one search.
 * `nonAclWhereParts` counts the parts that are NOT the caller's ACL (PERF-10).
 * Every value binds through `params` — positional for a statement, NAMED
 * (NamedTokenCollector) for an embeddable fragment.
 */
async function composeSearchWhere(
	sqo: Sqo,
	target: SearchTarget,
	options: WhereOptions,
	params: ParamsCollector,
): Promise<{
	mainWhere: string[];
	wherePartsOf: (table: string) => string[];
	nonAclWhereParts: number;
	projectsFilterActive: boolean;
}> {
	// A WHERE composed FOR a principal carries the one record-scope predicate
	// (projects + record ACL): the request's scope ledger records that it ran.
	if (options.principal !== undefined) noteScopeConsulted();
	const mainWhere = composeMainWhere(target, params, options.includeRootUser === true);
	const filterByTable = await composeFilterWhere(sqo, target, options, params);
	const filterSql = filterByTable.get(target.matrixTable) ?? '';
	const whereParts: string[] = [];
	const projectsFilter = await composeRecordAclWhere(
		sqo,
		target,
		options.principal,
		params,
		options.recordIntent ?? 'read',
		isLinkFloor(options.readFloor),
	);
	pushFragment(whereParts, projectsFilter);
	// --- filter_records (row-level ACL by id, PHP build_filter_by_user_records)
	// The caller's own component_filter_records datum (dd478), ANDed on top of
	// everything above: the projects filter says which records the user's
	// projects reach, this one names the individual records inside a section.
	// Applies to global admins too — PHP's clause has no admin arm, and an
	// admin with no allow-list (the normal case) is unaffected either way.
	// Skipped for internal searches (no principal), like the projects filter.
	pushFragment(
		whereParts,
		await buildUserRecordsFilter(
			target.sectionTipos,
			target.alias,
			options.principal,
			params,
			target.multiSection,
		),
	);
	const locatorSql = composeLocatorWhere(sqo, target.alias, params);
	pushFragment(whereParts, locatorSql);
	const recordSetSql = composeRecordSetWhere(options.withinRecords, target.alias, params);
	pushFragment(whereParts, recordSetSql);
	return {
		mainWhere,
		wherePartsOf: (table) => {
			const parts: string[] = [];
			pushFragment(parts, filterByTable.get(table) ?? '');
			return [...parts, ...whereParts];
		},
		nonAclWhereParts: [filterSql, locatorSql, recordSetSql].filter((part) => part !== '').length,
		projectsFilterActive: projectsFilter !== '',
	};
}

/**
 * Bind a branch's own table into the shallow leaves that read it
 * (BRANCH_TABLE_TOKEN, builders/types.ts): a multi-table UNION renders the
 * filter ONCE, and every branch must aggregate / scan ITS table — the main
 * FROM swap alone left later branches' '!!' and children leaves reading the
 * first table, so their rows could never match (RCX-278).
 */
function bindBranchTable(sql: string, table: string): string {
	return sql.replaceAll(BRANCH_TABLE_TOKEN, table);
}

/** The section pin + the Users root exclusion. */
function composeMainWhere(
	target: SearchTarget,
	params: ParamsCollector,
	includeRootUser: boolean,
): string[] {
	const { alias, sectionTipos, mainSectionTipo } = target;
	// --- WHERE: main (section_tipo) ---------------------------------------
	const mainWhere: string[] = [];
	if (target.multiSection) {
		const placeholders = sectionTipos.map((tipo) => params.getPlaceholder(tipo));
		mainWhere.push(`(${alias}.section_tipo IN (${placeholders.join(',')}))`);
	} else {
		mainWhere.push(`(${alias}.section_tipo = ${params.getPlaceholder(mainSectionTipo)}::text)`);
	}

	// --- WHERE: hide the root user record (PHP search::build_main_where,
	// core/search/trait.where.php:100-103): when the MAIN section is Users,
	// exclude the root record (section_id -1) for EVERY caller incl. admins.
	// Covers rows, full_count, UNION branches, typeahead, filter_by_locators
	// pins and isRecordInScope — they all AND through whereAll. PHP's
	// include_negative escape hatch is server-only: the one path that
	// legitimately includes -1 (the select-family option list, getDatalist) asks
	// for it through SearchOptions.includeRootUser.
	if (!includeRootUser) pushRootUserExclusion(mainWhere, target, params);
	return mainWhere;
}

/**
 * The root-user exclusion of {@link composeMainWhere}, wherever the Users
 * section is among the searched ones (RCX-279): a single-section search keeps
 * the plain `section_id > 0`; a multi-section one excludes Users' non-positive
 * ids only (`NOT (tipo = users AND id <= 0)`), so a listing naming Users
 * second no longer hands the root record to a global admin.
 */
function pushRootUserExclusion(
	mainWhere: string[],
	target: SearchTarget,
	params: ParamsCollector,
): void {
	const { alias, sectionTipos, mainSectionTipo } = target;
	if (!target.multiSection) {
		if (mainSectionTipo === config.usersSectionTipo) mainWhere.push(`${alias}.section_id > 0`);
		return;
	}
	if (!sectionTipos.includes(config.usersSectionTipo)) return;
	const users = params.getPlaceholder(config.usersSectionTipo);
	mainWhere.push(`NOT (${alias}.section_tipo = ${users}::text AND ${alias}.section_id <= 0)`);
}

/**
 * The searched tables grouped by what a filter leaf reads on them
 * (search_store.ts leafReadClassOf), first-seen order. One table asks nothing.
 */
async function tablesByReadClass(tables: readonly string[]): Promise<string[][]> {
	if (tables.length < 2) return [[...tables]];
	const classes = new Map<string, string[]>();
	for (const table of tables) {
		const readClass = await leafReadClassOf(table);
		classes.set(readClass, [...(classes.get(readClass) ?? []), table]);
	}
	return [...classes.values()];
}

/**
 * The client filter tree → one WHERE fragment per searched table ('' when it
 * renders nothing).
 *
 * PER TABLE (RDA-159): a leaf reads a table's own shape — the search stores its
 * triggers feed, the `timestamp` column of the logs. Rendered once, for the first
 * table, the other branches of a multi-section UNION were read with that table's
 * shape: a text search beside Activity found none of its records, a relation
 * search answered without the index check. Tables that read alike share one
 * render, so the usual search builds the filter once.
 *
 * THE PATH ACL (SEC-02): every JOIN alias a multi-hop filter path opens is a
 * read of another section's records, and until 2026-08-28 the ACL was emitted
 * against the MAIN alias only — so a listing the caller IS allowed to run could
 * carry a predicate over a record they are NOT allowed to see, and the row's
 * presence answered a question about it (a prefix oracle). The path scope hands
 * the conform stage the SAME builders the main alias uses. Its exemptions are
 * the main alias's, arm for arm (absent principal, global admin, the
 * server-only `skip_projects_filter`, PROJECTS_FILTER_EXEMPT_TABLES); the dd478
 * allow-list applies to admins too.
 *
 * Deep paths → semi-joins over the related records (deep_path.ts): the filter
 * never adds a join to the main FROM. The hop ACL of a FILTER chain binds
 * through named tokens: a leaf that renders nothing (refused, inert) must leave
 * no orphan `$N` behind.
 */
async function composeFilterWhere(
	sqo: Sqo,
	target: SearchTarget,
	options: WhereOptions,
	params: ParamsCollector,
): Promise<Map<string, string>> {
	const rendered = new Map<string, string>();
	if (sqo.filter === undefined || sqo.filter === null) return rendered;
	for (const tables of await tablesByReadClass(target.tables)) {
		const filterSql = await renderFilterFor(sqo, target, tables, options, params);
		for (const table of tables) rendered.set(table, filterSql);
	}
	return rendered;
}

/** The filter tree rendered for `tables`, which all read alike ({@link composeFilterWhere}). */
async function renderFilterFor(
	sqo: Sqo,
	target: SearchTarget,
	tables: readonly string[],
	options: WhereOptions,
	params: ParamsCollector,
): Promise<string> {
	const filterAcl = new NamedTokenCollector(
		`${HOP_ACL_TOKEN_PREFIX}${hopAclDepthTag(options.depth)}`,
	);
	const filterScope = buildPathScope(
		options.principal,
		sqo.skip_projects_filter === true,
		filterAcl,
		target.sectionTipos,
		options.readFloor,
	);
	const conformed = await planDeepFilters(
		await conformFilter(
			sqo.filter as Record<string, unknown>,
			target.alias,
			tables[0] as string,
			filterScope,
			options.depth,
		),
		tables,
		filterAcl.tokenValues,
	);
	return parseConformedFilter(conformed, params);
}

/**
 * The hop-ACL token tag of a WHERE nested `depth` row sets deep: '' for a main
 * search (byte-identical `_ACL1_` tokens), `r<depth>n` inside a row set, so a
 * nested chain's tokens can never collide with an enclosing one's.
 */
function hopAclDepthTag(depth: number): string {
	return depth === 0 ? '' : `r${depth}n`;
}

/**
 * The per-record ACL (projects filter, §7.4 / the owner rule) — non-admins
 * only; '' when nothing gates. Skipped for global admins and internal searches
 * (no principal), and when server-only flag skip_projects_filter is set
 * (already stripped from client SQOs by sanitizeClientSqo, so only trusted
 * code can set it). Multi-section (covered 2026-07-09, replacing the Phase 5c
 * fail-closed throw): per-section predicates — see
 * buildMultiSectionProjectsFilter.
 */
async function composeRecordAclWhere(
	sqo: Sqo,
	target: SearchTarget,
	principal: Principal | undefined,
	params: ParamsCollector,
	intent: RecordIntent,
	throughLink: boolean,
): Promise<string> {
	if (principal === undefined || principal.isGlobalAdmin || sqo.skip_projects_filter === true) {
		return '';
	}
	const gateableSections = await gateableSectionsOf(target.sectionTipos, throughLink);
	if (gateableSections.length === 0) return '';
	return target.multiSection
		? await buildMultiSectionProjectsFilter(
				target.sectionTipos,
				gateableSections,
				target.alias,
				principal,
				params,
				intent,
			)
		: await buildRecordAclFilter(target.mainSectionTipo, target.alias, principal, params, intent);
}

/**
 * The sections the per-record ACL gates. PHP auto-exemption
 * (search::$ar_tables_skip_projects): shared vocabulary/infrastructure tables
 * never carry project locators. Applies per SECTION so a mixed UNION only gates
 * the gateable branches — and an OWNER-BOUND section (dd655) is gated whatever
 * table it lives in. `throughLink`: a link search keeps only {@link linkSearchGates}.
 */
async function gateableSectionsOf(
	sectionTipos: readonly string[],
	throughLink: boolean,
): Promise<string[]> {
	const gateableSections: string[] = [];
	for (const sectionTipo of sectionTipos) {
		if (throughLink && !(await linkSearchGates(sectionTipo))) continue;
		if (await sectionNeedsRecordAcl(sectionTipo)) gateableSections.push(sectionTipo);
	}
	return gateableSections;
}

/**
 * The pins are OR-ed, for every caller (RDA-231): the client schema refuses any other
 * join, and a server-built 'AND' is refused here instead of answered as OR.
 */
function assertLocatorsAreOred(sqo: Sqo): void {
	const op: unknown = sqo.filter_by_locators_op;
	if (op === undefined || op === null || op === 'OR') return;
	throw new DedaloError('search.invalid_sqo', {
		message: `search assembler: filter_by_locators_op ${JSON.stringify(op)} is not applied to a record search`,
		publicMessage: "filter_by_locators accepts only the 'OR' join",
	});
}

/**
 * filter_by_locators (dedicated shape, PHP :1382) → one OR'd clause ('' when none).
 *
 * The section_tipo placeholders are memoed HERE, per value: every use is the
 * same `<alias>.section_tipo=$n` typing context, so sharing is safe inside this
 * one fragment (params.ts header) — and it keeps the bind count at
 * locators + tipos, not 2 × locators, for long internal pin lists.
 */
function composeLocatorWhere(sqo: Sqo, alias: string, params: ParamsCollector): string {
	if (!Array.isArray(sqo.filter_by_locators) || sqo.filter_by_locators.length === 0) return '';
	assertLocatorsAreOred(sqo);
	const tipoPlaceholders = new Map<string, string>();
	const tipoPlaceholder = (tipo: string): string => {
		let placeholder = tipoPlaceholders.get(tipo);
		if (placeholder === undefined) {
			placeholder = params.getPlaceholder(tipo);
			tipoPlaceholders.set(tipo, placeholder);
		}
		return placeholder;
	};
	const locatorClauses = sqo.filter_by_locators.map((locator) => {
		// int4 law (RCX-277, int4_id.ts): a pin no int4 section_id can hold (or no
		// integer at all) names no row — FALSE, never bound (it 22003'd the
		// search, and the pin stuck in the session SQO: every list load 500'd).
		const sectionId = Number(locator.section_id);
		if (!fitsInt4Id(sectionId)) return '( FALSE )';
		const fields: string[] = [];
		fields.push(`${alias}.section_id=${params.getPlaceholder(sectionId)}`);
		fields.push(
			`${alias}.section_tipo=${tipoPlaceholder(assertValidTipo(locator.section_tipo, 'filter_by_locators'))}`,
		);
		return `( ${fields.join(' AND ')} )`;
	});
	return `(${locatorClauses.join(' OR ')})`;
}

/**
 * {@link SearchOptions.withinRecords} → one arm per SECTION, its ids bound as ONE
 * array ('' when the option is absent). Never a pooled id list: an id names a
 * record only together with its section (RDA-590). The array keeps a subtree of
 * thousands at two binds per section (MAX_STATEMENT_PARAMS).
 */
function composeRecordSetWhere(
	records: readonly RecordAddress[] | undefined,
	alias: string,
	params: ParamsCollector,
): string {
	if (records === undefined) return '';
	const idsBySection = new Map<string, number[]>();
	for (const { section_tipo, section_id } of records) {
		if (!fitsInt4Id(section_id)) continue; // int4 law: names no row (int4_id.ts)
		const ids = idsBySection.get(section_tipo);
		if (ids === undefined) idsBySection.set(section_tipo, [section_id]);
		else ids.push(section_id);
	}
	const arms = [...idsBySection].map(
		([sectionTipo, ids]) =>
			`(${alias}.section_tipo = ${params.getPlaceholder(sectionTipo)}::text AND ` +
			`${alias}.section_id = ANY(${params.getPlaceholder(`{${ids.join(',')}}`)}::integer[]))`,
	);
	return arms.length === 0 ? '(FALSE)' : `(${arms.join(' OR ')})`;
}

/**
 * Every WHERE part as ONE conjunct: parenthesized here, the single place all
 * WHERE parts meet, so no part's own OR can bind across its neighbours. A bare
 * root `$or` filter used to render `pin AND A OR B AND acl` = `(pin AND A) OR
 * (B AND acl)` — branch A escaped the record ACL, branch B the section pin
 * (WC-2026-09-29-search-where-parts-parenthesized).
 */
function conjunctsOf(mainWhere: readonly string[], whereParts: readonly string[]): string[] {
	return [...mainWhere, ...whereParts].filter((part) => part !== '').map((part) => `(${part})`);
}

/** A scoped row set, ready to embed: its SQL and the named tokens it references. */
export interface ScopedRowSet {
	/** `SELECT <alias>.section_tipo, <alias>.section_id FROM … WHERE …` (UNION ALL per table). */
	sql: string;
	/** The named tokens `sql` references → their values (never `$N`). */
	tokenValues: Record<string, unknown>;
}

/**
 * THE SCOPED ROW SET of an SQO (WC-2026-10-30-search-referenced-by-leaf): the
 * identities `(section_tipo, section_id)` of EVERY record the SQO matches for
 * this principal — the same WHERE as its list ({@link composeSearchWhere}: the
 * section pin, the root exclusion, the conformed + deep-planned filter, the
 * projects/owner ACL, the dd478 allow-list, filter_by_locators), with NO
 * ORDER, LIMIT, OFFSET, `;` and none of the window / late-lookup / CTE
 * wrappers: the found set by definition. Values ride as NAMED tokens
 * (`tokens`, a NamedTokenCollector the caller owns), so the fragment embeds in
 * any outer statement without renumbering `$n`; the outer resolver binds them.
 *
 * `alias` must differ from the enclosing statement's aliases (the caller owns
 * that namespace: the referenced_by builder uses `rs<depth>`); `depth` is the
 * number of enclosing `referenced_by` leaves, threaded into conform so a
 * nested leaf is bounded (MAX_REFERENCED_BY_DEPTH).
 *
 * `withRelation` also projects each row's OWN stored `relation` column (the
 * referenced_by builder expands the source rows' locators from it — the
 * original data, never the derived matrix_relation_index). Every record table
 * of the allowlist carries it; the column is read off the row the WHERE
 * already selected, so no second lookup by identity is needed.
 */
export async function buildScopedRowSetSql(
	sqo: Sqo,
	options: {
		principal?: Principal;
		tokens: NamedTokenCollector;
		alias: string;
		depth: number;
		withRelation?: boolean;
	},
): Promise<ScopedRowSet> {
	const target = await resolveSearchTarget(sqo, options.alias);
	const { mainWhere, wherePartsOf } = await composeSearchWhere(
		sqo,
		target,
		{
			...(options.principal === undefined ? {} : { principal: options.principal }),
			depth: options.depth,
		},
		options.tokens,
	);
	const alias = target.alias;
	const columns =
		options.withRelation === true
			? `${alias}.section_tipo, ${alias}.section_id, ${alias}.relation`
			: `${alias}.section_tipo, ${alias}.section_id`;
	const branch = (table: string) =>
		bindBranchTable(
			`SELECT ${columns} FROM ${table} AS ${alias} WHERE ${conjunctsOf(mainWhere, wherePartsOf(table)).join(' AND ')}`,
			table,
		);
	return {
		sql: target.tables.map(branch).join(' UNION ALL '),
		tokenValues: options.tokens.tokenValues,
	};
}

/**
 * The SQO→SQL assembler proper: one section (or a UNION of them), no pre-pass.
 * The statement's `carriesReferencedBy` is what its collector recorded while
 * rendering (ParamsCollector.carriesReferencedBy).
 */
async function buildPlainSearchSql(sqo: Sqo, options: SearchOptions): Promise<SearchStatement> {
	const params = new ParamsCollector();
	const built = await assemblePlainSearch(sqo, options, params);
	// A principal-attached build IS the record-scope predicate (composeSearchWhere
	// notes it in the request's scope ledger; runSearch admits its rows).
	return createSearchStatement(
		built.sql,
		built.params,
		params.carriesReferencedBy,
		options.principal !== undefined,
	);
}

/** The WHERE options of a statement's own (root) level. */
function rootWhereOptions(options: SearchOptions): WhereOptions {
	return {
		...(options.principal === undefined ? {} : { principal: options.principal }),
		...(options.readFloor === undefined ? {} : { readFloor: options.readFloor }),
		includeRootUser: options.includeRootUser === true,
		recordIntent: options.recordIntent,
		withinRecords: options.withinRecords,
		depth: 0,
	};
}

/** The body of {@link buildPlainSearchSql}, rendering into `params`. */
async function assemblePlainSearch(
	sqo: Sqo,
	options: SearchOptions,
	params: ParamsCollector,
): Promise<BuiltQuery> {
	const target = await resolveSearchTarget(sqo);
	const { sectionTipos, multiSection, mainSectionTipo, alias, tables, matrixTable } = target;
	const principal = options.principal;
	const { mainWhere, wherePartsOf, nonAclWhereParts, projectsFilterActive } =
		await composeSearchWhere(sqo, target, rootWhereOptions(options), params);
	// The ORDER paths' ACL scope (SEC-02): the same builders as the filter's,
	// minted as named tokens and bound only for a join that is emitted (RCZ-109).
	const orderAcl = new NamedTokenCollector(ORDER_HOP_ACL_TOKEN_PREFIX);
	const pathScope = buildPathScope(
		principal,
		sqo.skip_projects_filter === true,
		orderAcl,
		sectionTipos,
		options.readFloor,
	);
	const joinFragments = new Map<string, string>();

	// --- ORDER ---------------------------------------------------------------
	const selectExtra: string[] = [];
	let orderClauses = await buildOrderClauses(
		sqo,
		alias,
		selectExtra,
		joinFragments,
		pathScope,
		matrixTable,
		{ orderAcl, params, callerIndependent: options.callerIndependentOrder },
	);

	// Flatten the explicit-order shape when DISTINCT ON is provably a no-op:
	// single-section + no join fragments + the table's UNIQUE (section_id,
	// section_tipo) key (probed — matrix_time_machine/matrix_structurations
	// lack it and keep the windowed shape) + the single section_tipo predicate
	// make section_id unique across the scanned rows. The PHP windowed wrapper
	// `SELECT * FROM (DISTINCT ON … ORDER BY section_id) ORDER BY <sort> LIMIT n`
	// then only forces Postgres to materialize EVERY row before the LIMIT can
	// apply (measured on a 33M-row matrix_activity: ~10 s for a section_id sort
	// vs 1 ms flattened; minutes for a jsonb component sort). Same rows, same
	// order, same columns — ORDER BY + LIMIT are applied inline instead.
	// (A multi-hop ORDER path adds its join chain to joinFragments, so it is
	// excluded here automatically.)
	const flattenable =
		!multiSection && joinFragments.size === 0 && (await tableHasUniqueSectionKey(matrixTable));

	// WC-054: re-express the append-only log's insertion order on the
	// ("timestamp", id) index — the only shape that is not catastrophic under a
	// When date filter (see timeOrderedLogOrder). Gated on `flattenable`, not on
	// flattenOrder, for two reasons: it also supplies the IMPLICIT default order
	// (which turns an unordered sqo into a flattened one), and the windowed
	// wrapper's outer ORDER BY can only reference the inner SELECT's projection,
	// which `timestamp` is not part of. Flattening is guaranteed for
	// matrix_activity (it carries the UNIQUE key), so the guard costs nothing and
	// keeps the rewrite from ever emitting an out-of-scope column reference.
	const timeOrder = flattenable ? timeOrderedLogOrder(orderClauses, matrixTable) : null;
	if (timeOrder !== null) orderClauses = timeOrder.clauses;

	const flattenOrder = orderClauses.length > 0 && flattenable;
	const { firstColumn, countColumn, orderDefault } = identityShape(
		alias,
		multiSection,
		joinFragments.size > 0,
		sqo.remove_distinct === true || flattenOrder,
	);

	// --- SELECT ----------------------------------------------------------------
	const select: string[] = [];
	if (sqo.full_count === true) {
		select.push(countColumn);
	} else {
		select.push(firstColumn);
		select.push(`${alias}.section_tipo`);
		if (options.idsOnly !== true) {
			for (const column of DEFAULT_SELECT_COLUMNS) {
				select.push(`${alias}.${column}`);
			}
		}
		select.push(...selectExtra);
	}

	// --- assemble inner query ---------------------------------------------------
	// Multi-hop filter joins ride after the main FROM (dedup by alias — a
	// repeated path in another clause reuses the same joined rows, PHP rule).
	const joinsSql = joinFragments.size > 0 ? `\n${[...joinFragments.values()].join('\n')}` : '';
	const fromClause = `${matrixTable} AS ${alias}${joinsSql}`;
	// Every part is ONE conjunct (conjunctsOf). A shallow leaf that reads its
	// own table ('!!' aggregate, children scan) names it as BRANCH_TABLE_TOKEN:
	// bound here to the main table, and per branch in the UNION below (RCX-278).
	const whereParts = wherePartsOf(matrixTable);
	const whereAll = conjunctsOf(mainWhere, whereParts).map((part) =>
		bindBranchTable(part, matrixTable),
	);
	const whereSql = whereAll.length > 0 ? `\nWHERE ${whereAll.join('\n AND ')}` : '';
	let queryInside = `SELECT ${select.join(',\n')}\nFROM ${fromClause}${whereSql}`;
	const countScope: BrowseCountScope = {
		matrixTable,
		sectionTipo: mainSectionTipo,
		whereAll,
		nonAclWhereParts,
		joins: joinFragments.size,
		multiSection,
		countSql: `SELECT ${countColumn}\nFROM ${fromClause}${whereSql}`,
	};

	// --- multi-section UNION ALL (one branch per table, its own filter render) ---
	if (multiSection && tables.length > 1) {
		const branches = tables.slice(1).map((table) => {
			const where = conjunctsOf(mainWhere, wherePartsOf(table)).join('\n AND ');
			const from = `${table} AS ${alias}${joinsSql}`;
			return bindBranchTable(`SELECT ${select.join(',\n')}\nFROM ${from}\nWHERE ${where}`, table);
		});
		queryInside = [queryInside, ...branches].join('\nUNION ALL\n');
	}

	// --- full_count wrapper -------------------------------------------------------
	if (sqo.full_count === true) {
		if (multiSection && tables.length > 1) {
			// Each branch yields its own count row; caller sums (PHP trait.count).
			return { sql: `${queryInside};`, params: params.toArray() };
		}
		// CACHED BROWSE TOTAL, served as a literal instead of re-counting the
		// section on every list paint — scope and key: cachedBrowseTotal.
		const total = await cachedBrowseTotal(countScope, params.toArray());
		if (total !== null) {
			return { sql: `SELECT ${Number(total)}::int AS full_count;`, params: [] };
		}
		return { sql: `${queryInside};`, params: params.toArray() };
	}

	// --- inner ORDER BY (always, PHP :1250; flattened → the explicit sort) ---------
	const innerOrder = (flattenOrder ? orderClauses : orderDefault)
		.map((clause) => (multiSection ? stripAliasPrefix(clause) : clause))
		.join(', ');
	queryInside += `\nORDER BY ${innerOrder}`;

	// --- window vs inline limit ------------------------------------------------------
	// null-safe: the client may send explicit nulls (treated as unset).
	const limitSql = sqo.limit != null && sqo.limit !== 'all' ? `\nLIMIT ${Number(sqo.limit)}` : '';
	const offsetSql = sqo.offset != null && sqo.offset > 0 ? ` OFFSET ${Number(sqo.offset)}` : '';

	if (flattenOrder) {
		// Deep-page acquisition for a flattened browse ordered by a unique
		// structural key — `id` (the dd542 Activity list DEFAULT: insertion order)
		// or `section_id` (a When-header sort). A plain OFFSET on this shape is an
		// Index Scan that heap-fetches EVERY skipped row's wide jsonb (measured
		// ≈5 s at offset 32 M on the 33 M-row matrix_activity). The key is unique
		// (no ties), so two exact rewrites apply (identical rows and order — the
		// outer ORDER BY restores the requested order over the ≤LIMIT joined rows):
		//   1. LATE ROW LOOKUP — page the KEY on a narrow index scan, then join
		//      back for the wide data columns; never reads a skipped row's jsonb.
		//   2. ORDER FLIP — a far-half page is the SAME rows fetched from the
		//      OTHER end with a small offset (last page → OFFSET 0, ≈ms). Needs an
		//      exact row total: the cached browse total (cachedBrowseTotal — the
		//      bare and the pure-ACL browse); a client-filtered page never flips.
		//      The matrix_activity twin of read_tm.ts queryTmRows
		//      (matrix_time_machine cannot flatten).
		const lateThreshold = config.ops.searchLateRowLookupOffset;
		const offsetNum = sqo.offset != null ? Number(sqo.offset) : 0;
		// WC-054: after the timestamp rewrite the ORDER BY is a two-column clause
		// that singleUniqueKeyOrder rejects by design — take the key/direction it
		// already resolved, or the rewrite would silently drop these pages back to
		// a plain deep OFFSET (measured 8.1 s at offset 16 M on the composite
		// order). ("timestamp", id) is still a UNIQUE total order (`id` alone is),
		// so both rewrites stay exact: the page is acquired by `id` — a 1:1 join
		// back — and the flip mirrors BOTH columns.
		const keyOrder = timeOrder ?? singleUniqueKeyOrder(orderClauses);
		if (lateThreshold >= 0 && limitSql !== '' && offsetNum >= lateThreshold && keyOrder !== null) {
			const { key, dir: requestedDir } = keyOrder;
			/** The full sort key, alias-qualified, in the given direction. */
			const orderBy = (dir: 'ASC' | 'DESC'): string =>
				timeOrder !== null
					? `${alias}."timestamp" ${dir}, ${alias}.id ${dir}`
					: `${alias}.${key} ${dir}`;
			const page = flipDeepPage(
				await cachedBrowseTotal(countScope, params.toArray()),
				offsetNum,
				Number(sqo.limit),
			);
			const innerDir = page.flip ? OPPOSITE_DIR[requestedDir] : requestedDir;
			const pageQuery =
				`SELECT ${alias}.${key}\nFROM ${fromClause}${whereSql}\n` +
				`ORDER BY ${orderBy(innerDir)}\nLIMIT ${page.limit} OFFSET ${page.offset}`;
			// Outer ORDER BY: the REQUESTED direction, alias-qualified (the JOIN
			// makes a bare column ambiguous) — restores order after a flip.
			const flatSql =
				`SELECT ${select.join(',\n')}\nFROM ${fromClause}\n` +
				`JOIN (\n${pageQuery}\n) page ON page.${key} = ${alias}.${key}\n` +
				// mainWhere re-pins section_tipo (same $n — its rendered text is reused):
				// another tipo in the same table may reuse a section_id (the `id` PK
				// is globally unique, so the re-pin is a harmless no-op there).
				`WHERE ${mainWhere.join('\n AND ')}\n` +
				`ORDER BY ${orderBy(requestedDir)};`;
			return { sql: flatSql, params: params.toArray() };
		}
		// The sort aliases in selectExtra are projected by this same SELECT, so
		// the ORDER BY references resolve without the wrapper.
		return { sql: `${queryInside}${limitSql}${offsetSql};`, params: params.toArray() };
	}

	const useWindow = orderClauses.length > 0;
	if (!useWindow) {
		// SPARSE projects-filter page (see projectsFilterIsSparse above): scoped
		// to the pure ACL browse — whereParts is EXACTLY the projects filter (a
		// client filter would change the density the cached verdict measured).
		// The MATERIALIZED CTE pins the GIN bitmap: matching ids only (ints, tiny
		// regardless of idsOnly), then the page joins back 1:1 on
		// (section_tipo, section_id) — identical rows/order/columns, deep offsets
		// included (the ordered walk degrades the same way there).
		if (
			projectsFilterActive &&
			whereParts.length === 1 &&
			!multiSection &&
			joinFragments.size === 0 &&
			limitSql !== '' &&
			principal !== undefined &&
			(await projectsFilterIsSparse(
				principal.userId,
				mainSectionTipo,
				alias,
				fromClause,
				whereAll.join('\n AND '),
				params.toArray(),
			))
		) {
			const sparseSql =
				`WITH filtered_ids AS MATERIALIZED (\nSELECT ${alias}.section_id\nFROM ${fromClause}\nWHERE ${whereAll.join('\n AND ')}\n)\n` +
				`SELECT ${select.join(',\n')}\nFROM ${fromClause}\n` +
				`JOIN (\nSELECT section_id FROM filtered_ids ORDER BY section_id ASC${limitSql}${offsetSql}\n) page ON page.section_id = ${alias}.section_id\n` +
				// mainWhere re-pins section_tipo (same $n — its rendered text is reused):
				// other tipos in the same table may reuse a section_id.
				`WHERE ${mainWhere.join('\n AND ')}\n` +
				`ORDER BY ${innerOrder};`;
			return { sql: sparseSql, params: params.toArray() };
		}
		// Late row lookup for DEEP pages: a plain OFFSET makes Postgres read and
		// discard every skipped row's wide jsonb columns. From the configured
		// offset on, find the wanted page of section_ids on an index-only scan
		// first ((section_tipo, section_id) composite), then join back for the
		// data columns. Identical rows/order/columns — guarded to the
		// single-section, no-join, default-order shape where section_id is
		// unique, so the join back on (section_tipo, section_id) is 1:1. A
		// far-half page ORDER-FLIPS like the flattened branch above (the
		// default order is section_id ASC); the outer ORDER BY restores it.
		const lateThreshold = config.ops.searchLateRowLookupOffset;
		const lateLookup =
			lateThreshold >= 0 &&
			!multiSection &&
			joinFragments.size === 0 &&
			limitSql !== '' &&
			offsetSql !== '' &&
			Number(sqo.offset) >= lateThreshold;
		if (lateLookup) {
			const page = flipDeepPage(
				await cachedBrowseTotal(countScope, params.toArray()),
				Number(sqo.offset),
				Number(sqo.limit),
			);
			const pageOrder = page.flip ? `${alias}.section_id DESC` : innerOrder;
			const pageQuery = `SELECT ${alias}.section_id\nFROM ${fromClause}${whereSql}\nORDER BY ${pageOrder}\nLIMIT ${page.limit} OFFSET ${page.offset}`;
			const lateSql =
				`SELECT ${select.join(',\n')}\nFROM ${fromClause}\n` +
				`JOIN (\n${pageQuery}\n) page ON page.section_id = ${alias}.section_id\n` +
				// mainWhere re-pins section_tipo (same $n — its rendered text is reused):
				// other tipos in the same table may reuse a section_id.
				`WHERE ${mainWhere.join('\n AND ')}\n` +
				`ORDER BY ${innerOrder};`;
			return { sql: lateSql, params: params.toArray() };
		}
		return { sql: `${queryInside}${limitSql}${offsetSql};`, params: params.toArray() };
	}

	const outerOrder = (orderClauses.length > 0 ? orderClauses : orderDefault)
		.map(stripAliasPrefix)
		.join(', ');
	const windowed =
		`SELECT * FROM (\n${queryInside}\n) main_select\n` +
		`ORDER BY ${outerOrder}${limitSql}${offsetSql};`;
	return { sql: windowed, params: params.toArray() };
}
