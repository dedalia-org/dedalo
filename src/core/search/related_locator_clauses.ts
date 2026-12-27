/**
 * THE LOCATOR FILTER AS SQL — how a related search says "points at any of these" over
 * matrix_relation_index (alias `r`) and over the raw entries (`locator_data`).
 *
 * MANY TARGETS ARE CARRIED, NOT SPELLED (RDA-676): past MANY_TARGETS locators, those
 * asking one relation of many addresses become ONE clause whose addresses ride in two
 * array parameters. The statement's binds and its text no longer grow with the subtree a
 * recursive indexation badge counts (a country toponymy: ~70 000 terms). Every value goes
 * through {@link bindTo}, which refuses past the search's own ceiling (RCY-037).
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import { assertValidTipo } from './identifier_gate.ts';
import { fitsInt4Id } from './int4_id.ts';
import { MAX_STATEMENT_PARAMS, statementTooLarge } from './params.ts';

export interface RelatedLocatorFilter {
	section_tipo: string;
	/**
	 * KEPT UNION: the probe target as the CALLER holds it — canonicalized
	 * stored locators (buildRelatedSections) still carry the verbatim form of
	 * anything not convertible. The two clause builders normalize per column:
	 * `locatorIndexClause` casts to the int index column, `locatorDataFieldClauses`
	 * compares the raw jsonb text (see their asymmetry note).
	 */
	section_id?: string | number;
	from_component_tipo?: string;
	type?: string;
}

/** Registers a value and answers its placeholder. */
type Push = (value: string) => string;

/** The positional collector over `params`, under the one statement ceiling (RCY-037). */
export function bindTo(params: unknown[]): Push {
	return (value) => {
		if (params.length >= MAX_STATEMENT_PARAMS) throw statementTooLarge();
		params.push(value);
		return `$${params.length}`;
	};
}

/** One OR-ed arm of the filter: its owner-index predicate and its entry equalities. */
interface LocatorClause {
	index(push: Push): string;
	entry(push: Push): string[];
}

/**
 * Locators spelled one arm each. Past it, a set of addresses is carried. A PLAN choice:
 * both forms answer the same rows (gate: search_related_breakdown_native).
 */
const MANY_TARGETS = 64;

/** The arms of `locators`: one each, or one per relation asked when they are many. */
export function locatorClauses(locators: readonly RelatedLocatorFilter[]): LocatorClause[] {
	if (locators.length <= MANY_TARGETS) return locators.map(singleClause);
	const clauses: LocatorClause[] = [];
	const carried = new Map<string, AddressedLocator[]>();
	for (const locator of locators) {
		if (!isAddressed(locator)) {
			clauses.push(singleClause(locator));
			continue;
		}
		const relation = JSON.stringify([locator.from_component_tipo, locator.type]);
		const group = carried.get(relation);
		if (group === undefined) carried.set(relation, [locator]);
		else group.push(locator);
	}
	for (const group of carried.values()) clauses.push(carriedClause(group));
	return clauses;
}

type AddressedLocator = RelatedLocatorFilter & Required<Pick<RelatedLocatorFilter, 'section_id'>>;

/** Whether the locator names one record the owner index can hold (int4_id.ts). */
function isAddressed(locator: RelatedLocatorFilter): locator is AddressedLocator {
	const { section_id: id } = locator;
	return id !== undefined && id !== null && fitsInt4Id(Number(id));
}

/** One locator as its own arm. */
export function singleClause(locator: RelatedLocatorFilter): LocatorClause {
	return {
		index: (push) => locatorIndexClause(locator, push),
		entry: (push) => locatorDataFieldClauses(locator, push),
	};
}

/** Many addresses asked of ONE relation: the two single-locator forms, set-valued. */
function carriedClause(group: readonly AddressedLocator[]): LocatorClause {
	const tipos = pgTextArrayLiteral(
		group.map((locator) => assertValidTipo(locator.section_tipo, 'search_related.section_tipo')),
	);
	return {
		index: (push) => {
			const ids = pgIntArrayLiteral(group.map((locator) => Number(locator.section_id)));
			const addresses = `(r.target_section_tipo, r.target_section_id) IN (SELECT q.t, q.i FROM unnest(${push(tipos)}::text[], ${push(ids)}::int[]) AS q(t,i))`;
			return `(${[addresses, ...relationIndexParts(group[0], push)].join(' AND ')})`;
		},
		entry: (push) => {
			// A KEY LOOKUP, never a join: `IN (SELECT … unnest)` was pulled up into a semi-join
			// the planner ran as a nested loop, every stored entry against every address (450
			// owners × 2,400 terms: 1 s; it grows with the product). The scalar subselect is
			// evaluated ONCE whatever the plan, and each entry is one lookup by key.
			const keys = Object.fromEntries(
				group.map((locator) => [`${locator.section_tipo}|${locator.section_id}`, 1]),
			);
			return [
				...relationEntryParts(group[0], push),
				`(SELECT ${push(JSON.stringify(keys))}::text::jsonb) ? ((locator_data->>'section_tipo') || '|' || (locator_data->>'section_id'))`,
			];
		},
	};
}

/** The relation asked, on the owner index: the component, else the type. */
function relationIndexParts(locator: RelatedLocatorFilter | undefined, push: Push): string[] {
	const { from_component_tipo: component, type } = locator ?? {};
	if (typeof component === 'string' && component !== '') {
		return [
			`r.from_component_tipo = ${push(assertValidTipo(component, 'search_related.fct'))}::text`,
		];
	}
	if (typeof type !== 'string' || type === '') return [];
	return [`r.type = ${push(assertValidTipo(type, 'search_related.type'))}::text`];
}

/** The relation asked, on the raw entry: the component, else the type. */
function relationEntryParts(locator: RelatedLocatorFilter | undefined, push: Push): string[] {
	const { from_component_tipo: component, type } = locator ?? {};
	if (typeof component === 'string' && component !== '') {
		return [`locator_data->>'from_component_tipo' = ${push(component)}::text`];
	}
	if (typeof type !== 'string' || type === '') return [];
	return [`locator_data->>'type' = ${push(type)}::text`];
}

/**
 * matrix_relation_index column predicate for one locator — the typed twin of
 * locatorClause (same narrowing dispatch, same validation), used when every
 * table in play is index-covered (relationIndexCovers). Values ride as bound
 * params via `push`.
 */
export function locatorIndexClause(
	locator: RelatedLocatorFilter,
	push: (value: string) => string,
): string {
	const sectionTipo = assertValidTipo(locator.section_tipo, 'search_related.section_tipo');
	const parts: string[] = [`r.target_section_tipo = ${push(sectionTipo)}::text`];
	const { section_id: id } = locator;
	if (id === undefined || id === null) parts.push(typeIndexPart(locator, push));
	else {
		// int4 law (RCD-38 sibling, int4_id.ts): an id outside int4 (or not an
		// integer) equals no target_section_id — answered FALSE, never cast
		// (`::int` would 22003 / 22P02 the whole question).
		const sectionId = String(Number(id));
		parts.push(fitsInt4Id(Number(id)) ? `r.target_section_id = ${push(sectionId)}::int` : 'FALSE');
		parts.push(...relationIndexParts(locator, push));
	}
	return `(${parts.join(' AND ')})`;
}

/** A locator with no id asks a whole section BY TYPE; without one it asks nothing: refused. */
function typeIndexPart(locator: RelatedLocatorFilter, push: Push): string {
	if (typeof locator.type === 'string') {
		return `r.type = ${push(assertValidTipo(locator.type, 'search_related.type'))}::text`;
	}
	throw new DedaloError('search.invalid_sqo', {
		message: 'search_related: a locator needs a section_id or a type',
		publicMessage: 'A related-search locator needs a section_id or a type',
	});
}

/**
 * PostgreSQL array literals for the owner carrier.
 *
 * HISTORY, NOT A CURRENT LIMIT: when this was written (2026-08-07, an older
 * Bun) `sql.unsafe('… = ANY($1::text[])', [['a','b']])` died with `malformed
 * array literal: "a,b"`. On Bun 1.4.4 (the `.bun-version` pin) a JS array DOES
 * bind as `$n::text[]` — measured 2026-11-22 with elements carrying `"` and
 * `,`, and the diffusion stale-job sweeper relies on it
 * (`src/diffusion/jobs/queue.ts`, `ANY($4::text[])`). The literal form below
 * is kept because it is correct and gated, not because a real array would
 * fail; it is assembled as a STRING and bound through `push()` like any other
 * value — a BOUND PARAMETER, never interpolated SQL text, so a malformed
 * element can only raise a bind-time array-literal error, never reach the
 * parser.
 */
export function pgTextArrayLiteral(values: string[]): string {
	return `{${values.map((value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}
export function pgIntArrayLiteral(values: number[]): string {
	return `{${values.join(',')}}`;
}

/**
 * The locator_data field equalities for ONE locator — the entry narrowing that
 * runs AFTER the jsonb cross join, in the PHP order (from_component_tipo /
 * type alternative first, then section_tipo, then section_id when present).
 *
 * ONE definition, shared by both breakdown paths (fast join + legacy
 * fallback), so the two can never drift: same clauses, same order, same param
 * order. Note the deliberate asymmetry with locatorIndexClause: that one
 * normalizes the id (`String(Number(...))` — the index column is int), this one
 * compares the RAW jsonb text (`String(...)`, ids live in jsonb as strings).
 * Both are the oracle's behavior; do not "fix" either.
 */
export function locatorDataFieldClauses(
	locator: RelatedLocatorFilter,
	push: (value: string) => string,
): string[] {
	const parts = relationEntryParts(locator, push);
	parts.push(`locator_data->>'section_tipo' = ${push(locator.section_tipo)}::text`);
	if (locator.section_id !== undefined && locator.section_id !== null) {
		parts.push(`locator_data->>'section_id' = ${push(String(locator.section_id))}::text`);
	}
	return parts;
}
