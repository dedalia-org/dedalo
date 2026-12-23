/**
 * Relation-family fragment builder — select/check_box/radio_button/portal/
 * publication/filter/relation_parent/related/model/dataframe (column 'relation').
 *
 * PHP reference: core/component_relation_common/trait.search_component_relation_common.php.
 * Data shape: {"<tipo>": [locator, …]} — locators are the q payload.
 *
 * Operators: '!*' empty (no key), '*' not-empty (key exists), '!=' has-key-and-
 * not-contains, '!==' strict not-contains, default/'==' containment (@>).
 *
 * _tm TWIN (trait.search_component_relation_common_tm): on the
 * matrix_time_machine table the relation data is the flat scalar `user_id`
 * INTEGER column (the dd578 user portal of the TM envelope) — every operator
 * emits column-direct SQL there; buildRelationFragment dispatches by
 * context.table exactly like the PHP dispatch_relation_operator_sql.
 *
 * ANCESTOR WRAP (buildRelationSearchAncestorFragment): the relation_search
 * wrap for the legacy component_autocomplete_hi model — LIVE since 2026-08-09
 * (audits/2026-08_oh1_beta §5.5, and the ledger entry
 * WC-2026-08-09-autocomplete-hi-ancestor-search). conform.ts applies it
 * whenever the leaf's STORED model is component_autocomplete_hi — exactly when
 * save_component.ts maintains the index. It was withheld while PHP shared the
 * database, because PHP's own wrap is defective for '=='; PHP is decommissioned
 * and the withholding turned a maintained-on-write index into an index that was
 * never read — a broader-term search silently under-returned.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { composeContains, composeNotContains, relationProbeGroups } from '../containment.ts';
import type { BuilderContext, BuilderResult, Classified } from './types.ts';
import { compound, fragment } from './types.ts';

/**
 * Normalize the q payload to the LOCATOR OBJECTS the containment probes are
 * built from (PHP extract_normalized_relation_q): accepts a locator object or
 * an array of locators; strips the transient 'id' field. Null q → null
 * (operator-only searches).
 *
 * Returns objects, not JSON text: dual-form probing (containment.ts) needs to
 * re-type each locator's section_id, and the per-element decomposition needs
 * the element boundaries — a pre-joined JSON string loses both.
 *
 * No q (null / '' / the client's 'only_operator' sentinel, search.js) → null.
 * A JSON string of a locator or locator array (the PHP wire shape) decodes.
 * ANYTHING ELSE THROWS (request.invalid). It used to be refused QUIETLY → the
 * clause dropped → the search widened to the whole section: `q:'!*'` counted
 * every record of mdcat1003 (222,434) for both '!*' and '*'. Operators travel
 * in q_operator only — a glued '!*' in q is not a relation spelling.
 */
function normalizeRelationQ(rawQ: unknown): Record<string, unknown>[] | null {
	if (isAbsentRelationQ(rawQ)) return null;
	const decoded = typeof rawQ === 'string' ? decodeRelationQString(rawQ) : rawQ;
	const locators = Array.isArray(decoded) ? decoded : [decoded];
	if (locators.length === 0) return null;
	return locators.map((locator) => {
		if (!isLocatorObject(locator)) throw invalidRelationQ(rawQ);
		const { id: _transientId, ...rest } = locator;
		return rest;
	});
}

function isAbsentRelationQ(rawQ: unknown): boolean {
	return rawQ === undefined || rawQ === null || rawQ === '' || rawQ === 'only_operator';
}

export function isLocatorObject(value: unknown): value is Record<string, unknown> {
	return isJsonObject(value);
}

export function decodeRelationQString(text: string): unknown {
	const trimmed = text.trim();
	if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
		try {
			return JSON.parse(trimmed);
		} catch {
			throw invalidRelationQ(text);
		}
	}
	throw invalidRelationQ(text);
}

function invalidRelationQ(rawQ: unknown): DedaloError {
	const publicMessage =
		'Relation search q must be a locator or locator array; operators (*, !*, !=, !==) go in q_operator';
	return new DedaloError('request.invalid', {
		message: `relation search: invalid q ${JSON.stringify(rawQ)?.slice(0, 200)} — ${publicMessage}`,
		publicMessage,
	});
}

/**
 * The _tm operator handlers (PHP dispatch_relation_operator_sql_tm): the TM
 * table stores the relation datum as the scalar `user_id` column; q carries a
 * locator whose section_id IS the user id. '!=' and '!==' are identical on a
 * scalar (the JSONB containment-vs-EXISTS distinction has no meaning here).
 */
function buildRelationFragmentTm(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	const operator = relationOperator(qOperator);
	const columnRef = `${context.alias}.user_id`;
	if (operator === '!*') return fragment(`${columnRef} IS NULL`);
	if (operator === '*') return fragment(`${columnRef} IS NOT NULL`);

	// q → the user id (a locator {section_id: N} or its JSON string). Bound
	// as TEXT: the live user_id column is VARCHAR (PHP binds string params).
	// Typed request.invalid on a non-locator string (RCX-280), as every relation leaf.
	const locator = typeof rawQ === 'string' ? decodeRelationQString(rawQ) : rawQ;
	if (Array.isArray(locator) && locator.length > 1) {
		return anyActor(locator, operator, (one) => buildRelationFragmentTm(one, qOperator, context));
	}
	const first = Array.isArray(locator) ? locator[0] : locator;
	const userId = Number((first as { section_id?: unknown } | null)?.section_id);
	if (!Number.isFinite(userId)) return false;

	if (operator === '!=' || operator === '!==') {
		return fragment(`${columnRef} != _Q1_`, { _Q1_: String(userId) });
	}
	return fragment(`${columnRef} = _Q1_`, { _Q1_: String(userId) });
}

/**
 * Several actors on a log row, which holds ONE: any of them, or — negated — none of
 * them (only the first was read).
 */
function anyActor(
	locators: readonly unknown[],
	operator: string,
	build: (locator: unknown) => BuilderResult,
): BuilderResult {
	const items = locators.map(build);
	if (items.includes(false)) return false;
	return compound(NEGATING_RELATION_OPERATORS.has(operator) ? '$and' : '$or', items);
}

/**
 * The dd542 Activity "Who" (dd543) twin — the actor as an indexed EXPRESSION
 * instead of jsonb containment (WC-056).
 *
 * WHY. The dd542 list orders by `("timestamp", id)` (WC-054) and `relation @> …`
 * cannot ride that index, so the planner walks the ordered index with
 * containment as a Filter and stops at the LIMIT. On an append-only log an
 * actor's rows are one contiguous block, so that walk is fast only when the
 * actor is ALSO recent: measured on the 32.9M-row mdcat log, an actor last seen
 * in 2016 never completed (>300 s), while the newest actor answered in 90 ms.
 * A GIN on `relation` fixes only the RARE actor (12.5 ms) — for a departed
 * actor with 206k rows the planner still prefers the walk — and the WC-053
 * `OFFSET 0` barrier makes the HEAVY actor catastrophically worse (90 ms →
 * 69.5 s). Selectivity here spans four orders of magnitude between actors, so
 * no static plan choice is right; only an index carrying the actor AND the sort
 * key is flat, and it needs the predicate written as an equality on the same
 * expression. With `matrix_activity_who_ts_idx` in place every actor class
 * answers in 1.1–4.3 ms, index-served, no sort node.
 *
 * THE INVARIANT. This reads element 0, so it is exact only while a row carries
 * exactly ONE actor locator — how the engine writes it (activity_log.ts) and
 * how the data reads (2.5M rows sampled on mdcat: all length 1, all dd128).
 * `activity_log_single_actor.test.ts` gates the writer. section_tipo is bound
 * explicitly rather than assumed, so a locator pointing at another section can
 * never be a false positive.
 *
 * Existence operators are NOT routed here: `?`-key tests are already cheap and
 * index-independent, and they carry no locator to compare.
 */
function buildActivityWhoFragment(
	rawQ: unknown,
	operator: string,
	context: BuilderContext,
): BuilderResult {
	// Typed request.invalid on a non-locator string (RCX-280), as every relation leaf.
	const locator = typeof rawQ === 'string' ? decodeRelationQString(rawQ) : rawQ;
	if (Array.isArray(locator) && locator.length > 1) {
		return anyActor(locator, operator, (one) => buildActivityWhoFragment(one, operator, context));
	}
	const first = (Array.isArray(locator) ? locator[0] : locator) as {
		section_id?: unknown;
		section_tipo?: unknown;
	} | null;
	const sectionId = first?.section_id;
	const sectionTipo = first?.section_tipo;
	// A locator missing either half cannot address an actor — drop the clause
	// rather than emit a half-predicate that would match every row.
	if (
		(typeof sectionId !== 'string' && typeof sectionId !== 'number') ||
		typeof sectionTipo !== 'string'
	) {
		return false;
	}
	const idExpr = `${context.alias}.${context.column}->'${context.tipo}'->0->>'section_id'`;
	const tipoExpr = `${context.alias}.${context.column}->'${context.tipo}'->0->>'section_tipo'`;
	const match = `(${idExpr} = _Q1_ AND ${tipoExpr} = _Q2_)`;
	const tokens = { _Q1_: String(sectionId), _Q2_: sectionTipo };
	// '!=' keeps PHP's "has relations for this component AND does not match"
	// semantics; '!==' is the strict form that also admits rows without the key.
	if (operator === '!=') {
		return fragment(`(${context.alias}.${context.column} ? _Q3_) AND NOT ${match}`, {
			...tokens,
			_Q3_: context.tipo,
		});
	}
	if (operator === '!==') {
		return fragment(`NOT ${match}`, tokens);
	}
	return fragment(match, tokens);
}

/**
 * The SQL expression a relation leaf compares against: `<alias>.<column>` by
 * default, or the context's explicit `columnExpr` (the NULL-safe ancestor
 * column — see BuilderContext.columnExpr).
 */
function columnRefOf(context: BuilderContext): string {
	return context.columnExpr ?? `${context.alias}.${context.column}`;
}

/** matrix_activity components whose actor/target rides an expression index. */
const ACTIVITY_EXPRESSION_INDEXED: ReadonlySet<string> = new Set(['dd543']);

/** Operators whose two column clauses must BOTH hold (a negation excludes). */
const NEGATING_RELATION_OPERATORS: ReadonlySet<string> = new Set(['!*', '!=', '!==']);

/**
 * The autocomplete_hi ancestor wrap — PHP add_relation_search
 * (trait.search_component_relation_common.php:512), consulting BOTH the direct
 * `relation` column and the `relation_search` ancestor index the write
 * chokepoint derives (relations/save.ts deriveRelationSearch, applied by
 * section_record/record_write.ts in the same UPDATE as the value) in ONE pass. A
 * search on a BROADER term therefore returns the records filed under its
 * narrower ones ("search Spain matches Madrid"), as v6 did.
 *
 * GROUPING (PHP's own rule, corrected in two places — the ledger entry
 * WC-2026-08-09-autocomplete-hi-ancestor-search states each correction):
 *   - positive operators ('', '==', '*') → `$or`: a hit in EITHER column
 *     satisfies the filter;
 *   - negating operators ('!*', '!=', '!==') → `$and`: the record must fail
 *     BOTH, or a record excluded by name would come back through its ancestors.
 *
 * Two corrections to PHP-as-shipped, both closing SILENT UNDER/OVER-RETURNS:
 *   1. PHP skipped repointing the clone's column for `'=='`, so its "ancestor"
 *      clause searched `relation` twice and the index was never read on the
 *      one operator the picker actually sends. We always repoint.
 *   2. PHP grouped `'!=='` with `$or` (`NOT direct OR NOT ancestor`), which
 *      matches a record contained in `relation` whenever it is absent from
 *      `relation_search` — the opposite of "different from". It is `$and` here.
 * The `'!='` ancestor clause additionally uses the STRICT not-contains form:
 *   PHP's `'!='` also demands `relation_search ? tipo`, which drops every
 *   record whose term is a hierarchy ROOT (no ancestors are indexed for it).
 *
 * NULL-SAFETY ON THE NEGATING ARM. `relation_search` is written only when a
 * term HAS ancestors, so it is NULL on most rows — 1964 of 2175 on the live
 * `matrix`, 72 of 76 `oh1` records. Under three-valued logic
 * `NOT (NULL @> q)` is NULL, not TRUE, so an `$and` of [direct, ancestor] is
 * NULL for every such row and the row vanishes: a strict-different search that
 * must return all 76 `oh1` records returned 4. A NULL index means "this record
 * has no indexed ancestors", never "unknown", so the negating arm compares
 * against `COALESCE(relation_search, '{}')`. It is applied ONLY there: a
 * negation cannot ride the `matrix_relation_search_gin_idx` GIN index anyway,
 * while the POSITIVE arm keeps the bare column and stays index-served (and is
 * already NULL-safe, because `$or` absorbs a NULL beside a TRUE).
 */
export function buildRelationSearchAncestorFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	const operator = relationOperator(qOperator);
	const direct = buildRelationFragment(rawQ, qOperator, context);
	if (direct === false) return false;
	const negating = NEGATING_RELATION_OPERATORS.has(operator);
	// '!=' on the ancestor column would additionally require the key to exist
	// there; roots have no ancestors, so use the strict not-contains twin.
	const ancestorOperator = operator === '!=' ? '!==' : qOperator;
	const ancestorColumn = `${context.alias}.relation_search`;
	const ancestor = buildRelationFragment(rawQ, ancestorOperator, {
		...context,
		column: 'relation_search',
		columnExpr: negating ? `COALESCE(${ancestorColumn}, '{}'::jsonb)` : ancestorColumn,
	});
	if (ancestor === false) return direct;
	return compound(negating ? '$and' : '$or', [direct, ancestor]);
}

export function buildRelationFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	// TM-table twin: flat scalar column instead of JSONB containment (PHP
	// dispatch_relation_operator_sql detects the table and delegates).
	if (context.table === 'matrix_time_machine') {
		return buildRelationFragmentTm(rawQ, qOperator, context);
	}
	const classified = classifyRelation(rawQ, qOperator);
	const { op, qLocators } = classified;
	const operator = relationOperator(qOperator);
	// The comparison target: `<alias>.<column>`, or the context's explicit
	// NULL-safe ancestor expression (BuilderContext.columnExpr).
	const columnRef = columnRefOf(context);

	// '!*' — empty: the component key is absent from the relation column.
	if (op === 'empty') {
		return fragment(orNoRelation(context, `NOT (${columnRef} ? _Q1_)`), { _Q1_: context.tipo });
	}

	// dd542 Activity's actor column rides an expression index instead of the
	// GIN-less containment walk (WC-056) — value operators only; '*'/'!*' stay
	// on the cheap key test above/below.
	if (
		context.table === 'matrix_activity' &&
		ACTIVITY_EXPRESSION_INDEXED.has(context.tipo) &&
		op !== 'notEmpty'
	) {
		return buildActivityWhoFragment(rawQ, operator, context);
	}

	// '*' — not-empty: key exists.
	if (op === 'notEmpty') {
		return fragment(`(${columnRef} ? _Q1_)`, { _Q1_: context.tipo });
	}

	// The containment operators probe BOTH typed forms of section_id
	// (containment.ts: per-element decomposition, polarity-aware negation) —
	// stored locators are string-form until the int migration sweeps them and
	// int-form after, and @> is type-strict either way.

	// '!=' — has relations for this component AND does not contain q.
	if (op === 'different' && qLocators !== null) {
		const tokenValues: Record<string, unknown> = { _K_: context.tipo };
		const notContains = composeNotContains(
			columnRef,
			relationProbeGroups(context.tipo, qLocators),
			bindSequential(tokenValues),
		);
		return fragment(`(${columnRef} ? _K_) AND ${notContains}`, tokenValues);
	}

	// '!==' — strict different: not-contains (includes records with no key, or no relation at all).
	if (op === 'strictDifferent' && qLocators !== null) {
		const tokenValues: Record<string, unknown> = {};
		const notContains = composeNotContains(
			columnRef,
			relationProbeGroups(context.tipo, qLocators),
			bindSequential(tokenValues),
		);
		return fragment(orNoRelation(context, notContains), tokenValues);
	}

	// Default / '==' — containment.
	if (qLocators === null) {
		return false;
	}
	const tokenValues: Record<string, unknown> = {};
	const contains = composeContains(
		columnRef,
		relationProbeGroups(context.tipo, qLocators),
		bindSequential(tokenValues),
	);
	return fragment(contains, tokenValues);
}

/**
 * A negation that a record with NO relation at all satisfies too: its column is
 * NULL, NOT over NULL is unknown, and the emptiest records were left out of
 * "empty". The ancestor expression is COALESCEd already (columnExpr).
 */
function orNoRelation(context: BuilderContext, negation: string): string {
	if (context.columnExpr !== undefined) return negation;
	return `(${columnRefOf(context)} IS NULL OR ${negation})`;
}

/** Operators that ask "holds this locator": a stored leaf may carry '=' or '=='. */
const CONTAINS_OPERATORS: ReadonlySet<string> = new Set(['', '=', '==']);

/**
 * The operator of a relation leaf. One this family does not have (`-`, `>`, `!!`) was
 * answered as "contains" — `-` listed exactly the records it asked to leave out — so
 * it is refused.
 */
export function relationOperator(qOperator: string | null): string {
	const operator = (qOperator ?? '').trim();
	if (CONTAINS_OPERATORS.has(operator)) return '';
	if (operator === '*' || NEGATING_RELATION_OPERATORS.has(operator)) return operator;
	throw new DedaloError('search.invalid_sqo', {
		message: `relation search: operator '${operator.slice(0, 20)}' is not a relation operator`,
		publicMessage: `The operator '${operator.slice(0, 20)}' cannot be used on a relation field (*, !*, !=, !==)`,
	});
}

/** The one parsed operator of a relation leaf. */
export type RelationOp =
	| 'none'
	| 'empty'
	| 'notEmpty'
	| 'different'
	| 'strictDifferent'
	| 'contains';

/**
 * THE relation-family classifier (see builder_string classifyString — same
 * law), over NEGATING_RELATION_OPERATORS: '!*' neg(twin '*'); '!==' neg(twin
 * containment); '!=' neq(has '*', twin containment); everything else pos. q is
 * normalized (and refused) here exactly as the builder always did, so a bad q
 * throws the same request.invalid on either depth. The autocomplete_hi
 * ancestor wrap is applied by the caller to the TWIN after classification
 * (its '!='→'!==' and COALESCE belong to the negating arm; the twin is
 * positive, so polarity carries). Not for matrix_time_machine (its own
 * scalar twin; a deep hop never lands there).
 */
export function classifyRelation(
	rawQ: unknown,
	qOperator: string | null,
): Classified<RelationOp> & { qLocators: Record<string, unknown>[] | null } {
	const operator = relationOperator(qOperator);
	const qLocators = normalizeRelationQ(rawQ);
	if (operator === '!*') {
		return { kind: 'neg', op: 'empty', twin: { q: null, qOperator: '*' }, qLocators };
	}
	if (operator === '*') return { kind: 'pos', op: 'notEmpty', qLocators };
	if (operator === '!=' && qLocators !== null) {
		return {
			kind: 'neq',
			op: 'different',
			has: { q: null, qOperator: '*' },
			twin: { q: rawQ, qOperator: null },
			qLocators,
		};
	}
	if (operator === '!==' && qLocators !== null) {
		return { kind: 'neg', op: 'strictDifferent', twin: { q: rawQ, qOperator: null }, qLocators };
	}
	return { kind: 'pos', op: qLocators === null ? 'none' : 'contains', qLocators };
}

/**
 * A `bind` for the compose helpers over the fragment token protocol: mints
 * _P1_, _P2_… in sentence order (token insertion order must match token order
 * in the sentence — types.ts contract).
 */
function bindSequential(tokenValues: Record<string, unknown>): (payload: string) => string {
	let count = 0;
	return (payload: string) => {
		count++;
		const token = `_P${count}_`;
		tokenValues[token] = payload;
		return token;
	};
}
