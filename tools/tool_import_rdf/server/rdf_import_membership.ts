/**
 * tool_import_rdf — THE MEMBERSHIP CHECK (RCD-50, the RDF door): every op of a
 * plan writes a component into a record of ONE section, and that component
 * must be a member of it (src/core/tools/import_section_members.ts, the law
 * the CSV and mapped-record doors apply). An external ontology node that maps
 * a predicate to a component the record's section does not carry — or a
 * caller record of another section than the class maps — would otherwise
 * write an invisible key a global admin's level 3 lets through the write door.
 *
 * Asked BEFORE anything is looked up, fetched, created or written, beside the
 * target check (rdf_import_prune.ts, `pruneWritable` runs both): a foreign op
 * is SKIPPED with the membership sentence (`request.invalid_data`), the run
 * goes on — the RDF door's per-op contract, where the CSV door refuses a file.
 * A term whose identifier component is foreign, or an intermediate through a
 * foreign portal, is a record that could never be found again: it is not
 * created, and every op on it is skipped as depending on it; a term only a
 * foreign link reaches dies with it (the same pruning tail as off-target).
 *
 * The section of the written record: the caller's for a `caller` target, the
 * plan's `section_tipo` otherwise (the term's / intermediate's own section).
 */

import type { Principal } from '../../../src/core/security/permissions.ts';
import {
	foreignComponentSentence,
	foreignComponentTipos,
} from '../../../src/core/tools/import_section_members.ts';
import type { RdfImportOp } from './rdf_import_plan.ts';
import {
	hostSection,
	type PrunedSkip,
	type PruneVerdicts,
	pruneByVerdicts,
	pruneOffTarget,
} from './rdf_import_prune.ts';

/** The refusal a foreign component stands for (the membership law's code). */
export const FOREIGN_COMPONENT_CODE = 'request.invalid_data';

/** The (section, component) an op writes, or null for a skip op (it writes nothing). */
function writtenPair(
	op: RdfImportOp,
	callerSection: string,
): { section: string; tipo: string } | null {
	if (op.op === 'skip') return null;
	if (op.op === 'find_or_create')
		return { section: op.section_tipo, tipo: op.match_component_tipo };
	return { section: hostSection(op.target, op, callerSection), tipo: op.component_tipo };
}

/**
 * section → the DISTINCT tipos the plan writes there. RCY-054 (delta re-audit
 * 2026-12): the list was rebuilt by spread for every op (`[...list, tipo]`) —
 * the whole array copied per op, Θ(n²) in the op count, twice per IRI before
 * any op bound — a 50k-link document held the event loop ~4.5 s per prune.
 * Each section's tipos now go into ONE Set (the membership check dedups them
 * anyway): O(1) per op.
 */
function pairsBySection(
	ops: readonly RdfImportOp[],
	callerSection: string,
): Map<string, Set<string>> {
	const bySection = new Map<string, Set<string>>();
	for (const op of ops) {
		const pair = writtenPair(op, callerSection);
		if (pair === null) continue;
		let tipos = bySection.get(pair.section);
		if (tipos === undefined) {
			tipos = new Set();
			bySection.set(pair.section, tipos);
		}
		tipos.add(pair.tipo);
	}
	return bySection;
}

/** `${section}\0${tipo}` of every written pair that is not a member of its section. */
async function foreignPairs(
	ops: readonly RdfImportOp[],
	callerSection: string,
	principal: Principal,
): Promise<Set<string>> {
	const foreign = new Set<string>();
	for (const [section, tipos] of pairsBySection(ops, callerSection)) {
		for (const tipo of await foreignComponentTipos(tipos, section, principal)) {
			foreign.add(`${section}\u0000${tipo}`);
		}
	}
	return foreign;
}

/** Every op of `ops` that writes a foreign component, with the operator's reason. */
async function foreignVerdicts(
	ops: readonly RdfImportOp[],
	callerSection: string,
	principal: Principal,
): Promise<PruneVerdicts> {
	const foreign = await foreignPairs(ops, callerSection, principal);
	const verdicts = new Map<RdfImportOp, string>();
	for (const op of ops) {
		const pair = writtenPair(op, callerSection);
		if (pair === null || !foreign.has(`${pair.section}\u0000${pair.tipo}`)) continue;
		const sentence = foreignComponentSentence(pair.tipo, pair.section);
		verdicts.set(op, `${sentence} — ontology ${op.ontology_tipo} maps it; fix the ontology node`);
	}
	return verdicts;
}

/** The ops without those writing a component outside its record's section. */
export async function pruneForeign(
	ops: readonly RdfImportOp[],
	callerSection: string,
	principal: Principal,
): Promise<{ ops: RdfImportOp[]; skipped: PrunedSkip[] }> {
	const verdicts = await foreignVerdicts(ops, callerSection, principal);
	return pruneByVerdicts(ops, verdicts, FOREIGN_COMPONENT_CODE);
}

/**
 * THE PRE-WRITE CHECKS of a plan, in order: the target check (an edge into a
 * section its component does not target), then the membership check (a
 * component outside its record's section). Both skip, never throw.
 */
export async function pruneWritable(
	ops: readonly RdfImportOp[],
	callerSection: string,
	principal: Principal,
): Promise<{ ops: RdfImportOp[]; skipped: PrunedSkip[] }> {
	const onTarget = await pruneOffTarget(ops, callerSection);
	const members = await pruneForeign(onTarget.ops, callerSection, principal);
	return { ops: members.ops, skipped: [...onTarget.skipped, ...members.skipped] };
}
