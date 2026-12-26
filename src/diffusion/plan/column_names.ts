/**
 * The names of a published table's columns: one name, one column. Asked by the
 * two compilers of a table's anatomy — a section's own table (compile.ts) and a
 * global table (global_tables.ts, RDA-834).
 */

import type { FieldPlan } from './types.ts';

/** Columns every published SQL table already has: no field may take their name. */
const RESERVED_SQL_COLUMNS: ReadonlySet<string> = new Set(['section_id', 'lang']);

/**
 * One name, one column (RDA-487, RDA-570). A table created with a name twice is refused by
 * MariaDB (errno 1060) and blocks every table of the element; a file format answers it with the
 * last field's value in both places. Refused here, naming the field nodes: which of them the
 * column is meant to be is the ontology's to say. MariaDB compares column names without case, a
 * file keeps them verbatim. An alias's own field already replaced the one it inherits
 * (virtual_tree.ts), and `exclude_column` fields emit nothing.
 */
export function columnNameErrors(
	where: string,
	fields: readonly Pick<FieldPlan, 'id' | 'columnName' | 'excludeColumn'>[],
	sqlTarget: boolean,
): string[] {
	const published = fields.filter((field) => field.excludeColumn !== true);
	return [
		...(sqlTarget ? reservedNameErrors(where, published) : []),
		...sharedNameErrors(where, published, sqlTarget),
	];
}

function reservedNameErrors(
	where: string,
	fields: readonly Pick<FieldPlan, 'id' | 'columnName'>[],
): string[] {
	return fields
		.filter((field) => RESERVED_SQL_COLUMNS.has(field.columnName.toLowerCase()))
		.map(
			(field) =>
				`${where}: field '${field.id}' is named '${field.columnName}', a column every published table already has — rename it in the ontology`,
		);
}

function sharedNameErrors(
	where: string,
	fields: readonly Pick<FieldPlan, 'id' | 'columnName'>[],
	sqlTarget: boolean,
): string[] {
	const byName = new Map<string, { columnName: string; ids: string[] }>();
	for (const field of fields) {
		const key = sqlTarget ? field.columnName.toLowerCase() : field.columnName;
		const same = byName.get(key) ?? { columnName: field.columnName, ids: [] };
		same.ids.push(field.id);
		byName.set(key, same);
	}
	return [...byName.values()]
		.filter(({ ids }) => ids.length > 1)
		.map(
			({ columnName, ids }) =>
				`${where}: fields ${ids.map((id) => `'${id}'`).join(', ')} all publish the column '${columnName}' — give each its own name in the ontology`,
		);
}
