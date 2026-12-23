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

import { extractNormalizedQ, isEmptySearchInput, searchLeafQ } from '../concepts/search_terms.ts';
import type { SqoFilterLeaf } from '../concepts/sqo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type BuilderResult, fragment } from './builders/types.ts';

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

/** Read one leaf's input (`model` null = the leaf names no component; `column` = where its data is). */
export function leafInput(leaf: SqoFilterLeaf, model: string | null, column?: string): LeafInput {
	const q = column === 'relation' ? relationQ(leaf.q) : searchLeafQ(leaf.q);
	const qOperator = leaf.q_operator ?? null;
	// '**' has no term to anchor: it is '*', "has a value"
	if (/^\*{2,}$/.test(typedText(q, qOperator))) return { q: null, qOperator: '*', empty: false };
	return { q, qOperator, empty: isEmptySearchInput(q, qOperator) || isEmptyRange(q, model) };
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

function isEmptyRange(q: unknown, model: string | null): boolean {
	if (model === null || !OPEN_RANGE_MODELS.has(model)) return false;
	const text = extractNormalizedQ(q) ?? '';
	return text.includes('...') && !/\d/.test(text);
}

/** A leaf that names no component: nothing asked → inert; anything asked → refused. */
export function assertUnaddressedLeafEmpty(leaf: Record<string, unknown>): void {
	if (leafInput(leaf as SqoFilterLeaf, null).empty) return;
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
