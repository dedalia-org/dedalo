/**
 * component_relation_children SEARCH builder — the inverse-parent pipeline
 * (PHP trait.search_component_relation_children.php). Children hold no
 * forward data: every operator is a correlated (NOT) EXISTS over the CHILD
 * rows' `relation` column keyed by the paired component_relation_parent tipo
 * (_Q1_), with the specific-child variants adding the _Q2_ locator match.
 * SQL shapes are PHP's (whitespace-normalized) plus the parent-tipo key
 * (childScan, RCX-130):
 *   !* :315-326 · * :352-363 · != :410-434 · !== :473-486 · default :522-535.
 *
 * PHP resolves the paired parent via get_ar_related_parent_tipo with a
 * hardcoded 'hierarchy20' section fallback (:209-13, acknowledged limitation);
 * TS passes the REAL leaf sectionTipo — only the fallback branch differs and
 * it is unexercised on this install (all 19 live children are ontology-paired).
 *
 * NO _tm twin exists in PHP, and matrix_time_machine has no `relation`
 * column — PHP would emit invalid SQL; TS throws loudly instead
 * (error-for-error equivalence). A multi-locator q array produces invalid
 * jsonb in PHP (runtime SQL error) — TS throws a clean error.
 */

import { encodeForJsonb } from '../../db/json_codec.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { getRelatedParentTipo } from '../../relations/children.ts';
import { decodeRelationQString, isLocatorObject, relationOperator } from './builder_relation.ts';
import { type BuilderContext, type BuilderResult, type Classified, fragment } from './types.ts';

/**
 * The lateral-unnest core shared by every operator (PHP :315-326), keyed on
 * the parent's FULL identity (RCX-130): a child's parent locator matches the
 * row by section_tipo AND section_id. PHP keyed it on section_id alone, so in
 * a table holding several sections that share one parent tipo (every
 * hierarchy over hierarchy20 in matrix_hierarchy) fr1/5 "had children"
 * because es1/5 did — and the wrong found set fed bulk operations.
 */
function childScan(table: string, alias: string): string {
	return `SELECT 1 FROM "${table}" AS sub CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(sub.relation->_Q1_) = 'array' THEN sub.relation->_Q1_ ELSE jsonb_build_array(sub.relation->_Q1_) END) AS elem WHERE sub.relation ? _Q1_ AND elem->>'section_id' = ${alias}.section_id::text AND elem->>'section_tipo' = ${alias}.section_tipo`;
}

/** The specific-child predicates appended by the _Q2_ variants (PHP :432-433).
 * `::text::jsonb` (not PHP's bare `::jsonb`): the Bun.sql driver binds a
 * string param cast directly to jsonb as a jsonb STRING SCALAR, so
 * `$n::jsonb->>'key'` is silently NULL — the documented write-path trap,
 * same wire semantics as PHP's text-bound `::jsonb`. */
const SPECIFIC_CHILD =
	" AND sub.section_id::text = (_Q2_::text::jsonb->>'section_id')" +
	" AND sub.section_tipo = (_Q2_::text::jsonb->>'section_tipo')";

/**
 * PHP extract_normalized_relation_q (:111-142): strip the client-side `id`
 * from a locator object, unwrap a single-element array. A STRING q is DECODED
 * here (builder_relation's decodeRelationQString — RCY-157: a string merely
 * containing '{' was bound verbatim, so '{x' 22P02'd the whole list at
 * `_Q2_::jsonb`); whatever is not a locator object THROWS (request.invalid) — PHP
 * swapped it for '[]', which ran but answered a search nobody asked ('!='
 * over '[]' matched every parent with children). Only reached for the value
 * operators: '*'/'!*' return before q is read, so 'only_operator' is refused
 * here too (a value operator with no value).
 */
function normalizeRelationQ(rawQ: unknown): string {
	const given = Array.isArray(rawQ) && rawQ.length === 1 ? rawQ[0] : rawQ;
	let source = typeof given === 'string' ? decodedOrRefused(given) : given;
	if (Array.isArray(source) && source.length === 1) source = source[0];
	if (Array.isArray(source) && source.length > 1) {
		// PHP's bracket-strip yields '{…},{…}' → invalid _Q2_::jsonb → runtime
		// SQL error. Fail cleanly instead of emitting broken SQL.
		throw new DedaloError('engine.uncovered_scope', {
			message:
				'relation_children search: multi-locator q is not supported (PHP emits invalid jsonb)',
		});
	}
	if (isLocatorObject(source)) {
		const { id: _clientDomId, ...locator } = source;
		return encodedOrRefused(locator, given);
	}
	throw invalidChildrenQ(given);
}

/**
 * The locator as the jsonb text `_Q2_` binds — through the ONE serializer
 * (json_codec.ts encodeForJsonb), never a bare JSON.stringify: a client string
 * jsonb cannot hold (U+0000, a lone surrogate) is this family's refusal here,
 * not an internal error at the database.
 */
function encodedOrRefused(locator: Record<string, unknown>, given: unknown): string {
	try {
		return encodeForJsonb(locator);
	} catch {
		throw invalidChildrenQ(given);
	}
}

/** A q string as the JSON it must hold (builder_relation's decoder), else this family's refusal. */
function decodedOrRefused(text: string): unknown {
	try {
		return decodeRelationQString(text);
	} catch {
		throw invalidChildrenQ(text);
	}
}

/** The family's request.invalid, naming the q as it arrived. */
function invalidChildrenQ(given: unknown): DedaloError {
	const text = typeof given === 'string' ? given : JSON.stringify(given);
	return new DedaloError('request.invalid', {
		message: `relation_children search: invalid q ${JSON.stringify(text)?.slice(0, 200)} — q must be a locator; operators go in q_operator`,
		publicMessage:
			'Relation search q must be a locator; operators (*, !*, !=, !==) go in q_operator',
	});
}

/** The one parsed operator of a relation_children leaf. */
export type RelationChildrenOp =
	| 'empty'
	| 'notEmpty'
	| 'different'
	| 'strictDifferent'
	| 'references';

/**
 * THE relation_children classifier (see builder_string classifyString — same
 * law): '!*' neg(twin '*'); '!=' neq(has '*', twin "references child q");
 * '!==' neg(twin "references child q"); everything else pos. q is validated by
 * the builder when the twin renders (the same request.invalid either depth).
 */
export function classifyRelationChildren(
	rawQ: unknown,
	qOperator: string | null,
): Classified<RelationChildrenOp> {
	// the family's one vocabulary: an operator it does not have is refused (RDA-650)
	const operator = relationOperator(qOperator);
	if (operator === '!*') return { kind: 'neg', op: 'empty', twin: { q: null, qOperator: '*' } };
	if (operator === '*') return { kind: 'pos', op: 'notEmpty' };
	if (operator === '!=') {
		return {
			kind: 'neq',
			op: 'different',
			has: { q: null, qOperator: '*' },
			twin: { q: rawQ, qOperator: null },
		};
	}
	if (operator === '!==') {
		return { kind: 'neg', op: 'strictDifferent', twin: { q: rawQ, qOperator: null } };
	}
	return { kind: 'pos', op: 'references' };
}

/** Dispatch (PHP dispatch_relation_operator_sql :252-270). */
export async function buildRelationChildrenFragment(
	rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): Promise<BuilderResult> {
	if (context.table === 'matrix_time_machine') {
		throw new DedaloError('engine.uncovered_scope', {
			message:
				'relation_children search: no time-machine twin exists (matrix_time_machine has no relation column; PHP errors identically)',
		});
	}
	const targetParentTipo = await getRelatedParentTipo(context.tipo, context.sectionTipo);
	if (targetParentTipo === null) return false; // PHP :214-222 — clause dropped

	const { op } = classifyRelationChildren(rawQ, qOperator);
	const scan = childScan(context.fromTable ?? context.table, context.alias);
	const tokens: Record<string, unknown> = { _Q1_: targetParentTipo };
	if (op === 'empty') return fragment(`NOT EXISTS (${scan})`, tokens);
	if (op === 'notEmpty') return fragment(`EXISTS (${scan})`, tokens);

	tokens._Q2_ = normalizeRelationQ(rawQ);
	if (op === 'different') {
		return fragment(`EXISTS (${scan}) AND NOT EXISTS (${scan}${SPECIFIC_CHILD})`, tokens);
	}
	if (op === 'strictDifferent') {
		return fragment(`NOT EXISTS (${scan}${SPECIFIC_CHILD})`, tokens);
	}
	// default / '==' — "parent references child X" (PHP :522-535).
	return fragment(`EXISTS (${scan}${SPECIFIC_CHILD})`, tokens);
}
