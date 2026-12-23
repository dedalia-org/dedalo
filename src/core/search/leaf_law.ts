/**
 * THE FILTER-LEAF LAW (RDA-030/031/038/040/043): a leaf that asks something is
 * APPLIED, or the search is REFUSED (`search.invalid_sqo`) — never dropped, which
 * under `$and` lists the whole section as if it were filtered (and feeds counts,
 * exports and bulk tools).
 *
 * One chokepoint for every builder family, shallow and deep: conform.ts reads each
 * leaf through {@link leafInput} and runs each builder through
 * {@link assertLeafApplied}. A builder's `false` ("I have no clause for this") may
 * stand only for:
 *  - an EMPTY INPUT — no value, and no operator that needs none (owner C41;
 *    concepts/search_terms.ts isEmptySearchInput), including a `...` range with no
 *    digit on either side;
 *  - PLAIN TEXT THAT IS NO DATE on a date field, with no explicit q_operator: the
 *    picker sends one text to every field (RCZ-100, owner ruling 2026-12-17);
 *  - a structured date the builder accepted and its `timestamp` column cannot
 *    express (WC-2026-08-09-tm-date-search-yearless-q-drops).
 * Free text on the record id (no digit, no q_operator — the same picker text) is
 * applied as what it says: no id reads 'roma', so it matches no record.
 * WC-2026-12-23-search-leaf-applied-or-refused.
 */

import { getSearchBuilderFamily } from '../components/registry.ts';
import {
	extractNormalizedQ,
	isEmptySearchInput,
	searchLeafQ,
	searchValues,
} from '../concepts/search_terms.ts';
import type { SqoFilterLeaf } from '../concepts/sqo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type BuilderResult, fragment, MAX_SEARCH_TERMS } from './builders/types.ts';

/** What a leaf asks: its value and operator, the panel's sentinel already read as "no value". */
export interface LeafInput {
	q: unknown;
	qOperator: string | null;
	/** Nothing was asked: the leaf contributes nothing. */
	empty: boolean;
}

/** Families whose `a...b` range with no digit on either side is an empty input (C41). */
const OPEN_RANGE_MODELS: ReadonlySet<string> = new Set([
	'component_number',
	'component_section_id',
]);

/**
 * Read what a leaf asks, one input per value of its `q` list (`column` = where its data
 * is). The values are alternatives: conform.ts ORs them, and a negated one excludes. A
 * relation's locators stay together: they are one question to its builder.
 */
export function leafInputs(leaf: SqoFilterLeaf, model: string, column: string): LeafInput[] {
	const values = column === 'relation' ? [relationQ(leaf.q)] : searchValues(leaf.q);
	assertValueCount(values);
	return values
		.map((q) => leafInput(q, leaf.q_operator ?? null, model, column))
		.filter((input) => !input.empty);
}

/** A leaf's values are its terms: past the cap of one leaf the search is refused. */
export function assertValueCount(values: readonly unknown[]): void {
	if (values.length <= MAX_SEARCH_TERMS) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `sqo: a leaf holds ${values.length} values (maximum ${MAX_SEARCH_TERMS})`,
		publicMessage: `A search condition holds more than the maximum of ${MAX_SEARCH_TERMS} values`,
	});
}

function leafInput(
	value: unknown,
	operator: string | null,
	model: string,
	column: string,
): LeafInput {
	const read = { q: searchLeafQ(value), qOperator: operator };
	const { q, qOperator } = TEXT_FAMILIES.has(getSearchBuilderFamily(model) ?? '')
		? read
		: oneOperator(read, { list: model === 'component_section_id', date: column === 'date' });
	// '**' has no term to anchor: it is '*', "has a value"
	if (/^\*{2,}$/.test(typedText(q, qOperator))) return { q: null, qOperator: '*', empty: false };
	return { q, qOperator, empty: isEmptySearchInput(q, qOperator) || isEmptyRange(q, model) };
}

/** Families whose value is text: beside a q_operator, every sign typed in it is its text. */
const TEXT_FAMILIES: ReadonlySet<string> = new Set(['string', 'iri', 'json']);

/** An operator typed at the start of a value. A `-` is a sign: a negative number, a year BCE. */
const TYPED_OPERATOR = /^(!\*|!==|!=|!!|==|=|>=|<=|>|<|\*)\s*/;

/** The operator typed in a value (an `a...b` range and, where the field has it, an `a,b` list too). */
function typedOperator(text: string, list: boolean): { operator: string; rest: string } | null {
	const operator = TYPED_OPERATOR.exec(text)?.[1];
	if (operator !== undefined) return { operator, rest: text.slice(operator.length).trim() };
	if (text.includes('...')) return { operator: '...', rest: text };
	return list && text.includes(',') ? { operator: ',', rest: text } : null;
}

/**
 * ONE operator per condition: `q_operator` and an operator typed in the value must be the
 * same one, or the search is refused — `>` beside `>=5` was read as `>5`. Asked twice, it
 * is that operator. `=` and `==` are one, but on a date (`==`: the same date, not the
 * period).
 */
export function oneOperator(
	input: { q: unknown; qOperator: string | null },
	field: { list: boolean; date: boolean },
): { q: unknown; qOperator: string | null } {
	const asked = (input.qOperator ?? '').trim();
	if (asked === '') return input;
	const [typed, again] = typedOperators(input.q, field.list);
	if (typed === undefined) return input;
	assertSameOperator(asked, typed.operator, field.date);
	if (again !== undefined) refuseTwoOperators(asked, again.operator);
	return { q: typed.rest || null, qOperator: asked };
}

/** The operators typed in a value: none, one, or a second one after it (`>>=5`). */
function typedOperators(q: unknown, list: boolean): { operator: string; rest: string }[] {
	const text = (extractNormalizedQ(q) ?? '').trim();
	const typed = typedOperator(text, list);
	if (typed === null) return [];
	const again = typed.rest === text ? null : typedOperator(typed.rest, list);
	return again === null ? [typed] : [typed, again];
}

const EQUALITIES: ReadonlySet<string> = new Set(['=', '==']);

function assertSameOperator(asked: string, typed: string, date: boolean): void {
	const equal = !date && EQUALITIES.has(asked) && EQUALITIES.has(typed);
	if (asked !== typed && !equal) refuseTwoOperators(asked, typed);
}

/** Two operators in one condition. */
function refuseTwoOperators(asked: string, typed: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `search: q_operator '${asked.slice(0, 20)}' beside a value that begins or holds '${typed}'`,
		publicMessage: `The search condition holds two operators, '${asked.slice(0, 20)}' and '${typed}': write only one`,
	});
}

/** A relation's q, the JSON text of an EMPTY list read as the empty list it spells: no value. */
function relationQ(q: unknown): unknown {
	const value = searchLeafQ(q);
	return typeof value === 'string' && /^\[\s*\]$/.test(value.trim()) ? null : value;
}

/** What was typed, operator and value together ('' for a structured value). */
function typedText(q: unknown, qOperator: string | null): string {
	if (typeof q === 'object' && q !== null) return '';
	return `${qOperator ?? ''}${q ?? ''}`.trim();
}

function isEmptyRange(q: unknown, model: string): boolean {
	if (!OPEN_RANGE_MODELS.has(model)) return false;
	const text = extractNormalizedQ(q) ?? '';
	return text.includes('...') && !/\d/.test(text);
}

/** A leaf that names no component: nothing asked → inert; anything asked → refused. */
export function assertUnaddressedLeafEmpty(leaf: Record<string, unknown>): void {
	const { q, q_operator } = leaf as SqoFilterLeaf;
	if (isEmptySearchInput(q, q_operator)) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `search conform: a filter leaf names no component — ${JSON.stringify(leaf).slice(0, 200)}`,
		publicMessage: 'Every search condition must name the field it searches',
	});
}

/** Refuse a builder's "no clause" unless the law lets this input contribute nothing. */
export function assertLeafApplied(
	result: BuilderResult,
	input: Pick<LeafInput, 'q' | 'qOperator'>,
	at: { model: string; tipo: string },
): BuilderResult {
	if (!rendersNothing(result) || mayRenderNothing(input, at.model)) return result;
	if (at.model === 'component_section_id' && (input.qOperator ?? '') === '') return fragment('1=0');
	return refuseLeaf(input, at);
}

function refuseLeaf(
	input: Pick<LeafInput, 'q' | 'qOperator'>,
	at: { model: string; tipo: string },
): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `search conform: operator '${input.qOperator ?? ''}' with value ${JSON.stringify(input.q)?.slice(0, 120)} has no clause on ${at.model} '${at.tipo}' — refused, never dropped`,
		publicMessage: `The search on field '${at.tipo}' cannot be applied: its value or operator is not valid for this kind of field`,
		coordinates: { tipo: at.tipo, model: at.model },
	});
}

function rendersNothing(result: BuilderResult): boolean {
	return result === false || (result.kind === 'compound' && result.items.every(rendersNothing));
}

function mayRenderNothing(input: Pick<LeafInput, 'q' | 'qOperator'>, model: string): boolean {
	if (isEmptySearchInput(input.q, input.qOperator) || isEmptyRange(input.q, model)) return true;
	return model === 'component_date' && isDroppableDate(input);
}

/** An object the date builder answered (it refuses one it cannot read), or the picker's free text. */
function isDroppableDate({ q, qOperator }: Pick<LeafInput, 'q' | 'qOperator'>): boolean {
	const value = Array.isArray(q) ? q[0] : q;
	return typeof value === 'object' || (qOperator ?? '') === '';
}
