/**
 * The sources of a table's `parser_global::merge_columns` fields (search_data).
 *
 * The parser names its sources by FIELD TIPO (`options.columns`). A `table_alias` inherits the
 * real table's merge field, and may replace one of its sources with a field of its own: the
 * inherited tipo is then no field of the plan, and the merged column lost that value without a
 * word (RDA-813). The section plan carries the replacement (old tipo → new tipo), which the
 * resolver reads each source through. A source that names no field of the table at all is said
 * in the compile report.
 */

import type { FieldPlan, SectionPlan } from './types.ts';
import type { OntologyIndex, VirtualTreeNode } from './virtual_tree.ts';

const MERGE_COLUMNS = 'parser_global::merge_columns';

/** The field tipos one ontology parser property merges ([] when it merges none). */
function mergeSourcesOf(parser: unknown): string[] {
	const steps = (Array.isArray(parser) ? parser : [parser]) as {
		fn?: unknown;
		options?: { columns?: unknown };
	}[];
	const columns = steps.find((step) => step?.fn === MERGE_COLUMNS)?.options?.columns ?? [];
	return (Array.isArray(columns) ? columns : [columns]).map(String);
}

/**
 * The replacements the section's merge fields read through (absent when it has none), and a
 * `merge-source-unknown:<source>@<field>` warning per source that is no field of the table.
 */
export async function compileMergeSources(
	index: Pick<OntologyIndex, 'nodeOf'>,
	tableNode: Pick<VirtualTreeNode, 'replacedChildren'>,
	fields: readonly FieldPlan[],
	warnings: string[],
): Promise<Pick<SectionPlan, 'replacedFields'>> {
	const replaced = tableNode.replacedChildren ?? {};
	const known = new Set([...fields.map((field) => field.id), ...Object.keys(replaced)]);
	for (const field of fields) {
		const process = (await index.nodeOf(field.id))?.properties?.process as
			| { parser?: unknown }
			| undefined;
		for (const source of mergeSourcesOf(process?.parser)) {
			if (!known.has(source)) warnings.push(`merge-source-unknown:${source}@${field.id}`);
		}
	}
	return Object.keys(replaced).length === 0 ? {} : { replacedFields: replaced };
}
