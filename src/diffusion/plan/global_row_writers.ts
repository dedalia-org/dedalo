/**
 * ONE WRITER PER GLOBAL ROW (RCD-13, WC-2026-11-28-global-row-one-writer).
 *
 * A global table row is keyed `<section_tipo>_<section_id>` (core/
 * diffusion_bridge/global_tables.ts globalRowKey): nothing in the key names
 * the element or the table that wrote it, and the sql writer refreshes it
 * delete-then-insert (writers/mariadb_sql.ts writeRows). The physical table is
 * (MariaDB database, global table NAME) — elements whose databases resolve to
 * one name share it. So when ANOTHER element of the domain, in the SAME
 * database, publishes the SAME section through a DIFFERENT source table whose
 * maps reach the same global table name, both write one row and the last
 * publish wins: a carrier lacking an alias-only source writes NULL over what
 * the alias wrote (project/global_table.ts), provenance flips, and a withdraw
 * through one element deletes the row the other still publishes. Nothing at
 * run time can see it (the row is present, no drift).
 *
 * The compile refuses the element instead (plan/global_tables.ts failure
 * policy: an ontology defect is fixed, never published as a race). Each
 * element of the pair is refused on its own compile, naming the other writer.
 * Writer identity is the source table NODE (tipo), never its name: the global
 * row's content is decided per carrier tipo (project/global_table.ts compares
 * `sourceCarriers` against `section.tableTipo`) and by the node's own fields
 * and maps, so two nodes sharing one label are still two writers (an alias
 * relabelled to its real table's name, two reals with one name and different
 * maps). Only the SAME node reached by two elements (a diffusion_element_alias
 * resolving to its real element's table) is one writer and passes.
 *
 * Scope: the domain tree (the one the install publishes — the carriers'
 * scope, compile.ts globalTableCarriersOf).
 */

import { isMariadbTargetFormat } from './formats.ts';
import { globalTableMapsOfNode, globalTableNamesOf } from './global_tables.ts';
import { isValidSqlIdentifier, sanitizeSqlName } from './identifier.ts';
import type { SectionPlan } from './types.ts';
import {
	DIFFUSION_ELEMENT_MODELS,
	getDatabaseNameForElement,
	getSectionNodeForElement,
	getSectionsForElement,
	type VirtualDiffusionTree,
	type VirtualTreeNode,
} from './virtual_tree.ts';

/** The writer this element claims for one (section, global table name). */
interface Claim {
	section: SectionPlan;
	globalName: string;
}

/** The sanitized SQL name of a label (null = a name the compile refuses anyway). */
export function sqlNameOf(label: string | null): string | null {
	const name = sanitizeSqlName(label ?? '');
	return isValidSqlIdentifier(name) ? name : null;
}

function claimKey(sectionTipo: string, globalName: string): string {
	return `${sectionTipo}\u0000${globalName}`;
}

/** Every (section, global table name) this element's compiled plan writes. */
function claimsOf(sections: readonly SectionPlan[]): Map<string, Claim> {
	const claims = new Map<string, Claim>();
	for (const section of sections) {
		for (const global of section.globalTables ?? []) {
			const globalName = global.schema.tableName;
			claims.set(claimKey(section.sectionTipo, globalName), { section, globalName });
		}
	}
	return claims;
}

/** The OTHER table-format elements of the domain whose database resolves to `database`. */
export function otherElementsInDatabase(
	tree: VirtualDiffusionTree,
	elementTipo: string,
	database: string,
): string[] {
	return tree.nodes
		.filter(
			(node) =>
				DIFFUSION_ELEMENT_MODELS.has(node.model) &&
				node.tipo !== elementTipo &&
				isMariadbTargetFormat(
					(node.properties?.diffusion as { type?: string } | undefined)?.type,
				) &&
				sqlNameOf(getDatabaseNameForElement(tree, node.tipo)) === database,
		)
		.map((node) => node.tipo);
}

/** One section table node of another element that writes a shared global table. */
interface GlobalCoWriter {
	sectionTipo: string;
	node: VirtualTreeNode;
	/** The shared global tables its maps name. */
	globalNames: string[];
}

/** Every section node of another element in `database` that writes a global table `sections` write. */
export async function globalCoWriters(
	tree: VirtualDiffusionTree,
	elementTipo: string,
	database: string,
	sections: readonly SectionPlan[],
): Promise<GlobalCoWriter[]> {
	const own = new Set([...claimsOf(sections).values()].map((claim) => claim.globalName));
	if (own.size === 0) return [];
	const writers: GlobalCoWriter[] = [];
	for (const { sectionTipo, node } of otherSectionNodes(tree, elementTipo, database)) {
		const maps = await globalTableMapsOfNode(tree.index, node);
		const names = await globalTableNamesOf(tree.index, maps);
		const globalNames = names.filter((name) => own.has(name));
		if (globalNames.length > 0) writers.push({ sectionTipo, node, globalNames });
	}
	return writers;
}

/** The section table nodes of the other elements of `database`, each with its element. */
function otherSectionNodes(
	tree: VirtualDiffusionTree,
	elementTipo: string,
	database: string,
): { other: string; sectionTipo: string; node: VirtualTreeNode }[] {
	return otherElementsInDatabase(tree, elementTipo, database).flatMap((other) =>
		getSectionsForElement(tree, other).flatMap((sectionTipo) => {
			const node = getSectionNodeForElement(tree, other, sectionTipo);
			return node === null ? [] : [{ other, sectionTipo, node }];
		}),
	);
}

function conflictLine(
	claim: Claim,
	database: string,
	other: string,
	node: VirtualTreeNode,
): string {
	const own = claim.section;
	return (
		`global table '${claim.globalName}' in database '${database}': section '${own.sectionTipo}' has two writers — ` +
		`table '${own.tableName}' (${own.tableTipo}) of this element and table '${sqlNameOf(node.label)}' ` +
		`(${node.tipo}) of element '${other}'; one global row (<section_tipo>_<section_id>) would be ` +
		`overwritten by whichever publishes last (columns only one carries → NULL). Give the elements ` +
		`different databases, or keep the global map on one of the tables`
	);
}

/** The conflict lines one other element's section node raises against `claims`. */
async function conflictsOfNode(
	tree: VirtualDiffusionTree,
	claims: ReadonlyMap<string, Claim>,
	database: string,
	other: string,
	sectionTipo: string,
	node: VirtualTreeNode,
): Promise<string[]> {
	const maps = await globalTableMapsOfNode(tree.index, node);
	const lines: string[] = [];
	for (const globalName of await globalTableNamesOf(tree.index, maps)) {
		const claim = claims.get(claimKey(sectionTipo, globalName));
		if (claim === undefined || claim.section.tableTipo === node.tipo) continue;
		lines.push(conflictLine(claim, database, other, node));
	}
	return lines;
}

/**
 * The compile errors of RCD-13: one line per (section, global table) this
 * element writes that another element of the same database also writes
 * through a different source table node. [] when the element writes no global table.
 */
export async function globalRowWriterErrors(
	tree: VirtualDiffusionTree,
	elementTipo: string,
	database: string,
	sections: readonly SectionPlan[],
): Promise<string[]> {
	const claims = claimsOf(sections);
	if (claims.size === 0) return [];
	const errors: string[] = [];
	for (const { other, sectionTipo, node } of otherSectionNodes(tree, elementTipo, database)) {
		errors.push(...(await conflictsOfNode(tree, claims, database, other, sectionTipo, node)));
	}
	return [...new Set(errors)];
}
