/**
 * ONE OWNER SECTION PER SOURCE TABLE (RCX-056).
 *
 * A published source table is keyed `(section_id, lang)` — it carries no
 * section_tipo column (targets/mariadb/sql_generator.ts) — and every door that
 * acts on it addresses rows by section_id alone: the upsert (ON DUPLICATE KEY
 * UPDATE), the record-delete door (`DELETE … WHERE section_id IN (…)`), the
 * public-tier reconcile scan and the media-index marker rebuild. So when two
 * SECTIONS publish to one (database, table) — two table nodes whose labels
 * sanitize to one name, or a table_alias renamed to its real table's name —
 * section B's record 5 overwrites section A's record 5, and deleting B/5
 * removes A/5 from the public site while its ledger still says published.
 *
 * The compile refuses the element instead (an ontology defect is fixed, never
 * published as a race): within the element, and across the other table-format
 * elements of the domain whose database resolves to the same name (the walk
 * global_row_writers.ts already does for global rows). Each element of a pair
 * is refused on its own compile, naming the other claimant. The SAME section
 * reaching one table through two elements is one owner and passes (its rows
 * are its own); the runtime doors read the same rule from the target map
 * (core/diffusion_bridge/diffusion_graph.ts markSharedSourceTables).
 */

import { otherElementsInDatabase, sqlNameOf } from './global_row_writers.ts';
import type { SectionPlan } from './types.ts';
import {
	getSectionNodeForElement,
	getSectionsForElement,
	type VirtualDiffusionTree,
} from './virtual_tree.ts';

/** A claim on one table: the section and the table node that writes it. */
interface Claim {
	sectionTipo: string;
	tableTipo: string;
	element: string;
}

function claimLabel(claim: Claim): string {
	return `section '${claim.sectionTipo}' (table node ${claim.tableTipo}, element '${claim.element}')`;
}

function collisionLine(database: string, table: string, a: Claim, b: Claim): string {
	return (
		`table '${table}' in database '${database}' is claimed by two sections — ${claimLabel(a)} and ` +
		`${claimLabel(b)}; its rows are keyed (section_id, lang) only, so one section's publish ` +
		`overwrites the other's record and its delete removes it. Give each section its own table ` +
		`name, or publish the two sections from different databases`
	);
}

/** This element's own claims, by table name; within-element collisions go to `errors`. */
function ownClaims(
	elementTipo: string,
	database: string,
	sections: readonly SectionPlan[],
	errors: string[],
): Map<string, Claim> {
	const claims = new Map<string, Claim>();
	for (const section of sections) {
		const claim = {
			sectionTipo: section.sectionTipo,
			tableTipo: section.tableTipo,
			element: elementTipo,
		};
		const held = claims.get(section.tableName);
		if (held === undefined) claims.set(section.tableName, claim);
		else if (held.sectionTipo !== claim.sectionTipo)
			errors.push(collisionLine(database, section.tableName, held, claim));
	}
	return claims;
}

/**
 * The compile errors of RCX-056: one line per source table of this element
 * that another section also writes in the same database. [] when the element
 * writes no table, or every table has one owner section.
 */
export function sourceTableOwnerErrors(
	tree: VirtualDiffusionTree,
	elementTipo: string,
	database: string,
	sections: readonly SectionPlan[],
): string[] {
	const errors: string[] = [];
	const claims = ownClaims(elementTipo, database, sections, errors);
	for (const other of otherElementsInDatabase(tree, elementTipo, database)) {
		for (const sectionTipo of getSectionsForElement(tree, other)) {
			const line = foreignClaimLine(tree, claims, database, other, sectionTipo);
			if (line !== null) errors.push(line);
		}
	}
	return [...new Set(errors)];
}

/** The collision another element's (section → table) raises against `claims`, or null. */
function foreignClaimLine(
	tree: VirtualDiffusionTree,
	claims: ReadonlyMap<string, Claim>,
	database: string,
	other: string,
	sectionTipo: string,
): string | null {
	const node = getSectionNodeForElement(tree, other, sectionTipo);
	if (node === null) return null;
	const name = sqlNameOf(node.label);
	const held = name === null ? undefined : claims.get(name);
	if (name === null || held === undefined || held.sectionTipo === sectionTipo) return null;
	return collisionLine(database, name, held, { sectionTipo, tableTipo: node.tipo, element: other });
}
