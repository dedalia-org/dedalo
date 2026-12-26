/**
 * The DECLARED format of a published column (RDA-439): what the engine tells the publication
 * APIs about its own TEXT columns, so that a reader never has to guess from a cell whether it
 * is JSON (`["1","2"]`, `[12]` as a list of ids) or text (`[12]`, a catalogued date). Stored
 * under `column_formats` in the `publication_schema` row (compile.ts buildPublicationSchema),
 * read by publication/server_api/v2/src/db/column-formats.ts.
 *
 * - A section table's column: its field's resolved `output_format` (FieldPlan.outputFormat —
 *   the ontology's, or 'json' for a relation). A field with none is text when it publishes
 *   text components as they are; any other (a component_iri, component_date or
 *   component_geolocation, whose stored value is an object the engine writes as JSON) is NOT
 *   declared: the ontology says nothing and the engine invents nothing.
 * - A global table's column: its own `output_format`, else what its `columns_map` items write
 *   (project/global_table.ts): a joined string is text, a list of several sources is JSON, one
 *   source keeps the source column's format — the format its cells are READ by too, compiled
 *   into the map (withSourceFormats): what is declared is what is stored. The provenance `link`
 *   is JSON, the rest text.
 *   The table is shared by every element of the database that maps a section into it, so the
 *   declaration is decided over ALL of them (`coWriters`, RDA-1771), never over the running
 *   element alone: writers that disagree on one global column declare nothing for it, and a
 *   column only another element fills keeps that element's format. While one of those elements
 *   does not compile (`null` in `coWriters`), a column no other fills is not declared at all.
 */

import { getFlatValueFamily } from '../../core/components/registry.ts';
import { tableColumnFields } from '../targets/mariadb/sql_generator.ts';
import type {
	FieldPlan,
	GlobalColumnMap,
	GlobalSourceFormat,
	GlobalTablePlan,
	ResolveStep,
	SectionPlan,
} from './types.ts';

/** The `publication_schema` key the declarations are stored under. */
export const COLUMN_FORMATS_KEY = 'column_formats';

type PublishedColumnFormat = 'json' | 'text';

/**
 * table → column → format, names in lower case (the reader compares without case, as MariaDB
 * does). null = this publication declares nothing for the column: stored as such, because the
 * row is merged column by column and a withdrawn declaration must not outlive the ontology's.
 */
export type ColumnFormats = Record<string, Record<string, PublishedColumnFormat | null>>;

/** A text component published as it is stored: its value is a string or a number. */
function isTextStep(step: ResolveStep): boolean {
	if (step.kind !== 'component' || step.fn !== undefined) return false;
	return ['string', 'section_id'].includes(getFlatValueFamily(step.model) ?? '');
}

/** The field's format; null = nothing declares it. */
function formatOf(field: FieldPlan): PublishedColumnFormat | null {
	if (field.outputFormat !== undefined) return field.outputFormat === 'json' ? 'json' : 'text';
	return field.transform.length === 0 && field.sourceChain.every(isTextStep) ? 'text' : null;
}

/** How a global table reads one source column of this section's rows. */
function sourceFormatOf(fields: readonly FieldPlan[], source: string): GlobalSourceFormat {
	if (source === 'section_id' || source === 'lang') return 'text'; // automatic, never a field
	const field = fields.find((candidate) => candidate.columnName === source);
	if (field?.outputFormat === 'int') return 'number';
	return field === undefined ? null : formatOf(field);
}

/** The compiled global tables with every map item's `sourceFormats` decided. */
export function withSourceFormats(
	fields: readonly FieldPlan[],
	globalTables: readonly GlobalTablePlan[],
): GlobalTablePlan[] {
	return globalTables.map((global) => ({
		...global,
		columnsMap: global.columnsMap.map((map) => ({
			...map,
			sourceFormats: map.sourceColumns.map((source) => sourceFormatOf(fields, source)),
		})),
	}));
}

/** What a copy of one source states: its own format; a number is stored as its digits. */
function copiedFormat(source: GlobalSourceFormat): PublishedColumnFormat | null {
	return source === 'number' ? 'text' : source;
}

/** What one map item writes; undefined when the section does not carry its sources. */
function mappedFormat(
	section: SectionPlan,
	map: GlobalColumnMap,
): PublishedColumnFormat | null | undefined {
	if (map.sourceCarriers !== undefined && !map.sourceCarriers.includes(section.tableTipo)) {
		return undefined;
	}
	if (map.format === 'string') return 'text';
	if (map.sourceColumns.length > 1) return 'json';
	return copiedFormat(map.sourceFormats?.[0] ?? null);
}

/** `link` is `{"table":…,"section_id":…}`; the other provenance columns are plain. */
function provenanceFormat(columnName: string): PublishedColumnFormat {
	return columnName === 'link' ? 'json' : 'text';
}

/** What one section writes into one global column; undefined when it writes none. */
function sectionFormat(
	section: SectionPlan,
	globalName: string,
	columnName: string,
): PublishedColumnFormat | null | undefined {
	// the last item of a target, and the last map of a table, are the ones that stay written
	const own = section.globalTables
		?.filter((global) => global.schema.tableName === globalName)
		.at(-1);
	const map = own?.columnsMap.filter((item) => item.targetColumn === columnName).at(-1);
	if (map !== undefined) return mappedFormat(section, map);
	return own?.provenance.some((column) => column === columnName)
		? provenanceFormat(columnName)
		: undefined;
}

function globalColumnFormat(
	global: GlobalTablePlan,
	field: FieldPlan,
	sections: readonly (SectionPlan | null)[],
): PublishedColumnFormat | null {
	if (field.outputFormat !== undefined) return formatOf(field);
	const known = sections.filter((section) => section !== null);
	const written = new Set(
		known.map((section) => sectionFormat(section, global.schema.tableName, field.columnName)),
	);
	written.delete(undefined);
	// no element writes it: always NULL — unless one of them could not be read
	if (written.size === 0) return known.length === sections.length ? 'text' : null;
	return written.size === 1 ? ([...written][0] ?? null) : null;
}

/** The columns of one table. */
function declared(
	table: SectionPlan,
	format: (field: FieldPlan) => PublishedColumnFormat | null,
): Record<string, PublishedColumnFormat | null> {
	const columns: Record<string, PublishedColumnFormat | null> = {};
	for (const field of tableColumnFields(table)) {
		columns[field.columnName.toLowerCase()] = format(field);
	}
	return columns;
}

/**
 * Every declaration of an sql element's plan. `coWriters`: the other elements' sections that
 * write the same global tables (compile.ts globalCoWriterPlans); null = one that does not compile.
 */
export function columnFormatsOf(
	sections: readonly SectionPlan[],
	coWriters: readonly (SectionPlan | null)[] = [],
): ColumnFormats {
	const writers = [...sections, ...coWriters];
	const formats: ColumnFormats = {};
	for (const section of sections) {
		const table = section.tableName.toLowerCase();
		formats[table] = { ...formats[table], ...declared(section, formatOf) };
	}
	for (const global of sections.flatMap((section) => section.globalTables ?? [])) {
		formats[global.schema.tableName.toLowerCase()] = declared(global.schema, (field) =>
			globalColumnFormat(global, field, writers),
		);
	}
	return formats;
}
