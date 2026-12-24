/**
 * tool_import_rdf — a linked term's EQUIVALENTS: the other identifiers its own
 * description writes into its match component (decision 2026-10-02). One reading
 * for a term that was FETCHED (rdf_import_run.ts, before its second lookup) and
 * for one the document itself describes (rdf_import_execute.ts, before the claims
 * and the lookup — RDA-742: an inline term was looked up by its own IRI alone, so
 * a record holding its equivalent got a duplicate).
 *
 * Pure: reads the operation list, writes nothing, keeps no state.
 */

import { itemAsText } from '../../../src/core/tools/import_code_lookup.ts';
import type { RdfFindOrCreateOp, RdfImportOp, RdfSetOp } from './rdf_import_plan.ts';

/**
 * The term's OTHER identifiers: every value its own plan writes into its match
 * component (the ontology decides what identifies a record of the class — on
 * the live Nomisma mapping, `skos:exactMatch`), its own identifier excluded.
 */
export function equivalentsOf(op: RdfFindOrCreateOp, ops: readonly RdfImportOp[]): string[] {
	const values = ops
		.filter((candidate) => writesIdentity(candidate, op))
		.flatMap((set) => (set as RdfSetOp).value.map((item) => itemAsText(item) ?? ''));
	const own = new Set(['', op.match_value.trim()]);
	return [...new Set(values)].filter((value) => !own.has(value));
}

/**
 * An IRI is an identifier; a text is one only in the language the term is matched by. A
 * legend's or a design's TRANSLATION goes into the same component and identifies nothing:
 * two records may share it (RDA-1502).
 */
function writesIdentity(candidate: RdfImportOp, op: RdfFindOrCreateOp): boolean {
	return (
		candidate.op === 'set' &&
		candidate.target.kind === 'found_or_created' &&
		candidate.target.key === op.key &&
		candidate.component_tipo === op.match_component_tipo &&
		(op.match_model === 'component_iri' || candidate.lang === op.match_lang)
	);
}

/**
 * The ops with every find_or_create carrying the equivalents its own set ops
 * name, beside those it already had. One pass over the ops, however many terms.
 */
export function withEquivalents(ops: readonly RdfImportOp[]): RdfImportOp[] {
	const setsOf = new Map<string, RdfImportOp[]>();
	for (const op of ops) {
		if (op.op !== 'set' || op.target.kind !== 'found_or_created') continue;
		const sets = setsOf.get(op.target.key);
		if (sets === undefined) setsOf.set(op.target.key, [op]);
		else sets.push(op);
	}
	return ops.map((op) => {
		if (op.op !== 'find_or_create') return op;
		const named = equivalentsOf(op, setsOf.get(op.key) ?? []);
		if (named.length === 0) return op;
		const all = new Set([...(op.match_equivalents ?? []), ...named]);
		return { ...op, match_equivalents: [...all] };
	});
}
