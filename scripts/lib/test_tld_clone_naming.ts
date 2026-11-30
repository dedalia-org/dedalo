/**
 * How a cloned DIFFUSION DATABASE is named in the generic `test` TLD (RCX-056,
 * WC-2026-11-30-test-tld-clone-database-names) — the ONE rule, read by the
 * clone script (scripts/clone_into_test_tld.ts cloneTerm) and by its gate
 * (test/unit/test_tld_ontology_gate.test.ts).
 *
 * WHY. A diffusion `database` node's name is not display text: it is the
 * MariaDB database the element publishes into (diffusion_graph.ts /
 * plan/virtual_tree.ts read it through nameOrLabelOf). A clone keeps its
 * source's domain (its element's parent is the install's domain node, never
 * cloned), so a verbatim clone of `oh88` ('web_default') under `dd348` made the
 * suite element `test6868` publish into the SAME database and table as the
 * shipped `oh63` — two sections, one `(section_id, lang)`-keyed table, each
 * overwriting and deleting the other's records. A tipo-derived prefix cannot
 * equal any installation's database name (the same law as the cloned domain
 * term, genericDomainTerm).
 */

/** `<target tipo>_<source name>` — deterministic, a valid SQL identifier when the source is. */
export function clonedDatabaseName(targetTipo: string, sourceName: string): string {
	return `${targetTipo}_${sourceName}`;
}

/** A name already in the cloned form for `targetTipo` (the gate's law). */
export function isClonedDatabaseName(targetTipo: string, name: string): boolean {
	return name.startsWith(`${targetTipo}_`);
}

/** Every language of a cloned database node's term, renamed. */
export function clonedDatabaseTerm(
	term: Record<string, string> | null,
	targetTipo: string,
): Record<string, string> | null {
	if (term === null) return null;
	const out: Record<string, string> = {};
	for (const [lang, value] of Object.entries(term))
		out[lang] = clonedDatabaseName(targetTipo, value);
	return out;
}
