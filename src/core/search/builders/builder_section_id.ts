/**
 * section_id fragment builder — component_section_id (REAL int column, not JSONB).
 *
 * PHP reference: core/component_section_id/trait.search_component_section_id.php.
 * The q may carry the operator as a prefix (PHP prepends q_operator to q).
 *
 * Operators: '...' between (as an $and compound), ',' sequence (= ANY array),
 * '!=', '>=', '<=', '>', '<', default '='. Values digit-stripped, and every
 * bound is answered EXACTLY against the int4 column, never cast past it
 * (RCD-38, int4Comparison).
 */

import { trimLeadingZerosBeforeDigit } from '../../../config/linear_text.ts';
import { isJsonObject } from '../../concepts/guards.ts';
import { INT4_MAX } from '../../concepts/section_id.ts';
import { isEmptyOpenRange, splitOpenRange } from './open_range.ts';
import type { BuilderContext, BuilderResult, Classified, Fragment } from './types.ts';
import { compound, extractNormalizedQ, fragment, unboxedQ } from './types.ts';

const INT4_MAX_TEXT = String(INT4_MAX);

/**
 * True when a digits-only string fits int4. Leading zeros are magnitude-neutral
 * (int4in accepts them); a length test first, so a megabyte of digits costs one
 * linear scan — no BigInt, no Number rounding.
 */
export function digitsFitInt4(digits: string): boolean {
	const significant = trimLeadingZerosBeforeDigit(digits);
	return (
		significant.length < INT4_MAX_TEXT.length ||
		(significant.length === INT4_MAX_TEXT.length && significant <= INT4_MAX_TEXT)
	);
}

/** The comparison operators a section_id leaf binds. */
type Int4Operator = '=' | '!=' | '>=' | '<=' | '>' | '<';

/**
 * ONE comparison of the int4 id column with a digit bound (RCD-38). A bound
 * past INT4_MAX would make `$n::integer` abort the WHOLE search with 22003 (an
 * internal 500, re-thrown on every list load of a session-saved SQO), so it is
 * answered exactly instead: no id lies above INT4_MAX, hence '=' / '>' / '>='
 * past it match NO id (`col > INT4_MAX`) and '<' / '<=' / '!=' past it match
 * EVERY id (`col <= INT4_MAX`). Both keep a column predicate (NULL semantics,
 * index use) and never drop the clause — a dropped leaf WIDENS the result.
 * Digits-only (no minus) means a bound can never fall below INT4_MIN.
 */
function int4Comparison(idColumnSql: string, operator: Int4Operator, digits: string): Fragment {
	if (digitsFitInt4(digits)) {
		return fragment(`${idColumnSql} ${operator} _Q1_::integer`, { _Q1_: digits });
	}
	const matchesNoId = operator === '=' || operator === '>' || operator === '>=';
	return fragment(`${idColumnSql} ${matchesNoId ? '>' : '<='} _Q1_::integer`, {
		_Q1_: INT4_MAX_TEXT,
	});
}

/**
 * ',' sequence → = ANY('{a,b,c}'::integer[]). A member past int4 matches no id
 * and would abort the array cast, so it is left out; a sequence with NO member
 * in range matches no row (int4Comparison's '=' answer), never a dropped leaf.
 */
function buildSequence(effective: string, idColumnSql: string): BuilderResult {
	const ids = effective
		.split(',')
		.map(digitsOnly)
		.filter((id) => id !== '');
	if (ids.length === 0) return false;
	const inRange = ids.filter(digitsFitInt4);
	if (inRange.length === 0) return int4Comparison(idColumnSql, '=', ids[0] as string);
	return fragment(`${idColumnSql} = ANY(_Q1_::integer[])`, { _Q1_: `{${inRange.join(',')}}` });
}

/** Strip everything but digits (PHP preg_replace('/[^0-9]/','')). */
function digitsOnly(value: string): string {
	return value.replace(/[^0-9]/g, '');
}

/** q → string: a scalar, a `{value}` box, or a locator's own section_id (it read "[object Object]"). */
function sectionIdQ(rawQ: unknown): string | null {
	const value = unboxedQ(rawQ);
	return extractNormalizedQ(
		isJsonObject(value) && 'section_id' in value ? value.section_id : value,
	);
}

/** The one parsed operator of a section_id leaf. */
export type SectionIdOp = 'none' | 'between' | 'sequence' | 'compare' | 'notEqual' | 'equal';

/**
 * THE section_id classifier (see builder_string classifyString — same law).
 * Polarity: '!=n' NEG(twin '=n') — on a deep path "no related record has id
 * n", TRUE when there is no relation at all (owner decision D2 2026-09-24,
 * WC-2026-09-29-search-deep-leaf-mixed-rule); everything else pos. A '!=' with no digits
 * drops the clause (the builder returns false), so it classifies 'none' — and
 * so does a '...' with no digits on EITHER side (owner C41 2026-11-13, ruled
 * (b) open half-range: an empty range is an empty input, not PHP's `>= 0 AND
 * <= 0`; WC-2026-11-12-section-id-open-between addendum).
 */
export function classifySectionId(
	rawQ: unknown,
	qOperator: string | null,
): Classified<SectionIdOp> {
	const effective = `${qOperator ?? ''}${sectionIdQ(rawQ) ?? ''}`;
	if (effective === '') return { kind: 'pos', op: 'none' };
	if (effective.includes('...')) {
		return {
			kind: 'pos',
			op: isEmptyOpenRange(parseSectionIdBetween(effective)) ? 'none' : 'between',
		};
	}
	if (effective.includes(',')) return { kind: 'pos', op: 'sequence' };
	if (effective.startsWith('!=')) {
		const value = digitsOnly(effective.slice(2));
		if (value === '') return { kind: 'pos', op: 'none' };
		return { kind: 'neg', op: 'notEqual', twin: { q: value, qOperator: null } };
	}
	if (['>=', '<=', '>', '<'].some((comparison) => effective.startsWith(comparison))) {
		return { kind: 'pos', op: 'compare' };
	}
	return { kind: 'pos', op: 'equal' };
}

/** The two bounds of an 'a...b' q, digits-only; null when that side has no digit (C41, open_range.ts). */
export function parseSectionIdBetween(effective: string): {
	low: string | null;
	high: string | null;
} {
	return splitOpenRange(effective, digitsOnly);
}

/**
 * '...' between → $and of two comparisons (mirrors the PHP clone approach).
 * An OPEN range ('5...' / '...5') is an OPEN HALF-RANGE (owner C41, T1-35 D1
 * ruled (b) 2026-11-13): the typed bound is enforced, the absent side adds NO
 * predicate — '5...' = id ≥ 5, '...5' = id ≤ 5 (negative ids included). PHP
 * substituted low → 0 and high → low ('5...' meant exactly 5; recorded in
 * WC-2026-11-12-section-id-open-between). Returning false here (the pre-T1-35
 * shape) dropped the leaf and WIDENED the result to the whole section. '...'
 * with no digits on either side never reaches this branch: the classifier
 * answers 'none' (an empty input).
 */
function buildBetween(
	bounds: { low: string | null; high: string | null },
	idColumnSql: string,
): BuilderResult {
	const predicates: BuilderResult[] = [];
	if (bounds.low !== null) predicates.push(int4Comparison(idColumnSql, '>=', bounds.low));
	if (bounds.high !== null) predicates.push(int4Comparison(idColumnSql, '<=', bounds.high));
	if (predicates.length === 2) return compound('$and', predicates);
	return predicates[0] ?? false;
}

export function buildSectionIdFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	const effective = `${qOperator ?? ''}${sectionIdQ(rawQ) ?? ''}`;
	const { op } = classifySectionId(rawQ, qOperator);
	if (op === 'none') {
		return false;
	}
	const idColumnSql = `${context.alias}.section_id::integer`;
	// EVERY bind of a digit string against that integer column must carry its
	// own cast. Bun.sql sends a JS string as `text`, and Postgres has no
	// `integer = text` operator, so an uncast placeholder fails the whole query
	// with "operator does not exist: integer = text" — the search does not
	// return zero rows, it 500s. Digits-only is enforced above, and a bound
	// past int4 never reaches a cast (int4Comparison / buildSequence, RCD-38),
	// so the cast cannot fail at runtime.
	if (op === 'between') return buildBetween(parseSectionIdBetween(effective), idColumnSql);
	if (op === 'sequence') return buildSequence(effective, idColumnSql);
	// Comparison operators, longest first.
	for (const comparisonOperator of ['!=', '>=', '<=', '>', '<'] as const) {
		if ((op === 'notEqual' || op === 'compare') && effective.startsWith(comparisonOperator)) {
			const value = digitsOnly(effective.slice(comparisonOperator.length));
			if (value === '') return false;
			return int4Comparison(idColumnSql, comparisonOperator, value);
		}
	}
	// Default '='
	const value = digitsOnly(effective);
	if (value === '') return false;
	return int4Comparison(idColumnSql, '=', value);
}
