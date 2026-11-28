/**
 * THE WRITE-SECTION SCOPE (audit RCD-30, WC-2026-11-28-mcp-write-scope-children)
 * — the runtime half of the agent/MCP write allowlist
 * (DEDALO_MCP_WRITE_SECTIONS / DEDALO_AGENT_WRITE_SECTIONS).
 *
 * WHY A SCOPE. The registry (`ai/mcp/registry.ts runTool`) checks the section a
 * write tool NAMES. A write can touch records the input never names: a save on
 * a component_relation_children field is a set of saves on each CHILD record
 * (relations/children_write.ts), and a child may live in another section of the
 * same table (every hierarchy virtual section shares matrix_hierarchy and
 * hierarchy36). With allowlist [A], clearing the children of an A term
 * rewrote the parent pointers of records in an excluded section B. The scope
 * carries the allowlist down to the door that DISCOVERS those records, under its
 * own lock, so the check is exact (no pre-flight read that a concurrent write
 * could stale).
 *
 * A RESTRICTION, never a bypass (REQUEST_ISOLATION rule 4 is about bypasses):
 * outside the scope nothing is narrowed (the human API, imports, jobs), inside it
 * a section absent from the set is refused. An EMPTY set narrows to nothing, the
 * same reading runTool gives it. ALS, not a module flag: concurrent requests of
 * this process never share it. No exit: code inside the scope cannot leave it.
 *
 * DOORS THAT ASK IT: children write-through (children_write.ts), duplicate
 * re-mint (duplicate_record.ts), inverse-reference rewrite (delete_record.ts),
 * dataframe delete policy (dataframe.ts), and the TLD-uninstall cascade of a
 * registry delete (ontology_delete.ts deleteOntologyMains: caller section,
 * ontology35 and `<tld>0` as declared, before the first lock). NOT bounded:
 * observer propagation and the nested post-commit frame cascade
 * (WC-2026-11-28-write-scope-inverse-frames).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { DedaloError } from '../errors/dedalo_error.ts';

const writeSectionStore = new AsyncLocalStorage<ReadonlySet<string>>();

/** Run `fn` with writes narrowed to `sections` for its whole async tree. */
export function runWithWritableSections<T>(sections: ReadonlySet<string>, fn: () => T): T {
	return writeSectionStore.run(new Set(sections), fn);
}

/**
 * Refuse a write into `sectionTipo` when a write-section scope is in force and
 * does not hold it (`perm.section_not_writable`, the allowlist's own code).
 */
export function assertSectionInWriteScope(sectionTipo: string, door: string): void {
	const sections = writeSectionStore.getStore();
	if (sections === undefined || sections.has(sectionTipo)) return;
	throw new DedaloError('perm.section_not_writable', {
		message: `${door}: ${sectionTipo} is outside the write-section allowlist of this request`,
		coordinates: { section_tipo: sectionTipo },
	});
}
