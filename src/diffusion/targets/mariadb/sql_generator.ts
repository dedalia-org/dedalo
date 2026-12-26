/**
 * Pure SQL-string builders for the MariaDB diffusion target (SPEC §4.3).
 *
 * Every function here is PURE — {sql, params} out, no I/O — so the statement
 * shapes are unit-testable without a database. Semantics ported from the old
 * engine's proven lib/sql_generator.ts (v7_php_frozen/master_dedalo/diffusion/api/v1)
 * with the deliberate spec §4.3 improvements:
 * - TRUE multi-row batched upserts (~200 rows per statement, byte-budget
 *   aware) instead of one INSERT per record;
 * - explicit plan-ordered column lists (every row of a batch binds every
 *   column, null-padded) so one statement serves the whole batch.
 *
 * KEPT oracle behaviors (published-schema compatibility):
 * - composite PRIMARY KEY (section_id, lang); section_id INT(12), lang
 *   VARCHAR(16) — identical to every table the old engine created;
 * - model→type map (field_date→DATE, field_int→INT(n), field_varchar→
 *   VARCHAR(n), field_text→TEXT, ... oracle sql_generator.ts:195-230);
 * - default index per model + explicit `index` override, incl. the (250)
 *   prefix rule for long text keys (oracle :246-291);
 * - COMMENT escaping incl. the DIFFTS-05 backslash fix (oracle :235);
 * - ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
 * - DELETE ... WHERE section_id IN (?) with stringified ids.
 *
 * Identifier safety: names arriving in a SectionPlan already passed the
 * compile chokepoint (plan/identifier.ts requireSqlIdentifier), but EVERY
 * identifier is still routed through escapeSqlIdentifier here — defense in
 * depth, exactly like the oracle.
 */

import { DedaloError } from '../../../core/errors/dedalo_error.ts';
import { MEDIUMTEXT_STORAGE_BYTES } from '../../parsers/types.ts';
import { escapeSqlIdentifier } from '../../plan/identifier.ts';
import type { ColumnDef, FieldPlan, SectionPlan } from '../../plan/types.ts';
import type { ProjectedRow } from '../../project/lang_ladder.ts';

/** A generated statement with its positional `?` parameters. */
export interface SqlStatement {
	sql: string;
	params: (string | number | null)[];
}

/**
 * The `section_id` column type of a source-section table. A GLOBAL table
 * (plan GlobalTablePlan) passes its VARCHAR composite-key type instead.
 */
export const SECTION_ID_TYPE = 'INT(12)';

/** Default cap for rows per multi-row upsert statement (plan D1 default). */
export const DEFAULT_UPSERT_BATCH_ROWS = 200;
/**
 * Byte budget per upsert statement — stay comfortably under MariaDB's
 * default max_allowed_packet (16MB since 10.2; 4MB leaves generous headroom
 * for statement text + protocol overhead on older configs).
 */
export const DEFAULT_UPSERT_BATCH_BYTES = 4 * 1024 * 1024;

/**
 * The columns a section's table carries, in plan order. excludeColumn fields
 * participate in resolution only and NEVER reach the target schema or rows.
 */
export function tableColumnFields(section: SectionPlan): FieldPlan[] {
	return section.fields.filter((field) => field.excludeColumn !== true);
}

/**
 * Model→SQL type map (oracle get_column_definition:195-230, verbatim types).
 * `varcharLength` (ontology `varchar`) sizes VARCHAR(n); `intLength` (ontology
 * `length`) sizes INT(n) — two keys, exactly as the old engine's ctx read them.
 * Fallback: a model outside the map emits TEXT — unless the field's plan
 * outputFormat says 'int' (the model didn't decide, the format hint does).
 */
function sqlTypeFor(column: ColumnDef, outputFormat: string | undefined): string {
	switch (column.fieldModel) {
		case 'field_date':
			return 'DATE';
		case 'field_datetime':
			return 'DATETIME';
		case 'field_int':
			return `INT(${column.intLength ?? 8})`;
		case 'field_varchar':
			return `VARCHAR(${column.varcharLength ?? 255})`;
		case 'field_text':
			return 'TEXT';
		case 'field_mediumtext':
			return 'MEDIUMTEXT';
		case 'field_year':
			return 'YEAR';
		case 'field_boolean':
			return 'TINYINT(1)';
		case 'field_decimal':
			return 'DECIMAL(19,4)';
		case 'field_point':
			// the manual's contract: the point as TEXT. A POINT column takes no string, and a
			// string is what every column is bound as (RDA-503).
			return 'MEDIUMTEXT';
		case 'field_enum':
			return 'TEXT';
		default:
			return outputFormat === 'int' ? 'INT(8)' : 'TEXT';
	}
}

/**
 * MariaDB's storage limit of a TEXT-family column, in bytes (L < 2^16 / L < 2^24). The ONE
 * table of them: a field's output ceiling (RCZ-179, resolver fieldOutputMaxBytes) reads it.
 */
const TEXT_STORAGE_BYTES: Readonly<Record<string, number>> = {
	TEXT: 65_535,
	MEDIUMTEXT: MEDIUMTEXT_STORAGE_BYTES,
};

/**
 * The storage limit of a field's MariaDB column, in UTF-8 bytes, or null when its type gives
 * none a string value could reach (INT, DATE…): TEXT / MEDIUMTEXT by the table above, a
 * VARCHAR(n) its n utf8mb4 characters (4n bytes at most).
 */
export function columnStorageBytes(field: FieldPlan): number | null {
	const sqlType = fieldSqlType(field);
	const varchar = /^VARCHAR\((\d+)\)$/.exec(sqlType);
	if (varchar !== null) return Number(varchar[1]) * UTF8MB4_BYTES_PER_CHAR;
	return TEXT_STORAGE_BYTES[sqlType] ?? null;
}

/**
 * MariaDB's server-level row ceiling: the summed in-row width of every column
 * may not exceed 65535 bytes, whatever the engine (errno 1118 at CREATE/ALTER).
 */
export const MARIADB_MAX_ROW_BYTES = 65535;

/** utf8mb4: every declared character reserves 4 bytes of row width. */
const UTF8MB4_BYTES_PER_CHAR = 4;

/**
 * In-row width of one column as MariaDB counts it toward MARIADB_MAX_ROW_BYTES
 * (the field's pack length): a VARCHAR reserves its FULL declared width plus a
 * 1-or-2-byte length prefix, while TEXT/BLOB-family types
 * contribute only their length prefix + 8-byte pointer — the content lives
 * off-row. Calibrated against a live server (diffusion_row_size_mariadb gate).
 */
function columnRowBytes(sqlType: string): number {
	const varchar = /^VARCHAR\((\d+)\)$/.exec(sqlType);
	if (varchar !== null) {
		const bytes = Number(varchar[1]) * UTF8MB4_BYTES_PER_CHAR;
		return bytes + (bytes > 255 ? 2 : 1);
	}
	if (sqlType.startsWith('INT(')) return 4;
	switch (sqlType) {
		case 'TEXT':
			return 10;
		case 'MEDIUMTEXT':
			return 11;
		case 'DATE':
			return 3;
		case 'DATETIME':
			return 5;
		case 'YEAR':
		case 'TINYINT(1)':
			return 1;
		case 'DECIMAL(19,4)':
			return 9;
		default:
			// A type added to sqlTypeFor without its width here must not be
			// guessed: the row check would silently under-count.
			throw new DedaloError('internal.invariant', {
				message: `columnRowBytes: no row width for SQL type '${sqlType}'`,
				coordinates: { sql_type: sqlType },
			});
	}
}

/** One plan column's SQL type + its in-row width. */
export interface ColumnRowWidth {
	columnName: string;
	sqlType: string;
	bytes: number;
}

/**
 * The row width the CREATE TABLE for this section would declare: the fixed
 * anatomy (section_id INT NOT NULL + lang VARCHAR(16)), every plan column, and
 * the NULL bitmap — one bit per PLAN column only: `lang` is declared
 * DEFAULT NULL but sits in the PRIMARY KEY, which MariaDB forces NOT NULL.
 */
export function tableRowBytes(
	section: SectionPlan,
	sectionIdType: string = SECTION_ID_TYPE,
): { total: number; columns: ColumnRowWidth[] } {
	const columns = tableColumnFields(section).map((field) => {
		const sqlType = sqlTypeFor(field.column, field.outputFormat);
		return { columnName: field.columnName, sqlType, bytes: columnRowBytes(sqlType) };
	});
	const nullableCount = columns.length;
	const total =
		columnRowBytes(sectionIdType) +
		columnRowBytes('VARCHAR(16)') +
		columns.reduce((sum, column) => sum + column.bytes, 0) +
		Math.ceil(nullableCount / 8);
	return { total, columns };
}

/**
 * The operator-facing violation when a section's table cannot be created
 * (row wider than MARIADB_MAX_ROW_BYTES), or null when it fits. Names the
 * widest columns: shrinking a `varchar` or moving a field to field_text is
 * the fix, and it is an ONTOLOGY decision — the engine never retypes.
 */
export function tableRowSizeViolation(
	section: SectionPlan,
	sectionIdType: string = SECTION_ID_TYPE,
): string | null {
	const { total, columns } = tableRowBytes(section, sectionIdType);
	if (total <= MARIADB_MAX_ROW_BYTES) return null;
	const widest = columns
		.filter((column) => column.sqlType.startsWith('VARCHAR('))
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, 8)
		.map((column) => `${column.columnName} ${column.sqlType}`);
	return (
		`table '${section.tableName}' (${section.tableTipo}): row width ${total} bytes exceeds ` +
		`MariaDB's ${MARIADB_MAX_ROW_BYTES} (each VARCHAR(n) reserves 4n bytes in utf8mb4; TEXT ~10) — ` +
		`reduce 'varchar' or use field_text on: ${widest.join(', ')}`
	);
}

/** One live column as INFORMATION_SCHEMA.COLUMNS answers it (generateColumnsQuery). */
export interface LiveColumn {
	COLUMN_NAME: string;
	COLUMN_TYPE?: string;
	IS_NULLABLE?: string;
}

/** Off-row families a live table may hold that the engine never declares (counted, not guessed). */
const LIVE_OFF_ROW_BYTES: Record<string, number> = { TINYTEXT: 9, LONGTEXT: 12, LONGBLOB: 12 };

/**
 * The in-row width of a LIVE column's type (INFORMATION_SCHEMA COLUMN_TYPE, e.g.
 * `varchar(1000)`, `int(12)`, `year(4)`): the engine's own types by columnRowBytes, the few
 * off-row families an older engine or an operator left, and 0 for any other type — never a
 * guess that refuses a table that fits (MariaDB still answers 1118 for an under-count, typed
 * by the writer).
 */
export function liveColumnRowBytes(columnType: string): number {
	const type = columnType
		.trim()
		.toUpperCase()
		.replace(/^YEAR\(\d+\)$/, 'YEAR');
	if (/^INT\(\d+\)$/.test(type) || /^VARCHAR\(\d+\)$/.test(type)) return columnRowBytes(type);
	if (LIVE_OFF_ROW_BYTES[type] !== undefined) return LIVE_OFF_ROW_BYTES[type];
	try {
		return columnRowBytes(type);
	} catch {
		return 0;
	}
}

/**
 * RCX-209 class at the row-width budget (RCZ-181): the plan's width is checked at compile
 * (tableRowSizeViolation), but a published table only GROWS — a column the plan retired
 * (a renamed field) stays in the live table — so adding the plan's new columns can push the
 * LIVE row past MARIADB_MAX_ROW_BYTES (errno 1118 at ALTER, every run). Judged on the live
 * table: its columns' widths + the added ones + the NULL bitmap of every nullable column.
 * Null when the ALTER fits; else the operator-facing reason naming the live columns the
 * plan no longer declares (dropping them on the target, or the table, is the fix).
 */
export function liveRowSizeViolation(
	section: SectionPlan,
	live: readonly LiveColumn[],
	missingColumnNames: readonly string[],
): string | null {
	const planFields = new Map(tableColumnFields(section).map((field) => [field.columnName, field]));
	const current = liveRowBytes(live);
	const added = addedRowBytes(planFields, missingColumnNames);
	const total = current.bytes + added.bytes + Math.ceil((current.nullable + added.nullable) / 8);
	if (total <= MARIADB_MAX_ROW_BYTES) return null;
	return liveRowSizeMessage(section, live, planFields, missingColumnNames, total);
}

/** The live columns' in-row bytes and how many are nullable (the NULL bitmap's input). */
function liveRowBytes(live: readonly LiveColumn[]): { bytes: number; nullable: number } {
	let bytes = 0;
	let nullable = 0;
	for (const column of live) {
		bytes += liveColumnRowBytes(column.COLUMN_TYPE ?? '');
		if (column.IS_NULLABLE === 'YES') nullable++;
	}
	return { bytes, nullable };
}

/** The plan columns an ALTER would add: their bytes (each one nullable). */
function addedRowBytes(
	planFields: ReadonlyMap<string, FieldPlan>,
	missingColumnNames: readonly string[],
): { bytes: number; nullable: number } {
	let bytes = 0;
	let nullable = 0;
	for (const name of missingColumnNames) {
		const field = planFields.get(name);
		if (field === undefined) continue;
		bytes += columnRowBytes(sqlTypeFor(field.column, field.outputFormat));
		nullable++;
	}
	return { bytes, nullable };
}

function liveRowSizeMessage(
	section: SectionPlan,
	live: readonly LiveColumn[],
	planFields: ReadonlyMap<string, FieldPlan>,
	missingColumnNames: readonly string[],
	total: number,
): string {
	const retired = live
		.filter((column) => !planFields.has(column.COLUMN_NAME))
		.filter((column) => column.COLUMN_NAME !== 'section_id' && column.COLUMN_NAME !== 'lang')
		.map((column) => `${column.COLUMN_NAME} ${column.COLUMN_TYPE ?? '?'}`);
	return (
		`table '${section.tableName}' (${section.tableTipo}): adding ${missingColumnNames.join(', ')} ` +
		`would make the LIVE row ${total} bytes, past MariaDB's ${MARIADB_MAX_ROW_BYTES} — published ` +
		`tables only grow, and the live table still holds columns the plan no longer declares: ` +
		`${retired.length > 0 ? retired.join(', ') : '(none — reduce the plan’s varchar widths)'}. ` +
		`Drop those columns on the target (or drop the table and re-publish); nothing was altered`
	);
}

/**
 * COMMENT literal escaping (oracle :235 incl. the DIFFTS-05 fix): escape
 * backslashes BEFORE doubling quotes — in MariaDB's default mode a stray
 * backslash could escape the closing quote of the literal.
 */
function escapeCommentLiteral(text: string): string {
	return text.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

/** The SQL type the plan declares for a field's column (what CREATE/ADD would emit). */
export function fieldSqlType(field: FieldPlan): string {
	return sqlTypeFor(field.column, field.outputFormat);
}

/**
 * One column's definition clause. The provenance COMMENT keeps the oracle's
 * `term - tipo` intent with what the plan carries: the sanitized column name
 * (the term post-chokepoint) and the diffusion field-node tipo.
 */
function columnDefinition(field: FieldPlan): string {
	const safeColumn = escapeSqlIdentifier(field.columnName);
	const sqlType = sqlTypeFor(field.column, field.outputFormat);
	const comment = escapeCommentLiteral(`${field.columnName} - ${field.id}`);
	return `${safeColumn} ${sqlType} DEFAULT NULL COMMENT '${comment}'`;
}

/**
 * Index clause for a column (oracle get_index_definition:246-291): explicit
 * ontology `index` override first (FULLTEXT / BTREE|KEY / NONE|false), then
 * the v6-mimicking model defaults. Long text-ish keys get the (250) prefix.
 */
function indexDefinition(field: FieldPlan): string | null {
	const safeColumn = escapeSqlIdentifier(field.columnName);
	const { fieldModel, varcharLength, index } = field.column;

	const textPrefix = (): string => {
		const maxLength = Number(varcharLength) || 0;
		return maxLength > 0 && maxLength < 250 ? '' : '(250)';
	};

	if (index !== undefined && index !== null) {
		const indexUpper = typeof index === 'string' ? index.toUpperCase() : '';
		if (indexUpper === 'FULLTEXT') {
			return `FULLTEXT KEY ${safeColumn} (${safeColumn})`;
		}
		if (indexUpper === 'BTREE' || indexUpper === 'KEY') {
			const needsPrefix =
				fieldModel === 'field_varchar' ||
				fieldModel === 'field_enum' ||
				fieldModel === 'field_text';
			return `KEY ${safeColumn} (${safeColumn}${needsPrefix ? textPrefix() : ''})`;
		}
		if (indexUpper === 'NONE' || index === false) {
			return null;
		}
	}

	switch (fieldModel) {
		case 'field_text':
		case 'field_mediumtext':
			return `FULLTEXT KEY ${safeColumn} (${safeColumn})`;
		case 'field_varchar':
		case 'field_enum':
			return `KEY ${safeColumn} (${safeColumn}${textPrefix()})`;
		case 'field_boolean':
		case 'field_int':
		case 'field_year':
		case 'field_decimal':
		case 'field_date':
		case 'field_datetime':
			return `KEY ${safeColumn} (${safeColumn})`;
		default:
			return null;
	}
}

/**
 * MariaDB allows at most 64 keys per table. The oracle (diffusion_mysql::
 * generate_keys) caps secondary indexes at 50 to stay safely under that ceiling
 * — without it, a wide element (e.g. an image/resource section publishing 60+
 * indexable fields) overflows the limit and CREATE TABLE fails with
 * "Too many keys specified; max 64 keys allowed". We match the 50 cap and,
 * unlike the oracle (which capped ONLY the CREATE and could still overflow via
 * ALTER ADD), apply it through a single source of truth consulted by BOTH the
 * CREATE and the additive-ALTER path, so schema evolution can never exceed it.
 * The ALTER path counts the LIVE table's keys (RCX-209): the plan's first 50 are
 * not the table's — a table created from an earlier plan already holds its own
 * 50, and a new plan that puts indexable fields AHEAD of them would add an index
 * per new column (errno 1069 at the 65th, every later run re-hitting it).
 */
const MAX_SECONDARY_KEYS = 50;

/**
 * The set of column names that receive a secondary index: the first
 * MAX_SECONDARY_KEYS indexable fields in stable plan order. Deterministic so
 * generateCreateTable and generateAddColumns always agree on the same columns.
 */
function indexedColumnNames(section: SectionPlan): Set<string> {
	const names = new Set<string>();
	for (const field of tableColumnFields(section)) {
		if (indexDefinition(field) === null) continue; // model/override yields no index
		if (names.size >= MAX_SECONDARY_KEYS) break;
		names.add(field.columnName);
	}
	return names;
}

/**
 * CREATE TABLE IF NOT EXISTS for a section plan — the oracle's exact table
 * anatomy: section_id INT(12) (a global table: its VARCHAR composite key) +
 * lang VARCHAR(16), composite PK, per-column
 * COMMENT provenance, model-default/overridden indexes, InnoDB/utf8mb4.
 */
export function generateCreateTable(
	section: SectionPlan,
	options: { sectionIdType?: string } = {},
): string {
	const safeTable = escapeSqlIdentifier(section.tableName);
	const fields = tableColumnFields(section);
	const indexed = indexedColumnNames(section);

	const definitionClauses = [
		`\`section_id\` ${options.sectionIdType ?? SECTION_ID_TYPE} NOT NULL`,
		'`lang` VARCHAR(16) DEFAULT NULL',
		...fields.map(columnDefinition),
		'PRIMARY KEY (section_id, lang)',
	];
	for (const field of fields) {
		if (!indexed.has(field.columnName)) continue; // 64-key ceiling guard
		const indexClause = indexDefinition(field);
		if (indexClause !== null) definitionClauses.push(indexClause);
	}

	return [
		`CREATE TABLE IF NOT EXISTS ${safeTable} (`,
		`  ${definitionClauses.join(',\n  ')}`,
		') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;',
	].join('\n');
}

/** The table the publication APIs read an element's schema row from (v6 name, kept). */
export const PUBLICATION_SCHEMA_TABLE = 'publication_schema';

/**
 * The element's schema row (PublicationPlan.publicationSchema): the v6 table
 * shape the publication APIs read (`SELECT data … WHERE id = 1`), one row per
 * database — merged into, never replaced blind (mergePublicationSchema).
 */
export function generatePublicationSchemaStatements(
	tableName: string,
	schema: Record<string, unknown>,
): { create: string; read: string; replace: SqlStatement } {
	const safeTable = escapeSqlIdentifier(tableName);
	return {
		create: [
			`CREATE TABLE IF NOT EXISTS ${safeTable} (`,
			'  `id` INT(11) NOT NULL,',
			'  `data` MEDIUMTEXT NOT NULL,',
			'  PRIMARY KEY (`id`)',
			') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;',
		].join('\n'),
		read: `SELECT \`data\` FROM ${safeTable} WHERE \`id\` = 1`,
		replace: {
			sql: `REPLACE INTO ${safeTable} (\`id\`, \`data\`) VALUES (1, ?)`,
			params: [JSON.stringify(schema)],
		},
	};
}

/**
 * Row 1 is per DATABASE, but a plan knows one element: several elements may
 * publish into one database, and a v6 install's row holds field maps no v7
 * property declares yet. So the run's map is laid OVER the stored one (its keys
 * win, `dd_relations` merged key by key, `column_formats` column by column) — an entry no element declares any
 * more stays until the row is deleted. An unreadable stored row is replaced.
 */
export function mergePublicationSchema(
	stored: unknown,
	ours: Record<string, unknown>,
): Record<string, unknown> {
	let previous: unknown = stored;
	if (typeof stored === 'string') {
		try {
			previous = JSON.parse(stored);
		} catch {
			previous = null;
		}
	}
	if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) return ours;
	const old = previous as Record<string, unknown>;
	return {
		...old,
		...ours,
		dd_relations: { ...objectOf(old.dd_relations), ...objectOf(ours.dd_relations) },
		...(ours.column_formats !== undefined
			? { column_formats: mergeColumnFormats(old.column_formats, ours.column_formats) }
			: {}),
	};
}

/** A plain object, or an empty one for anything else a stored row may hold. */
function objectOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/** Per table, per column: a column this run does not publish keeps its declaration. */
function mergeColumnFormats(stored: unknown, ours: unknown): Record<string, unknown> {
	const merged = { ...objectOf(stored) };
	for (const [table, columns] of Object.entries(objectOf(ours))) {
		merged[table] = { ...objectOf(merged[table]), ...objectOf(columns) };
	}
	return merged;
}

/** INFORMATION_SCHEMA read listing a table's existing columns (ensure diff). */
export function generateColumnsQuery(database: string, tableName: string): SqlStatement {
	return {
		sql: 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
		params: [database, tableName],
	};
}

/** INFORMATION_SCHEMA read listing a table's existing KEYS (one row per key name). */
export function generateKeysQuery(database: string, tableName: string): SqlStatement {
	return {
		sql: 'SELECT DISTINCT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
		params: [database, tableName],
	};
}

/** What the live table already holds, key-wise: the ALTER path's budget. */
export interface LiveTableKeys {
	/** Key names other than PRIMARY (every kind counts against MariaDB's 64). */
	secondaryKeyNames: ReadonlySet<string>;
}

/** The live keys of a table from its generateKeysQuery rows. */
export function liveTableKeys(rows: readonly { INDEX_NAME: string }[]): LiveTableKeys {
	return {
		secondaryKeyNames: new Set(
			rows.map((row) => row.INDEX_NAME).filter((name) => name !== 'PRIMARY'),
		),
	};
}

/**
 * Additive-only schema evolution: ALTER TABLE ADD COLUMN (+ its index) for
 * every plan field missing from the live table. NEVER drops or retypes —
 * published tables only grow (oracle ensure_columns posture).
 *
 * A column's index rides along only while the LIVE table stays under
 * MAX_SECONDARY_KEYS (its existing keys + those this call adds — RCX-209), only
 * for a column the CREATE would index too, and never when a key of that name
 * already exists (errno 1061). A column added without its index still publishes;
 * it is merely unindexed, as a CREATE past the cap leaves it.
 */
export function generateAddColumns(
	section: SectionPlan,
	missingColumnNames: string[],
	live: LiveTableKeys,
): string[] {
	const safeTable = escapeSqlIdentifier(section.tableName);
	const fieldsByColumn = new Map(tableColumnFields(section).map((f) => [f.columnName, f]));
	const indexed = indexedColumnNames(section); // same plan-order choice as CREATE
	let keys = live.secondaryKeyNames.size;

	const statements: string[] = [];
	for (const columnName of missingColumnNames) {
		const field = fieldsByColumn.get(columnName);
		if (field === undefined) continue; // not a plan column (defensive)
		const indexClause = addableIndex(field, indexed, live, keys);
		if (indexClause !== null) keys++;
		const addIndex = indexClause !== null ? `, ADD ${indexClause}` : '';
		statements.push(`ALTER TABLE ${safeTable} ADD COLUMN ${columnDefinition(field)}${addIndex};`);
	}
	return statements;
}

/** The index an added column may carry under the live key budget, or null. */
function addableIndex(
	field: FieldPlan,
	indexed: ReadonlySet<string>,
	live: LiveTableKeys,
	keysSoFar: number,
): string | null {
	if (!indexed.has(field.columnName)) return null;
	if (keysSoFar >= MAX_SECONDARY_KEYS) return null;
	if (live.secondaryKeyNames.has(field.columnName)) return null;
	return indexDefinition(field);
}

/** Byte-budget knobs for slicing rows into multi-row statements. */
export interface UpsertBatchLimits {
	maxRowsPerStatement: number;
	maxBytesPerStatement: number;
}

/** MariaDB's ceiling of `?` in one prepared statement (errno 1390 past it): a protocol limit. */
const MAX_STATEMENT_PLACEHOLDERS = 65_535;

/** How many rows of `columnCount` data columns one upsert can bind (+ section_id and lang). */
function maxRowsByPlaceholders(columnCount: number): number {
	return Math.max(1, Math.floor(MAX_STATEMENT_PLACEHOLDERS / (columnCount + 2)));
}

/** Rough per-value wire cost: UTF-8 bytes of the bound value + overhead. */
function estimateValueBytes(value: string | number | null): number {
	if (value === null) return 8;
	return Buffer.byteLength(String(value), 'utf8') + 8;
}

/**
 * Slice projected rows into statement-sized batches: at most
 * `maxRowsPerStatement` rows, `maxBytesPerStatement` estimated bytes and
 * MAX_STATEMENT_PLACEHOLDERS bound values (RDA-468) each
 * (a single oversized row still ships alone — MariaDB enforces the real
 * packet limit; we only avoid *aggregating* past it).
 */
export function planUpsertBatches(
	rows: ProjectedRow[],
	columnNames: string[],
	limits: UpsertBatchLimits = {
		maxRowsPerStatement: DEFAULT_UPSERT_BATCH_ROWS,
		maxBytesPerStatement: DEFAULT_UPSERT_BATCH_BYTES,
	},
): ProjectedRow[][] {
	const batches: ProjectedRow[][] = [];
	const maxRows = Math.min(limits.maxRowsPerStatement, maxRowsByPlaceholders(columnNames.length));
	let currentBatch: ProjectedRow[] = [];
	let currentBytes = 0;

	for (const row of rows) {
		let rowBytes = estimateValueBytes(row.sectionId) + estimateValueBytes(row.lang);
		for (const columnName of columnNames) {
			rowBytes += estimateValueBytes(row.columns[columnName] ?? null);
		}
		const wouldOverflow =
			currentBatch.length >= maxRows ||
			(currentBatch.length > 0 && currentBytes + rowBytes > limits.maxBytesPerStatement);
		if (wouldOverflow) {
			batches.push(currentBatch);
			currentBatch = [];
			currentBytes = 0;
		}
		currentBatch.push(row);
		currentBytes += rowBytes;
	}
	if (currentBatch.length > 0) batches.push(currentBatch);
	return batches;
}

/**
 * ONE multi-row upsert statement for a batch of projected rows:
 *   INSERT INTO t (section_id, lang, c1, c2)
 *   VALUES (?,?,?,?),(?,?,?,?)
 *   ON DUPLICATE KEY UPDATE c1 = VALUES(c1), c2 = VALUES(c2)
 * Every row binds EVERY plan column (missing values → NULL) so the column
 * list is uniform across the batch. With zero data columns the composite key
 * is the whole row — INSERT IGNORE, the oracle's no-op-on-conflict posture.
 */
export function generateBatchUpsert(
	tableName: string,
	columnNames: string[],
	rows: ProjectedRow[],
): SqlStatement {
	if (rows.length === 0) throw new Error('generateBatchUpsert requires at least one row');
	const safeTable = escapeSqlIdentifier(tableName);
	const safeColumns = columnNames.map(escapeSqlIdentifier);
	const allColumns = ['`section_id`', '`lang`', ...safeColumns].join(', ');

	const rowPlaceholders = `(${Array(columnNames.length + 2)
		.fill('?')
		.join(', ')})`;
	const valuesClause = Array(rows.length).fill(rowPlaceholders).join(',\n');

	const params: (string | number | null)[] = [];
	for (const row of rows) {
		params.push(row.sectionId, row.lang);
		for (const columnName of columnNames) {
			params.push(row.columns[columnName] ?? null);
		}
	}

	if (safeColumns.length === 0) {
		return {
			sql: `INSERT IGNORE INTO ${safeTable} (${allColumns})\nVALUES ${valuesClause}`,
			params,
		};
	}
	const updateClause = safeColumns.map((column) => `${column} = VALUES(${column})`).join(', ');
	return {
		sql: [
			`INSERT INTO ${safeTable} (${allColumns})`,
			`VALUES ${valuesClause}`,
			'ON DUPLICATE KEY UPDATE',
			updateClause,
		].join('\n'),
		params,
	};
}

/**
 * The published section_ids among `sectionIds` (any lang row) — the writer's
 * holds() probe after a failed write (WriterSession.holds).
 */
export function generateSelectHeld(
	tableName: string,
	sectionIds: (number | string)[],
): SqlStatement {
	if (sectionIds.length === 0)
		throw new DedaloError('internal.invariant', {
			message: 'generateSelectHeld requires at least one section_id',
			coordinates: { table: tableName },
		});
	const safeTable = escapeSqlIdentifier(tableName);
	const placeholders = sectionIds.map(() => '?').join(', ');
	return {
		sql: `SELECT DISTINCT section_id FROM ${safeTable} WHERE section_id IN (${placeholders})`,
		params: sectionIds.map((id) => String(id)),
	};
}

/**
 * Batched removal of published records — all lang variants of each
 * section_id go (composite key). Ids are stringified like the oracle
 * (generate_delete:313) so numeric and composite string ids bind alike.
 */
export function generateDelete(tableName: string, sectionIds: (number | string)[]): SqlStatement {
	if (sectionIds.length === 0) throw new Error('generateDelete requires at least one section_id');
	const safeTable = escapeSqlIdentifier(tableName);
	const placeholders = sectionIds.map(() => '?').join(', ');
	return {
		sql: `DELETE FROM ${safeTable} WHERE section_id IN (${placeholders})`,
		params: sectionIds.map((id) => String(id)),
	};
}

/** Reached by the gates only (engineering/CONVENTIONS.md §3). */
export const __test = { MAX_STATEMENT_PLACEHOLDERS };
