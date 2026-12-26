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
 *    digit on either side (a number: nothing on either side);
 *  - PLAIN TEXT THAT IS NO DATE on a date field, with no explicit q_operator: the
 *    picker sends one text to every field (RCZ-100, owner ruling 2026-12-17);
 *  - a structured date the builder accepted and its `timestamp` column cannot
 *    express (WC-2026-08-09-tm-date-search-yearless-q-drops).
 * Free text on the record id (no digit, no q_operator — the same picker text) is
 * applied as what it says: no id reads 'roma', so it matches no record.
 * Text on a number field is refused (owner decision 2026-12-23), but for the text ONE
 * `$or` asks of several fields (the picker's): see {@link sharedTextsOf}.
 * WC-2026-12-23-search-leaf-applied-or-refused.
 */

import { getSearchBuilderFamily } from '../components/registry.ts';
import {
	extractNormalizedQ,
	isEmptySearchInput,
	isStructured,
	searchLeafQ,
	searchValues,
} from '../concepts/search_terms.ts';
import type { SqoFilterLeaf } from '../concepts/sqo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { readsAsNumberSearch } from './builders/builder_number.ts';
import { type BuilderResult, fragment, MAX_SEARCH_TERMS } from './builders/types.ts';

/** What a leaf asks: its value and operator, the panel's sentinel already read as "no value". */
export interface LeafInput {
	q: unknown;
	qOperator: string | null;
	/** Nothing was asked: the leaf contributes nothing. */
	empty: boolean;
}

/** Fields whose `a...b` range may be an empty input (C41), and the text that is one. */
const EMPTY_RANGES: Readonly<Record<string, (text: string) => boolean>> = {
	component_number: (text) => /^(?:[!=<>]=|[=<>])?\s*\.\.\.\s*$/.test(text),
	component_section_id: (text) => text.includes('...') && !/\d/.test(text),
};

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
	const isText = TEXT_FAMILIES.has(getSearchBuilderFamily(model) ?? '');
	if (isText) assertNoLocator(value, model);
	const { q, qOperator } = isText
		? read
		: oneOperator(read, { list: model === 'component_section_id', date: column === 'date' });
	// '**' has no term to anchor: it is '*', "has a value"
	if (/^\*{2,}$/.test(typedText(q, qOperator))) return { q: null, qOperator: '*', empty: false };
	assertOperatorTakesValue(q, qOperator, isStarText({ isText, model, column }, qOperator));
	return { q, qOperator, empty: isEmptySearchInput(q, qOperator) || isEmptyRange(q, model) };
}

/**
 * Is a `*` typed before a value its text? In a text field always (it anchors: `*casa`).
 * A date or a record id asked with no q_operator holds the picker's one text, which every
 * field gets: `*casa` is the wildcard of the text fields beside it. A date drops it and a
 * record id matches none, as any other text they cannot read (RCZ-100).
 */
function isStarText(
	field: { isText: boolean; model: string; column: string },
	qOperator: string | null,
): boolean {
	if (field.isText) return true;
	return !qOperator && (field.column === 'date' || field.model === 'component_section_id');
}

/** The operators that ask without a value. In a text field `*` anchors one (`*casa`, "ends with"). */
const VALUELESS_OPERATOR = /^(!\*|!!|\*)/;
const VALUELESS_OPERATOR_OF_TEXT = /^(!\*|!!)/;

/** The text of a leaf's value; '' for a structured one (a locator, a date). */
function textOfQ(q: unknown): string {
	return isStructured(Array.isArray(q) ? q[0] : q) ? '' : (extractNormalizedQ(q) ?? '');
}

/** Is there a value? The same sign again is none: `!*` beside `!*`, `**`. */
function holdsValue(q: unknown, text: string): boolean {
	return text === '' ? !isEmptySearchInput(q, null) : /[^!*\s]/.test(text);
}

/**
 * A value beside an operator that takes none is refused (RDA-1668): `!*` with `casa`
 * answered every empty record, and nothing said that `casa` was not read. `starIsText`:
 * a `*` typed before the value is no operator here.
 */
export function assertOperatorTakesValue(
	q: unknown,
	qOperator: string | null,
	starIsText: boolean,
): void {
	const text = textOfQ(q);
	const typed = `${qOperator ?? ''}${text}`.trim();
	const operator = (starIsText ? VALUELESS_OPERATOR_OF_TEXT : VALUELESS_OPERATOR).exec(typed)?.[1];
	if (operator === undefined || !holdsValue(q, text)) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `search: operator '${operator}' takes no value, and one was sent`,
		publicMessage: `The operator '${operator}' takes no value: remove the value, or choose another operator`,
	});
}

/** A text field holds no locator: it was searched as the text '[object Object]', and counted as no term (RDA-635). */
function assertNoLocator(value: unknown, model: string): void {
	const held = Array.isArray(value) ? value[0] : value;
	if (!isStructured(held) || !('section_tipo' in (held as object))) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `search: a locator is no value of ${model}`,
		publicMessage: 'A record address cannot be searched in a text field: write a text',
	});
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
 * period). On a field that reads lists, a sign typed beside a list or a range is a second
 * operator too: `!=3,5` answered exactly the records 3 and 5 (RDA-636, RDA-660).
 */
export function oneOperator(
	input: { q: unknown; qOperator: string | null },
	field: { list: boolean; date: boolean },
): { q: unknown; qOperator: string | null } {
	const asked = (input.qOperator ?? '').trim();
	const operators = typedOperators(input.q, field.list);
	if (asked === '') {
		if (field.list) assertNoSecondOperator(operators);
		return input;
	}
	const [typed] = operators;
	if (typed === undefined) return input;
	assertSameOperator(asked, typed.operator, field.date);
	assertNoSecondOperator(operators);
	return { q: typed.rest || null, qOperator: asked };
}

function assertNoSecondOperator([first, second]: readonly { operator: string }[]): void {
	if (first !== undefined && second !== undefined) {
		refuseTwoOperators(first.operator, second.operator);
	}
}

/** The operators typed in a value: none, one, or a second one after it (`>>=5`). */
function typedOperators(q: unknown, list: boolean): { operator: string; rest: string }[] {
	const text = (extractNormalizedQ(q) ?? '').trim();
	const typed = typedOperator(text, list);
	if (typed === null) return [];
	const again = typed.rest === text ? innerOperator(text, list) : typedOperator(typed.rest, list);
	return again === null ? [typed] : [typed, again];
}

/** The second operator of an `a...b` or an `a,b`: a sign before one of its members, or the other of the two. */
function innerOperator(text: string, list: boolean): { operator: string; rest: string } | null {
	if (!list) return null;
	const sign = /[!<>=]=?/.exec(text)?.[0];
	if (sign !== undefined) return { operator: sign, rest: '' };
	return text.includes('...') && text.includes(',') ? { operator: ',', rest: '' } : null;
}

const EQUALITIES: ReadonlySet<string> = new Set(['=', '==']);

function assertSameOperator(asked: string, typed: string, date: boolean): void {
	const equal = !date && EQUALITIES.has(asked) && EQUALITIES.has(typed);
	if (asked !== typed && !equal) refuseTwoOperators(asked, typed);
}

/** Two operators in one condition. */
function refuseTwoOperators(asked: string, typed: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `search: operator '${asked.slice(0, 20)}' beside a value that begins or holds '${typed}'`,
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
	return EMPTY_RANGES[model]?.(extractNormalizedQ(q) ?? '') ?? false;
}

/** A text asked with no operator, and the field asked. */
interface FreeText {
	text: string;
	tipo: string;
}

/** The field a leaf asks: its path's last component. */
function askedTipo(leaf: Partial<SqoFilterLeaf>): string | null {
	const tipo = Array.isArray(leaf.path) ? leaf.path.at(-1)?.component_tipo : undefined;
	return typeof tipo === 'string' ? tipo : null;
}

/** The text and the field of a leaf that asks with no q_operator; null for any other node. */
function freeText(node: unknown): FreeText | null {
	const leaf = (node ?? {}) as Partial<SqoFilterLeaf>;
	const tipo = askedTipo(leaf);
	if (tipo === null || leaf.q_operator) return null;
	const text = extractNormalizedQ(searchLeafQ(leaf.q)) ?? '';
	return text.trim() === '' ? null : { text, tipo };
}

/** Does a number field read this text: a number, a range of them, or a word of its own? */
function numberFieldReads(text: string): boolean {
	return NUMBER_WORD.test(text.trim()) || readsAsNumberSearch(text);
}

/** The texts one `$or` asks of its fields, judged once for the whole group. */
export interface SharedTexts {
	/** Is this condition a number field given a text the group also asks of another kind? */
	isOnNumber(node: unknown): boolean;
}

/**
 * Which conditions of an `$or` are a number field given the text its group also asks of
 * a field of another kind? The picker sends one text to every field of the target: a
 * number field holds no 'roma', so it matches no record and the others answer. Alone,
 * or among number fields only, the text is refused.
 *
 * ONE pass over the group (each text read once, each field's model once): judged per
 * condition it re-read the whole group for every one of them (RDA-586).
 */
export async function sharedTextsOf(
	group: readonly unknown[],
	modelOf: (tipo: string) => Promise<string | null>,
): Promise<SharedTexts> {
	const asked = new Map<unknown, FreeText>();
	const isNumber = new Map<string, boolean>();
	/** The texts asked of at least one field that is no number. */
	const elsewhere = new Set<string>();
	for (const node of group) {
		const free = freeText(node);
		if (free === null) continue;
		asked.set(node, free);
		if (!isNumber.has(free.tipo)) {
			isNumber.set(free.tipo, (await modelOf(free.tipo)) === 'component_number');
		}
		if (isNumber.get(free.tipo) === false) elsewhere.add(free.text);
	}
	return {
		isOnNumber(node) {
			const free = asked.get(node);
			if (free === undefined || isNumber.get(free.tipo) !== true) return false;
			return elsewhere.has(free.text) && !numberFieldReads(free.text);
		},
	};
}

/** What a number field reads that is no number: has a value, is empty, an empty range (trimmed text). */
const NUMBER_WORD = /^(?:!?\*+|(?:!=)?\s*\.\.\.)$/;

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
