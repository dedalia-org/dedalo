/**
 * Number-family fragment builder — component_number (column 'number').
 *
 * PHP reference: core/component_number/trait.search_component_number.php.
 * Data shape: {"<tipo>": [{"id":1,"value":4.54}, …]}.
 *
 * Operators (2-char before 1-char): '!*', '*', '!=' different, '...' between,
 * '>=', '<=', '>', '<', default '='.
 *
 * '!=' (WC-2026-09-29-number-not-equal): "has a value AND no value equals n".
 * It used to fall through to the default '=' branch, whose coercion turned
 * '!=5' into '= 0' — a "different from 5" search returned the records whose
 * value is ZERO. Every bound value is cast ::numeric; text that is no number is
 * REFUSED (owner decision 2026-12-23, SEARCH-02: it was compared as 0) — an EMPTY
 * side of '...' is absent (open half-range, C41: open_range.ts).
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { isEmptyOpenRange, type OpenRangeBounds, splitOpenRange } from './open_range.ts';
import type { BuilderContext, BuilderResult, Classified } from './types.ts';
import { effectiveOf, fragment } from './types.ts';

/**
 * A STORED item's value as numeric — TOTAL over stored data (RCX-282): only a
 * JSON number casts; a PHP-era `"12,5"` / `""` is NULL (no match) instead of
 * a 22P02 that aborted every number filter on the component for every user.
 * The same law as the ORDER side (sql_assembler numeric sort select).
 */
const STORED_NUMBER = `(CASE WHEN jsonb_typeof(elem->'value') = 'number' THEN (elem->>'value')::numeric END)`;

/** Numeric envelope: entries exist AND at least one satisfies the comparison. */
function numericEnvelope(context: BuilderContext, comparison: string): string {
	const items = `${context.alias}.${context.column}->'${context.tipo}'`;
	return (
		`(${context.alias}.${context.column} @? '$.${context.tipo}[*]') AND EXISTS (` +
		// A non-array slot (legacy scalar/object) iterates as empty, never a 22023.
		`SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${items}) = 'array' THEN ${items} ELSE '[]'::jsonb END) AS elem ` +
		`WHERE ${comparison})`
	);
}

/**
 * Postgres' `numeric` domain (RCY-156): at most 131072 digits before the point
 * and 16383 after. A literal past either is no numeric any value can equal —
 * bound as `::numeric` it 22003'd the whole list.
 */
export const NUMERIC_INTEGER_DIGITS = 131_072;
const NUMERIC_FRACTION_DIGITS = 16_383;

/**
 * SEARCH-02: a typed number as a numeric literal string. Text that is no number, and
 * a number past the numeric domain, are REFUSED (search.invalid_sqo), never bound.
 */
function numericLiteral(value: string): string {
	const normalized = value.replaceAll(',', '.').replace(/[+\s]/g, '');
	const match = /^-?(\d+)(?:\.(\d+))?$/.exec(normalized);
	if (match === null) refuseText(value);
	assertNumericDomain(match[1] as string, match[2] ?? '');
	return normalized;
}

/** Text on a number field: no number equals it, and none stands in for it. */
function refuseText(value: string): never {
	const shown = JSON.stringify(value.trim().slice(0, 40));
	throw new DedaloError('search.invalid_sqo', {
		message: `number search: ${shown} is not a number`,
		publicMessage: `A number field can only be searched by a number: ${shown} is not one`,
	});
}

/** The bounds of an `a...b` range: a BLANK side is absent, any other must be a number. */
function numberRange(effective: string): OpenRangeBounds {
	return splitOpenRange(effective, numericLiteral, (side) => side.trim() === '');
}

/**
 * Does a typed number search hold only numbers — one value, or the sides of an
 * `a...b` range, after an optional comparison? For a caller that judges the text
 * before the builder refuses it (the MCP typed filter, the picker's shared text).
 */
export function readsAsNumberSearch(text: string): boolean {
	const sides = text
		.replace(/^\s*(?:[!=<>]=|[=<>])/, '')
		.split('...')
		.map((side) => side.replaceAll(',', '.').replace(/[+\s]/g, ''));
	return (
		sides.some((side) => side !== '') &&
		sides.every((side) => side === '' || /^-?\d+(?:\.\d+)?$/.test(side))
	);
}

/** Refuse a literal whose integer or fraction part overflows Postgres' numeric. */
function assertNumericDomain(integer: string, fraction: string): void {
	if (integer.length <= NUMERIC_INTEGER_DIGITS && fraction.length <= NUMERIC_FRACTION_DIGITS)
		return;
	throw new DedaloError('search.invalid_sqo', {
		message: `number search: a value of ${integer.length}+${fraction.length} digits is outside the numeric domain (${NUMERIC_INTEGER_DIGITS}.${NUMERIC_FRACTION_DIGITS})`,
		publicMessage: 'A number search value has too many digits',
	});
}

/** The one parsed operator of a number leaf. */
export type NumberOp =
	| 'none'
	| 'empty'
	| 'notEmpty'
	| 'different'
	| 'between'
	| 'compare'
	| 'equal';

/** The '!=' guard: some entry carries a non-null value (the '*' test, literal path). */
function hasValue(context: BuilderContext): string {
	return `(${context.alias}.${context.column} @? '$.${context.tipo}[*].value ? (@ != null)')`;
}

/**
 * THE number-family classifier (see builder_string classifyString — same law).
 * Polarity: '!*' neg(twin '*'); '!=n' neq(has '*', twin n — the rest after
 * '!=' through the same grammar, so '!=5' twins '=5'); everything else pos.
 */
export function classifyNumber(rawQ: unknown, qOperator: string | null): Classified<NumberOp> {
	const effective = effectiveOf(rawQ, qOperator);
	if (effective === '') return { kind: 'pos', op: 'none' };
	if (effective.startsWith('!*')) {
		return { kind: 'neg', op: 'empty', twin: { q: '*', qOperator: null } };
	}
	if (effective === '*') return { kind: 'pos', op: 'notEmpty' };
	if (effective.startsWith('!=')) return classifyDifferent(effective.slice(2));
	if (effective.includes('...')) {
		// C41 open-range rule (open_range.ts): nothing on either side = empty input.
		const empty = isEmptyOpenRange(numberRange(effective));
		return { kind: 'pos', op: empty ? 'none' : 'between' };
	}
	return { kind: 'pos', op: comparisonOf(effective) };
}

/** A value behind an optional '<', '>', '<=', '>=', '=' or '==': which operator it asks. */
function comparisonOf(effective: string): 'none' | 'compare' | 'equal' {
	const comparison = /^(?:[<>]=?|={1,2})/.exec(effective)?.[0] ?? '';
	// an operator with no value asks nothing (concepts/search_terms.ts isEmptySearchInput)
	if (effective.slice(comparison.length).trim() === '') return 'none';
	return /^[<>]/.test(comparison) ? 'compare' : 'equal';
}

/**
 * '!=' + `rest`: neq(has '*', twin rest). An EMPTY twin ('!=' alone, '!=...' —
 * the C41 empty range) is an empty input, never a neq: else the shallow path
 * drops the leaf (twin false) while the deep path keeps only its has-half
 * (U07 review). section_id answers 'none' for the same input.
 */
function classifyDifferent(rest: string): Classified<NumberOp> {
	// ONE '!=' per leaf (RCX-023). A rest that is itself '!=…' used to recurse
	// here, and the builder re-classified the whole remaining chain at every
	// level: '!='×20000+'5' (40 KB) held the event loop ~18 s before any SQL.
	// "not (not 5)" is no number search a curator types: refused, loudly —
	// never read as something else.
	if (rest.startsWith('!=')) {
		throw new DedaloError('search.invalid_sqo', {
			message: "builder_number: a '!=' search value may not start with another '!='",
			publicMessage: "A number search may hold only one '!=' operator",
		});
	}
	if (rest === '' || classifyNumber(rest, null).op === 'none') return { kind: 'pos', op: 'none' };
	return {
		kind: 'neq',
		op: 'different',
		has: { q: '*', qOperator: null },
		twin: { q: rest, qOperator: null },
	};
}

/** '!=' — has a value AND no value matches the twin (the neq lift, shallow). */
function buildDifferentFragment(
	classified: ReturnType<typeof classifyNumber>,
	context: BuilderContext,
): BuilderResult {
	if (classified.kind !== 'neq')
		throw new DedaloError('internal.invariant', {
			message: 'builder_number: different must classify neq',
		});
	const twin = buildNumberFragment(classified.twin.q, classified.twin.qOperator, context);
	if (twin === false || twin.kind !== 'fragment') return false;
	return fragment(`${hasValue(context)} AND NOT (${twin.sentence})`, twin.tokenValues);
}

/**
 * '...' between. An OPEN range is an OPEN HALF-RANGE (C41 rule, owner rulings
 * sheet 2026-11-27 T1-35 nbr; open_range.ts): '5...' = value ≥ 5, '...5' =
 * value ≤ 5 (negatives included). Before, an empty side coerced to '0' —
 * '5...' built `>= 5 AND <= 0` and matched nothing. Both bounds present keep
 * the ONE envelope (the SAME element must satisfy both — never two EXISTS)
 * and the pre-change SQL byte for byte. A side holding text that is no number is
 * refused. Both sides absent never reach here (the classifier answers 'none').
 */
function buildBetweenFragment(effective: string, context: BuilderContext): BuilderResult {
	const { low, high } = numberRange(effective);
	if (low !== null && high !== null) {
		return fragment(
			numericEnvelope(
				context,
				`${STORED_NUMBER} >= (_Q1_)::numeric AND ${STORED_NUMBER} <= (_Q2_)::numeric`,
			),
			{ _Q1_: low, _Q2_: high },
		);
	}
	const [comparison, bound] = low !== null ? ['>=', low] : ['<=', high];
	if (bound === null) return false;
	return fragment(numericEnvelope(context, `${STORED_NUMBER} ${comparison} (_Q1_)::numeric`), {
		_Q1_: bound,
	});
}

export function buildNumberFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): BuilderResult {
	const effective = effectiveOf(rawQ, qOperator);
	const classified = classifyNumber(rawQ, qOperator);

	switch (classified.op) {
		case 'none':
			return false;
		// '!*' — empty
		case 'empty':
			return fragment(
				`(${context.alias}.${context.column}->'${context.tipo}' IS NULL OR NOT ${context.alias}.${context.column} @? (_Q1_)::jsonpath)`,
				{ _Q1_: `$.${context.tipo}[*] ? (@.value != null)` },
			);
		// '*' — not-empty
		case 'notEmpty':
			return fragment(`${context.alias}.${context.column} @? (_Q1_)::jsonpath`, {
				_Q1_: `$.${context.tipo}[*].value ? (@ != null)`,
			});
		// '!=' — has a value AND no value matches the twin (the neq lift, shallow).
		case 'different':
			return buildDifferentFragment(classified, context);
		// '...' between (open half-range per C41)
		case 'between':
			return buildBetweenFragment(effective, context);
		// Single comparison operators, longest first.
		case 'compare': {
			const comparisonOperator = (['>=', '<=', '>', '<'] as const).find((comparison) =>
				effective.startsWith(comparison),
			) as string;
			const value = numericLiteral(effective.slice(comparisonOperator.length));
			return fragment(
				numericEnvelope(context, `${STORED_NUMBER} ${comparisonOperator} (_Q1_)::numeric`),
				{ _Q1_: value },
			);
		}
		// Default '=', spelled '=', '==' or bare ('==5' used to compare with 0 — RDA-030).
		case 'equal':
			return fragment(numericEnvelope(context, `${STORED_NUMBER} = (_Q1_)::numeric`), {
				_Q1_: numericLiteral(effective.replace(/^={1,2}/, '')),
			});
	}
}
