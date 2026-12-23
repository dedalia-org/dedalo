/**
 * component_relation_index SEARCH builder — the computed-inverse pipeline
 * (PHP trait.search_component_relation_index.php). Only `*` (indexed) and
 * `!*` (orphan) exist; any other operator or a value has no clause here (`false`),
 * which search/leaf_law.ts refuses (PHP dropped it and listed the whole section).
 *
 * `*`  → the searched section's records that ARE the target of a locator the
 *        component lists;
 * `!*` → the ones that are not.
 *
 * WHICH LOCATORS is the component's own inverse question (RDA-588), resolved by
 * the door its cell and the tree badge read (locator_source.ts
 * relationIndexQuestion): `config_relation.relation_type` (dd96, indexation, when
 * it declares none; tch60 declares dd151) and the target sections of its
 * request_config ('all' when it has none). Asked as dd96 from anywhere, `!*` on
 * such a component answered records whose cell is full.
 *
 * ONE UNCORRELATED SEMI-JOIN, NOT A MATERIALISED ID LIST (audit PERF-05). The
 * port previously reproduced PHP's shape literally: fetch EVERY inverse
 * reference into the process, dedup the referenced ids in JS, and inline them
 * into the statement TEXT as intval'd literals (`… IN (1,2,3,…)`). On a museum
 * corpus that is the whole indexation table on the wire and a megabyte-class
 * SQL string that no plan cache can ever reuse — for a set the database can
 * hash in place. The `intval'd LITERALS exactly like PHP` note this header used
 * to carry was a parity argument for an oracle that is dead: the ROWS the two
 * shapes select are identical (`x IN (…)` over the same id set), so this is a
 * PLAN change, not a wire change, and it needs no wire-contract entry.
 *
 * The empty cases need no special-casing either, which is why PHP's `1=0` /
 * `1=1` branches are gone rather than translated: an empty semi-join makes
 * `IN` false for every row and `NOT IN` true for every row, all by itself.
 * `NOT IN` is NULL-safe here — target_section_id is NOT NULL in the DDL, and
 * the subselect says so explicitly rather than trusting it.
 *
 * SCOPE, DELIBERATELY: this emits a PREDICATE, not a result set. It is ANDed
 * into the caller's own already-scoped search (buildSearchSql applies the
 * projects filter around it), so it must see every reference — a
 * principal-scoped subselect would hide records from their own owner. (This is
 * the reasoning the AUTHZ-05 door registry carried while this file reached the
 * inverse scan through search_related; the scan is gone, the reasoning is not.)
 *
 * The single-engine guard stays: matrix_relation_index is the ONLY relation
 * engine since the flat-function retirement, so an uncovered instance fails
 * LOUDLY (requireRelationIndex) instead of quietly answering from nothing.
 * NO _tm twin exists — matrix_time_machine searches throw loudly.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { type BuilderContext, type BuilderResult, type Classified, fragment } from './types.ts';

/** The one parsed operator of a relation_index leaf. */
export type RelationIndexOp = 'indexed' | 'orphan' | 'none';

/**
 * THE relation_index classifier (see builder_string classifyString — same
 * law): '!*' neg(twin '*'); '*' pos; any other operator has no clause (refused, leaf_law.ts).
 */
export function classifyRelationIndex(
	_rawQ: unknown,
	qOperator: string | null,
): Classified<RelationIndexOp> {
	if (qOperator === '!*') return { kind: 'neg', op: 'orphan', twin: { q: null, qOperator: '*' } };
	if (qOperator === '*') return { kind: 'pos', op: 'indexed' };
	return { kind: 'pos', op: 'none' };
}

export async function buildRelationIndexFragment(
	_rawQ: unknown,
	qOperator: string | null,
	context: BuilderContext,
): Promise<BuilderResult> {
	if (context.table === 'matrix_time_machine') {
		throw new DedaloError('engine.uncovered_scope', {
			message:
				'relation_index search: no time-machine twin exists (PHP has none; the computed-inverse scan targets live relation columns)',
		});
	}
	const { op } = classifyRelationIndex(_rawQ, qOperator);
	if (op === 'none') return false; // PHP :135-149

	// NO section guard (RCZ-101): the predicate is keyed on the ROW (below), so a
	// path step that omits section_tipo needs none — the old `return false` dropped
	// the leaf silently, and under $and an "orphans only" search widened to the
	// whole section (feeding list, count and every bulk tool).

	// The coverage gate keeps the strength the retired scan had: EVERY
	// relation-capable table, not just the searched one — the locators
	// pointing at this section are owned by records in any of them.
	const [{ getRelationTables }, { requireRelationIndex }, { relationIndexQuestion }] =
		await Promise.all([
			import('../search_related.ts'),
			import('../search_store.ts'),
			import('../../relations/locator_source.ts'),
		]);
	await requireRelationIndex(await getRelationTables());
	const question = await relationIndexQuestion(context.tipo, context.sectionTipo);

	// Keyed on the row's FULL identity (RCX-281), never the client-declared
	// path section: a multi-section search (or a hop admitting several
	// sections) marked a record "indexed" because a same-id record of the
	// declared section was. Correlated on (type, target_section_tipo,
	// target_section_id) — matrix_relation_index_type_idx answers it per row.
	const tokens: Record<string, unknown> = { _Qri1_: question.relationType };
	let pointingSections = '';
	if (question.targetSections !== 'all') {
		tokens._Qri2_ = `{${[...new Set(question.targetSections)].join(',')}}`;
		pointingSections = ' AND ri.section_tipo = ANY(_Qri2_::text[])';
	}
	const referenced =
		'SELECT 1 FROM matrix_relation_index ri ' +
		`WHERE ri.type = _Qri1_::text AND ri.target_section_tipo = ${context.alias}.section_tipo ` +
		`AND ri.target_section_id = ${context.alias}.section_id${pointingSections}`;
	return fragment(`${op === 'indexed' ? 'EXISTS' : 'NOT EXISTS'} (${referenced})`, tokens);
}
