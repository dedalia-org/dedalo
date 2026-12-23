/**
 * JSON-family fragment builder — component_json (matrix column 'misc').
 *
 * PHP reference: core/component_json/trait.search_component_json.php.
 * Data shape: {"<tipo>": [{"lang":"lg-nolan","value":<any JSON>}, …]} — the
 * `value` is ARBITRARY JSON (scalar, array, or object), so matching operates on
 * its TEXT projection (`elem->>'value'`: a scalar comes out raw, a container
 * comes out as its compact JSON text). PHP navigates `$.<tipo>[*].value.**` with
 * a `like_regex` — the recursive `.**` visits every nested member; the text
 * projection here matches the same content (nested keys/values are all in the
 * serialized text) while keeping the query value as a BOUND parameter rather
 * than embedding it in the jsonpath literal (the string/date builders' security
 * posture — jsonpath forbids binds, so we never interpolate raw client text).
 *
 * Operator dispatch (PHP precedence): '!*' empty, '*' not-empty, '!=' different
 * (= not-contains, PHP json has no not-exactly-equal), '==' exact, '-'
 * not-contains, '!!' duplicated, wildcard/literal shapes, default contains.
 * Matching is case- AND accent-insensitive via f_unaccent(...) ~* (PHP json is
 * case-insensitive only; accent-insensitivity is a safe superset, consistent
 * with the string builder — it never hides a would-be match).
 *
 * The matrix_time_machine (_tm) twin — component_json over the flat `data`
 * column — is handled by the Time Machine read path (resolve/read_tm.ts), not
 * here; this builder targets the standard tipo-keyed jsonb column.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import type { BuilderContext, BuilderOpts, BuilderResult, Classified } from './types.ts';
import {
	containsTerm,
	duplicatedSetSql,
	effectiveOf,
	extractNormalizedQ,
	folded,
	fragment,
	isAnchored,
	isExact,
	isLiteralQ,
	regexOperand,
	wildcardMatch,
	wildcardTerm,
	withoutEdgeStars,
} from './types.ts';

/** `$.<tipo>[*]` — the array of {lang,value} entries for this component. */
function entriesPath(context: BuilderContext): string {
	return `$.${context.tipo}[*]`;
}

/**
 * Some entry's value TEXT matches `matchLogic`.
 *
 * NO `@?` PRE-GUARD (WC-055). This used to lead with
 * `(col @? '$.<tipo>[*]') AND …`, which cannot change the result:
 * `jsonb_path_query` is STRICT, so a NULL column or a path yielding no element
 * produces no rows and the EXISTS is already false. It was a second full
 * jsonpath evaluation of the same path on the same document, per row — measured
 * at 2.7x on the shape that cannot abort early (dd551 Data search for a term
 * that matches nothing, 200k rows of the 32.9M-row mdcat log: 2854 ms → 1059 ms).
 *
 * The guard is NOT redundant in the NEGATIVE branches and stays there: `!=`/`-`
 * is `(col @? path) AND NOT EXISTS (…)` = "has entries but none match", and
 * without it every record lacking the component would match; `*` not-empty IS
 * the guard. Gate: search_exists_envelope_guard.test.ts (both the asymmetry and
 * the row-level equivalence, NULL/empty/missing-component rows included).
 */
function existsEnvelope(context: BuilderContext, matchLogic: string): string {
	const path = entriesPath(context);
	return (
		`EXISTS (SELECT 1 FROM jsonb_path_query(${context.alias}.${context.column}, '${path}') AS elem ` +
		`WHERE ${matchLogic})`
	);
}

/** The one parsed operator of a json leaf. */
export type JsonOp =
	| 'none'
	| 'empty'
	| 'notEmpty'
	| 'duplicated'
	| 'different'
	| 'notContains'
	| 'exact'
	| 'literal'
	| 'wildcard'
	| 'contains'
	| 'nonEmpty'
	| 'containsRaw';

/** The term of '!=x' / '-x', wildcards stripped (json reads both as not-contains). */
function negatedTerm(effective: string): string {
	return effective.startsWith('!=')
		? wildcardTerm(effective.slice(2))
		: withoutEdgeStars(effective.slice(1));
}

/** The term of a '!=x*' / '!=*x' (anchored at ONE edge), which excludes what `x*` / `*x` finds; else null. */
function anchoredDifferent(effective: string): string | null {
	const term = effective.startsWith('!=') ? effective.slice(2) : '';
	return term.startsWith('*') === term.endsWith('*') ? null : term;
}

/**
 * THE json-family classifier (see builder_string classifyString — same law).
 * Polarity: '!*' neg(twin nonEmpty); '-x' NEG(twin containsRaw x) — aligned
 * with string/iri on a deep path (a record with no related entries matches;
 * the SHALLOW '-' keeps its has-entries guard, byte-identical); '!=x'
 * neq(has '*', twin containsRaw x, or the anchored `x*` / `*x`); everything else pos.
 */
export function classifyJson(
	rawQ: unknown,
	qOperator: string | null,
	opts?: BuilderOpts,
): Classified<JsonOp> {
	if (opts?.mode === 'nonEmpty' || opts?.mode === 'containsRaw') {
		return { kind: 'pos', op: opts.mode };
	}
	if (opts?.mode !== undefined) {
		throw new DedaloError('internal.invariant', {
			message: `builder_json: unsupported internal mode '${opts.mode}'`,
		});
	}
	const effective = effectiveOf(rawQ, qOperator);
	if (effective === '') return { kind: 'pos', op: 'none' };
	if (effective.startsWith('!*')) {
		return {
			kind: 'neg',
			op: 'empty',
			twin: { q: '', qOperator: null, opts: { mode: 'nonEmpty' } },
		};
	}
	if (effective === '*') return { kind: 'pos', op: 'notEmpty' };
	if (effective.startsWith('!!')) return { kind: 'pos', op: 'duplicated' };
	const containsTwin = {
		q: negatedTerm(effective),
		qOperator: null,
		opts: { mode: 'containsRaw' as const },
	};
	if (effective.startsWith('!=')) {
		const anchored = anchoredDifferent(effective);
		const twin = anchored === null ? containsTwin : { q: `+${anchored}`, qOperator: null };
		return { kind: 'neq', op: 'different', has: { q: '*', qOperator: null }, twin };
	}
	if (effective.startsWith('-')) return { kind: 'neg', op: 'notContains', twin: containsTwin };
	if (isExact(effective, qOperator)) return { kind: 'pos', op: 'exact' };
	if (isLiteralQ(effective)) return { kind: 'pos', op: 'literal' };
	if (isAnchored(containsTerm(effective))) return { kind: 'pos', op: 'wildcard' };
	return { kind: 'pos', op: 'contains' };
}

export function buildJsonFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
	opts?: BuilderOpts,
): BuilderResult {
	// Operator prefixes may arrive glued to q (e.g. '!=word'); PHP dispatches on
	// the leading characters of q when q_operator is not set.
	const effective = effectiveOf(rawQ, qOperator);
	const { op } = classifyJson(rawQ, qOperator, opts);
	const path = entriesPath(context);

	switch (op) {
		case 'none':
			return false;
		case 'nonEmpty':
			return fragment(
				`EXISTS (SELECT 1 FROM jsonb_path_query(${context.alias}.${context.column}, '${path}') AS elem WHERE elem->>'value' IS NOT NULL AND elem->>'value' != '')`,
			);
		case 'containsRaw':
			return fragment(
				existsEnvelope(
					context,
					`${folded(context, "elem->>'value'")} ~* ${regexOperand('_Q1_', context)}`,
				),
				{
					_Q1_: extractNormalizedQ(rawQ) ?? '',
				},
			);
		// '!*' — empty (column NULL, or no entry carries a non-empty value)
		case 'empty':
			return fragment(
				`(${context.alias}.${context.column} IS NULL OR NOT EXISTS (SELECT 1 FROM jsonb_path_query(${context.alias}.${context.column}, '${path}') AS elem WHERE elem->>'value' IS NOT NULL AND elem->>'value' != ''))`,
			);
		// '*' — not-empty (has at least one entry for this tipo)
		case 'notEmpty':
			return fragment(`(${context.alias}.${context.column} @? '${path}')`);
		// '!!' — DUPLICATED value text on ANOTHER record of the same section.
		// component_json is not store-covered (the store holds `string`-column
		// values), so there is no superset arm.
		case 'duplicated':
			return fragment(duplicatedSetSql(context, opts, path, 'value'));
		// '!=' / '-' — different / not-contains (PHP json treats both as
		// not-contains: record HAS entries for the tipo but none contains the term).
		case 'different':
		case 'notContains': {
			const match = wildcardMatch(context, 'value', anchoredDifferent(effective) ?? '**');
			return fragment(
				`(${context.alias}.${context.column} @? '${path}') AND NOT EXISTS (SELECT 1 FROM jsonb_path_query(${context.alias}.${context.column}, '${path}') AS elem WHERE ${match})`,
				{ _Q1_: negatedTerm(effective) },
			);
		}
		// '==' — exactly equal (accent/case-insensitive, whole value text)
		case 'exact':
			return fragment(
				existsEnvelope(
					context,
					`${folded(context, "elem->>'value'")} = ${folded(context, '_Q1_')}`,
				),
				{
					_Q1_: effective.slice(2),
				},
			);
		// Literal 'text' — exact equality, quotes stripped.
		case 'literal':
			return fragment(
				existsEnvelope(
					context,
					`${folded(context, "elem->>'value'")} = ${folded(context, '_Q1_')}`,
				),
				{
					_Q1_: effective.slice(1, -1),
				},
			);
		// Wildcard anchoring: leading '*' = ends-with, trailing '*' = begins-with.
		case 'wildcard': {
			const term = containsTerm(effective); // '=' ("similar to") anchors as free text does
			const qClean = wildcardTerm(term);
			if (qClean === '') return false;
			return fragment(existsEnvelope(context, wildcardMatch(context, 'value', term)), {
				_Q1_: qClean,
			});
		}
		// Default: contains (regex, accent/case-insensitive).
		case 'contains': {
			const qClean = containsTerm(effective);
			if (qClean === '') {
				return false;
			}
			return fragment(
				existsEnvelope(
					context,
					`${folded(context, "elem->>'value'")} ~* ${regexOperand('_Q1_', context)}`,
				),
				{
					_Q1_: qClean,
				},
			);
		}
	}
}
