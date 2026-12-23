/**
 * Matrix table access — the JSONB record store shared with the PHP server.
 *
 * Every Dédalo section stores its records as one row per (section_tipo,
 * section_id) in a matrix table. v7 splits component data across TYPED JSONB
 * columns (verified against the live dedalo_mib_v7 schema):
 *
 *   data, relation, string, date, iri, geo, number, media, misc,
 *   relation_search, meta
 *
 * plus the structural columns id (serial), section_id, section_tipo.
 * Which matrix table a section lives in is resolved FROM THE ONTOLOGY
 * (common::get_matrix_table_from_tipo in PHP) — hardcoding table names outside
 * the allowlist below is forbidden.
 *
 * BYTE-COMPAT RULE (spec §2.2): reads return the JSONB columns BOTH parsed
 * (for logic) and as raw ::text (for parity diffing). All WRITES will go
 * through json_codec.ts (Phase 2) — none exist yet.
 *
 * SECURITY: table names are identifiers and cannot be parameterized; they are
 * validated against MATRIX_TABLE_ALLOWLIST before interpolation (§7.6 pattern).
 * section_tipo/section_id are always bound parameters.
 */

import { MATCH_TRIM_PATTERN } from '../concepts/match_text.ts';
import { int4RowIds } from '../concepts/section_id.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { encodeForJsonb } from './json_codec.ts';
import { guardUnloadedColumns } from './partial_record.ts';
import { sql } from './postgres.ts';
import { readWeighedRows } from './weighed_rows.ts';

/** JSONB data columns of a v7 matrix table (mirrors search trait.utils allowlist). */
export const MATRIX_JSONB_COLUMNS = [
	'data',
	'relation',
	'string',
	'date',
	'iri',
	'geo',
	'number',
	'media',
	'misc',
	'relation_search',
	'meta',
] as const;
export type MatrixJsonbColumn = (typeof MATRIX_JSONB_COLUMNS)[number];

/**
 * Matrix tables that follow the STANDARD record contract (the typed JSONB
 * column set above + id/section_id/section_tipo). Verified against the live
 * dedalo_mib_v7 information_schema. The ontology resolver (Phase 2) will own
 * tipo→table mapping; this allowlist is the identifier gate either way.
 *
 * Deliberately NOT here — different column contracts, separate modules:
 * - matrix_time_machine        → flat audit columns; see time_machine.ts
 * - matrix_counter / _dd       → (tipo, value, ref) counter store
 * - matrix_notifications       → (id, data) queue
 * - matrix_updates             → (id, data) queue
 * - matrix_structurations      → legacy v6 leftover ('datos' column)
 *
 * matrix_activity / matrix_activity_diffusion carry one EXTRA column
 * (timestamp) on top of the standard set; the standard reader works for them
 * because it projects explicit columns only.
 */
// FROZEN (review 913a66a8e7..cfd31e67de #1): the §7.6 identifier gate is closed at
// run time — a `readonly` type alone let a gate cast it away and push a table in.
// Gate: sql_confinement_tripwire T2 "the identifier allowlist is frozen".
export const MATRIX_TABLE_ALLOWLIST: readonly string[] = Object.freeze([
	'matrix',
	'matrix_activities',
	'matrix_activity',
	'matrix_activity_diffusion',
	'matrix_dataframe',
	'matrix_dd',
	'matrix_hierarchy',
	'matrix_hierarchy_main',
	'matrix_indexations',
	'matrix_langs',
	'matrix_layout',
	'matrix_layout_dd',
	'matrix_list',
	'matrix_nexus',
	'matrix_nexus_main',
	'matrix_notes',
	'matrix_ontology',
	'matrix_ontology_main',
	// dd1604 Pending tasks (RCD-24): the activity shape — section_id from its
	// OWN sequence (matrix_write.ts SEQUENCE_ID_MATRIX_TABLES), never a counter;
	// one writer, section_record/pending_task_store.ts
	'matrix_pending_task',
	'matrix_profiles',
	'matrix_projects',
	'matrix_stats',
	'matrix_test',
	'matrix_tools',
	'matrix_users',
]);

/**
 * THE TABLE IDENTIFIER BRANDS (plan Q5.1, P2-11; precedent: json_codec.ts
 * RawJsonText). A table name is an IDENTIFIER — it cannot be bound, so every SQL
 * site interpolates it. These types say, at compile time, that the name was
 * PROVEN against the closed set before it reached the statement:
 *
 *  - `SectionTableName` — a store a section's records may live in: a matrix
 *    record table (MATRIX_TABLE_ALLOWLIST) or a section LOG store
 *    (SECTION_LOG_TABLES: dd15 Time Machine → matrix_time_machine, which the
 *    search assembler reads with its flat-column contract). What the ontology
 *    resolver answers (resolver.ts getMatrixTableFromTipo).
 *  - `MatrixTableName` — a matrix RECORD table (the standard JSONB column
 *    contract): a SectionTableName that is also allowlisted. What a reader or
 *    writer of record columns must hold.
 *
 * MINTED ONLY HERE, only by a check: assertSectionTable / assertMatrixTable /
 * isMatrixTable narrow a string to the brand. Nothing else may produce one (no
 * `as` cast outside this file — gate: sql_confinement_tripwire Q5.1, which also
 * holds every interpolated table identifier of the corpus to a brand or a
 * literal, the unbranded rest banked shrink-only).
 */
declare const sectionTableBrand: unique symbol;
declare const matrixTableBrand: unique symbol;
export type SectionTableName = string & { readonly [sectionTableBrand]: true };
export type MatrixTableName = SectionTableName & { readonly [matrixTableBrand]: true };

/**
 * The section LOG stores: tables a section's rows live in that do NOT follow
 * the record contract (flat audit columns). Frozen like the allowlist; module-
 * private — read through isSectionTable / assertSectionTable (a NAME test, never
 * a table list to select from: tm_history_visibility_tripwire classifies it).
 */
const SECTION_LOG_TABLES: readonly string[] = Object.freeze(['matrix_time_machine']);

/** A matrix row: structural columns + parsed JSONB + raw text twins for parity. */
export interface MatrixRecord {
	id: number;
	section_id: number;
	section_tipo: string;
	/** Parsed JSONB columns (null when the column is NULL). */
	columns: Partial<Record<MatrixJsonbColumn, unknown>>;
	/** Raw `column::text` twins — byte-exact for parity diffing. */
	rawText: Partial<Record<MatrixJsonbColumn, string | null>>;
}

/** Whether tableName is a known matrix RECORD table (the allowlist, no throw) — and so branded. */
export function isMatrixTable(tableName: string): tableName is MatrixTableName {
	return MATRIX_TABLE_ALLOWLIST.includes(tableName);
}

/**
 * The CAPABILITY-GUARDED matrix tables (RCD-24): table → its ONE writer module.
 * Every matrix_write.ts door refuses such a table unless the call carries the
 * owner's capability Symbol (matrix_write.ts assertWritableTable). A raw-SQL walk
 * over the record tables (the update transforms, the locator sweep script) holds
 * no capability, so it walks {@link BULK_WRITABLE_MATRIX_TABLES} instead — a
 * rewritten section_tipo would drop a dd1604 row out of its store's reach, and
 * the obligation it records would never be replayed (gate: sql_confinement T2).
 */
export const CAPABILITY_GUARDED_MATRIX_TABLES: Readonly<Record<string, string>> = Object.freeze({
	matrix_pending_task: 'src/core/section_record/pending_task_store.ts',
});

/** Is `tableName` one only its owner may write (see CAPABILITY_GUARDED_MATRIX_TABLES)? */
export function isCapabilityGuardedTable(tableName: string): boolean {
	return Object.hasOwn(CAPABILITY_GUARDED_MATRIX_TABLES, tableName);
}

/**
 * The record tables a bulk RAW-SQL walk may rewrite: the allowlist minus the
 * capability-guarded tables. Every module that issues its own matrix DML over a
 * set of tables (sql_confinement T2_DML_OUTSIDE_WRITER / the psql channel) walks
 * THIS list, never MATRIX_TABLE_ALLOWLIST (gate: sql_confinement T2).
 */
export const BULK_WRITABLE_MATRIX_TABLES: readonly string[] = Object.freeze(
	MATRIX_TABLE_ALLOWLIST.filter((table) => !isCapabilityGuardedTable(table)),
);

/** Throws unless tableName is a known matrix RECORD table (identifier gate) — the brand's mint. */
export function assertMatrixTable(tableName: string): asserts tableName is MatrixTableName {
	if (!MATRIX_TABLE_ALLOWLIST.includes(tableName)) {
		throw new DedaloError('internal.invariant', {
			message: `Refusing unknown matrix table '${tableName}' (identifier allowlist, spec §7.6)`,
			coordinates: { table: tableName },
		});
	}
}

/** Whether tableName is a store a section's records may live in (no throw) — and so branded. */
export function isSectionTable(tableName: string): tableName is SectionTableName {
	return MATRIX_TABLE_ALLOWLIST.includes(tableName) || SECTION_LOG_TABLES.includes(tableName);
}

/**
 * Throws unless tableName is a store a section's records may live in — a matrix
 * record table or a section log store (SECTION_LOG_TABLES). The ontology
 * resolver's mint: a misconfigured `matrix_table` machine name is refused where
 * it is resolved, never interpolated into a statement.
 */
export function assertSectionTable(tableName: string): asserts tableName is SectionTableName {
	if (!isSectionTable(tableName)) {
		throw new DedaloError('internal.invariant', {
			message: `Refusing unknown section table '${tableName}' (not a matrix record table nor a section log store, spec §7.6)`,
			coordinates: { table: tableName },
		});
	}
}

/**
 * Read one record by (section_tipo, section_id) from a matrix table.
 * Returns null when the record does not exist.
 */

/**
 * Which of `sectionIds` already exist in the section — ONE query for the whole
 * set. A bulk import must decide create-or-update per row; asking the DB once
 * per row turns a 10k-row CSV into 10k round-trips for a question a single
 * `= ANY()` answers.
 */
export async function readExistingSectionIds(
	tableName: string,
	sectionTipo: string,
	sectionIds: readonly number[],
): Promise<Set<number>> {
	assertMatrixTable(tableName);
	const ids = int4RowIds(sectionIds);
	if (ids.length === 0) return new Set();
	// The table identifier is allowlist-validated; both values are bound. The id set
	// rides as a comma string through string_to_array (the driver does not bind a JS
	// array to ANY($n::int[]) — same pattern as relations/select_lang.ts).
	const rows = (await sql.unsafe(
		`SELECT section_id
		   FROM "${tableName}"
		  WHERE section_tipo = $1
		    AND section_id = ANY(string_to_array($2, ',')::int[])`,
		[sectionTipo, ids.join(',')],
	)) as { section_id: number }[];
	return new Set(rows.map((row) => row.section_id));
}

/**
 * THE MATCH FOLD — `lower(f_unaccent(<match trim>(text)))`, computed BY
 * POSTGRES, where the match trim is `regexp_replace(text, MATCH_TRIM_PATTERN,
 * '', 'g')` (concepts/match_text.ts: exactly `String.prototype.trim`'s set —
 * `btrim` strips the ASCII space only, so a stored "x" + NBSP folded apart
 * from an imported "x"). {@link readSectionIdsByFoldedValue} compares with
 * this fold; it is exposed so a caller that must key something else on "the
 * same value" (an advisory lock) derives the key from the SAME function — a
 * JS-side fold disagrees with `unaccent` on ø ł æ ß đ þ, and two folds are two
 * identities. ONE round trip for a whole set: text → fold.
 */
export async function foldMatchTexts(texts: readonly string[]): Promise<Map<string, string>> {
	const folds = new Map<string, string>();
	if (texts.length === 0) return folds;
	// The set rides as one jsonb array (the driver binds no JS array); the
	// pattern is bound too — no text reaches the statement. Encoded through THE
	// codec (P3-7): a text jsonb cannot hold (U+0000, a lone surrogate) is refused
	// typed (`request.invalid_data`, its path named) before the statement — a raw
	// JSON.stringify shipped it as an escape Postgres refuses untyped (22P05/22P02).
	const rows = (await sql.unsafe(
		`SELECT t.text, ${matchFoldSql('t.text', '$2')} AS folded
		   FROM jsonb_array_elements_text($1::text::jsonb) AS t(text)`,
		[encodeForJsonb([...new Set(texts)]), MATCH_TRIM_PATTERN],
	)) as { text: string; folded: string | null }[];
	for (const row of rows) folds.set(row.text, row.folded ?? '');
	return folds;
}

/** The match fold over a SQL expression, the trim pattern bound at `patternParam`. */
function matchFoldSql(expression: string, patternParam: string): string {
	return `lower(public.f_unaccent(regexp_replace(${expression}, ${patternParam}, '', 'g')))`;
}

/**
 * The records of `sectionTipo` whose string-family component `componentTipo`
 * (items `{value}` in `column`) holds a value EQUAL to `text` under the match
 * fold (`foldMatchTexts`: match trim, unaccent, lower) on BOTH sides — whole value, never a
 * substring; ascending by section_id; any language slice.
 *
 * NO PRINCIPAL, NO PROJECT FILTER: this is a raw record-store read. Its callers
 * are allow-listed (`test/unit/iri_label_unscoped_lookup_tripwire.test.ts`)
 * because an unscoped answer is only right for a shared vocabulary a caller
 * LINKS to (T0-12, D6b). It answers ids only, never a stored value. No cap: the
 * predicate is exact, so the answer is the whole truth (the caller decides what
 * several matches mean).
 */
export async function readSectionIdsByFoldedValue(
	tableName: string,
	sectionTipo: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	text: string,
): Promise<number[]> {
	assertMatrixTable(tableName);
	if (!(MATRIX_JSONB_COLUMNS as readonly string[]).includes(column)) {
		throw new DedaloError('internal.invariant', {
			message: `readSectionIdsByFoldedValue: '${column}' is not a matrix jsonb column`,
			coordinates: { table: tableName },
		});
	}
	// Table + column are allowlist-validated identifiers; every value is bound.
	const rows = (await sql.unsafe(
		`SELECT m.section_id
		   FROM "${tableName}" AS m
		  WHERE m.section_tipo = $1
		    AND jsonb_typeof(m."${column}"->$2) = 'array'
		    AND EXISTS (
		      SELECT 1 FROM jsonb_array_elements(m."${column}"->$2) AS item
		       WHERE jsonb_typeof(item) = 'object'
		         AND ${matchFoldSql("item->>'value'", '$4')} = ${matchFoldSql('$3::text', '$4')})
		  ORDER BY m.section_id`,
		[sectionTipo, componentTipo, text, MATCH_TRIM_PATTERN],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/**
 * The FREE-NAME candidates of tool_import_files' matcher (RCX-080): the records of
 * `sectionTipo` whose component `componentTipo` (items in `column`) has a FIRST
 * stored item — the first one that is neither null nor '' (readComponentItems'
 * hole filter), any lang — that may carry the extension-stripped basename
 * `basename`. Each answer carries that first item, verbatim, so the caller
 * decides with its own exact comparison (import_files_match.ts basenamesMatch).
 *
 * A SOUND, TIGHT narrowing, with every value bound: fileBasename strips the
 * directory (up to the LAST '/' or '\') and then the extension after the last
 * '.', so a stored string whose basename equals `basename` has a LAST SEGMENT that
 * IS it, or is `basename + '.' + <no further '.'>` (review fold 72cdbc1a9b #7: the
 * '/<basename>' anywhere test admitted 'dir/<basename>_0001.jpg', and a deep shared
 * tree filled the refused window with false candidates). The segment regex is a
 * constant; the basename is bound. A first item that is not a plain string value
 * (a number, a nested value) cannot be judged here and is always a candidate. Ids and that one item only — never the record's other
 * columns. At most `limit` rows (the caller asks one more than it accepts and
 * refuses a full window: truncation is not an answer) — of the rows `scope`
 * admits: the window is taken AFTER the read scope, never before.
 */
export async function readFirstItemBasenameCandidates(
	tableName: string,
	sectionTipo: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	basename: string,
	limit: number,
	scope: CandidateRowScope,
): Promise<{ section_id: number; item: unknown }[]> {
	assertMatrixTable(tableName);
	if (!(MATRIX_JSONB_COLUMNS as readonly string[]).includes(column)) {
		throw new DedaloError('internal.invariant', {
			message: `readFirstItemBasenameCandidates: '${column}' is not a matrix jsonb column`,
			coordinates: { table: tableName },
		});
	}
	// The read scope is IN the statement (RCY-382 review fold): the window below
	// counts only records the caller may read, so its refusal ("more than N
	// records may hold this name") is no threshold oracle over records outside it.
	const scoped = await scope(
		basenameCandidateRows(tableName, sectionTipo, column, componentTipo, basename),
	);
	const rows = (await sql.unsafe(
		`SELECT candidates.section_id, candidates.item
		   FROM (${scoped.sql}) AS candidates
		  ORDER BY candidates.section_id
		  LIMIT $${scoped.params.length + 1}`,
		[...scoped.params, limit] as (string | number | null)[],
	)) as { section_id: number; item: unknown }[];
	return rows.map((row) => ({ section_id: Number(row.section_id), item: row.item }));
}

/**
 * The read scope a caller of {@link readFirstItemBasenameCandidates} applies to its
 * candidate rows — security/record_scope.ts `rowScopeFor(principal)` (the record
 * store stays free of the security layer): a bound SELECT of the rows of `rows`
 * the principal may read, same columns.
 */
export type CandidateRowScope = (rows: {
	readonly sql: string;
	readonly params: readonly unknown[];
}) => Promise<{ readonly sql: string; readonly params: readonly unknown[] }>;

/**
 * The UNSCOPED, unwindowed candidate rows of {@link readFirstItemBasenameCandidates}
 * as a bound SELECT of `(section_tipo, section_id, item)` — the shape the scope
 * wraps. Table + column are allowlist-validated identifiers (the caller checked);
 * every value is bound.
 */
function basenameCandidateRows(
	tableName: MatrixTableName,
	sectionTipo: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	basename: string,
): { sql: string; params: unknown[] } {
	return {
		sql: `SELECT m.section_tipo, m.section_id, f.item
		   FROM "${tableName}" AS m
		   CROSS JOIN LATERAL (
		     SELECT e.item,
		            CASE WHEN jsonb_typeof(e.item) = 'string' THEN e.item #>> '{}'
		                 WHEN jsonb_typeof(e.item) = 'object'
		                      AND jsonb_typeof(e.item->'value') = 'string' THEN e.item->>'value'
		                 WHEN jsonb_typeof(e.item) = 'object'
		                      AND jsonb_typeof(e.item->'value') IS NULL THEN ''
		            END AS text
		       FROM jsonb_array_elements(
		              CASE WHEN jsonb_typeof(m."${column}"->$2) = 'array' THEN m."${column}"->$2
		                   ELSE jsonb_build_array(m."${column}"->$2) END
		            ) WITH ORDINALITY AS e(item, ord)
		      WHERE e.item IS NOT NULL AND e.item <> 'null'::jsonb AND e.item <> '""'::jsonb
		      ORDER BY e.ord
		      LIMIT 1
		   ) AS f
		   CROSS JOIN LATERAL (SELECT regexp_replace(f.text, '^.*[/\\\\]', '') AS seg) AS s
		  WHERE m.section_tipo = $1
		    AND (f.text IS NULL
		         OR s.seg = $3
		         OR (left(s.seg, length($3) + 1) = $3 || '.'
		             AND strpos(substr(s.seg, length($3) + 2), '.') = 0))`,
		params: [sectionTipo, componentTipo, basename],
	};
}

/**
 * The records of `sectionTipo` (never `exceptSectionId`; `null` excepts none —
 * the media-address probe of media/stem_address.ts, where the owner's OWN record
 * under another sibling is a holder too) whose component
 * `componentTipo` stores an item whose `value` is `value` BYTE-EXACT, ascending,
 * at most `limit`. The one read behind the `properties.image_id` stem
 * uniqueness rule (media/stem_rules.ts): ONE containment probe on the whole
 * column — `"<column>" @> '{"<tipo>":[{"value":"<v>"}]}'` — which is the shape
 * the per-column `jsonb_path_ops` GIN indexes answer (an item with more keys,
 * lang included, still contains the probe). Exact on the stored bytes: a
 * stored value differing by surrounding whitespace resolves to the same stem
 * (the resolver trims) but is not matched here — stated in the WC entry.
 *
 * NO PRINCIPAL, NO PROJECT FILTER: a uniqueness check must see every record of
 * the section, whatever the curator may read — it answers ids only, never a
 * stored value.
 *
 * `afterSectionId` (keyset page, RCD-37 review): only ids above it — the
 * address probe reads EVERY holder page by page instead of a silent cap.
 *
 * `foldCase` (RCZ-039): match `value` under a CASE- and NORMALIZATION-INSENSITIVE
 * filesystem's equality ({@link stemFoldSql}) — a media file stem: on APFS, an SMB NAS
 * or a Docker Desktop bind mount `MI-001` and `mi-001` are one file. Answered by the
 * folded-value index ({@link foldedHolderSql}, RDA-175): the bulk doors (CSV import,
 * archive restore) claim once per record they write.
 */
export async function readOtherSectionIdsHoldingValue(
	...asked: Parameters<typeof holdingValueStatement>
): Promise<number[]> {
	const { text, params } = holdingValueStatement(...asked);
	const rows = (await sql.unsafe(text, params)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

/** The statement of {@link readOtherSectionIdsHoldingValue}. */
function holdingValueStatement(
	tableName: string,
	sectionTipo: string,
	column: MatrixJsonbColumn,
	componentTipo: string,
	value: string,
	exceptSectionId: number | null,
	limit = 5,
	afterSectionId: number | null = null,
	foldCase = false,
): { text: string; params: (string | number | null)[] } {
	assertMatrixTable(tableName);
	if (!(MATRIX_JSONB_COLUMNS as readonly string[]).includes(column)) {
		throw new DedaloError('internal.invariant', {
			message: `readOtherSectionIdsHoldingValue: '${column}' is not a matrix jsonb column`,
			coordinates: { table: tableName },
		});
	}
	// Table + column are allowlist-validated identifiers; the probe is bound as
	// text and cast server-side (never a Bun-encoded object: ::text::jsonb). Through
	// the codec (RCY-416): a value jsonb cannot hold is request.invalid_data here,
	// never the bind's untyped 22P05.
	const probe = encodeForJsonb({ [componentTipo]: [{ value }] });
	// $2 is the containment probe, or (folded) the bare value; $5 the component tipo.
	const matches = foldCase ? foldedHolderSql(column, value) : `m."${column}" @> $2::text::jsonb`;
	return {
		text: `SELECT m.section_id
		   FROM "${tableName}" AS m
		  WHERE m.section_tipo = $1
		    AND ${matches}
		    AND ($3::integer IS NULL OR m.section_id <> $3::integer)
		    AND ($4::integer IS NULL OR m.section_id > $4::integer)
		  ORDER BY m.section_id
		  LIMIT ${Math.max(1, Math.trunc(limit))}`,
		params: foldCase
			? [sectionTipo, value, exceptSectionId, afterSectionId, componentTipo]
			: [sectionTipo, probe, exceptSectionId, afterSectionId],
	};
}

/**
 * SQL's half of the media stem fold: NFC + lower case, as `foldStem` (media/path.ts) — the
 * claim lock's key — folds in JS. The collation is NAMED: the database's own `lower()` folds
 * ASCII only under a `C` ctype, so there `Ánfora_1` and `ánfora_1` were accepted as two
 * stems of one file (RDA-187).
 */
function stemFoldSql(expression: string): string {
	return `lower(normalize(${expression}, NFC) COLLATE "pg_c_utf8")`;
}

/**
 * The rows whose component $5 holds $2 folded: the exact test on the row, reached — for
 * every name the index is certain to hold — through `<table>_string_fold_idx`.
 *
 * The index keys each stored value of the `string` column, folded, that is at most 255
 * characters and holds no quote and no backslash. A name of up to {@link INDEXED_NAME_CHARS}
 * characters therefore finds every value equal to it: a folded character is stored in at
 * most four (a letter and three marks). Any other name, or column, reads the section's rows.
 */
function foldedHolderSql(column: MatrixJsonbColumn, value: string): string {
	const exact = `EXISTS (SELECT 1
		             FROM jsonb_array_elements(
		                    CASE WHEN jsonb_typeof(m."${column}"->$5) = 'array'
		                         THEN m."${column}"->$5 ELSE '[]'::jsonb END) AS item
		            WHERE ${stemFoldSql("item->>'value'")} = ${stemFoldSql('$2::text')})`;
	const indexed =
		column === 'string' && [...value].length <= INDEXED_NAME_CHARS && !/["\\\p{Cc}]/u.test(value);
	return indexed ? `${FOLDED_VALUES_SQL} @> ARRAY[${stemFoldSql('$2::text')}] AND ${exact}` : exact;
}

const INDEXED_NAME_CHARS = 63;

/**
 * The indexed expression of `all_matrix_string_fold_idx` (db_pg_definitions.json, migration
 * 0022): the folded short values of a record's `string` column. Its text is the index's:
 * one character apart, and the planner reads the section's rows instead.
 */
const FOLDED_VALUES_SQL = `string_to_array(regexp_replace(lower(normalize(jsonb_path_query_array(m."string", '$.*[*].value ? (@.type() == "string" || @.type() == "number" || @.type() == "boolean").string() ? (@ like_regex "^[^\\"\\\\\\\\]{1,255}$")')::text, NFC) COLLATE "pg_c_utf8"), '^\\["|"\\]$', '', 'g'), '", "')`;

export const __test = { stemFoldSql, holdingValueStatement, FOLDED_VALUES_SQL };

export async function readMatrixRecord(
	tableName: string,
	sectionTipo: string,
	sectionId: number,
): Promise<MatrixRecord | null> {
	assertMatrixTable(tableName);

	// Build the projection once: each JSONB column plus its ::text twin.
	// Column names come from the fixed const above — never from input.
	const jsonbProjection = MATRIX_JSONB_COLUMNS.map(
		(column) => `"${column}", "${column}"::text AS "${column}__text"`,
	).join(', ');

	// Table and column identifiers are allowlist-validated constants; the two
	// user-facing values are bound parameters ($1, $2).
	const rows = (await sql.unsafe(
		`SELECT id, section_id, section_tipo, ${jsonbProjection}
		 FROM "${tableName}"
		 WHERE section_tipo = $1 AND section_id = $2
		 LIMIT 1`,
		[sectionTipo, sectionId],
	)) as Record<string, unknown>[];

	const row = rows[0];
	if (row === undefined) {
		return null;
	}

	const columns: MatrixRecord['columns'] = {};
	const rawText: MatrixRecord['rawText'] = {};
	for (const column of MATRIX_JSONB_COLUMNS) {
		columns[column] = row[column];
		rawText[column] = row[`${column}__text`] as string | null;
	}

	return {
		id: row.id as number,
		section_id: row.section_id as number,
		section_tipo: row.section_tipo as string,
		columns,
		rawText,
	};
}

/**
 * Read MANY records of one section by id — ONE `= ANY()` query for the whole
 * set, the batch twin of readMatrixRecord (identical projection, ::text twins
 * included). A section-list page resolving each row's record one query at a
 * time turns a 30-row page into 30 round-trips for a question a single ANY()
 * answers. Missing ids are simply absent from the returned map.
 */
export async function readMatrixRecordBatch(
	tableName: string,
	sectionTipo: string,
	sectionIds: readonly number[],
): Promise<Map<number, MatrixRecord>> {
	assertMatrixTable(tableName);
	const byId = new Map<number, MatrixRecord>();
	const ids = int4RowIds(sectionIds);
	if (ids.length === 0) return byId;

	const jsonbProjection = MATRIX_JSONB_COLUMNS.map(
		(column) => `"${column}", "${column}"::text AS "${column}__text"`,
	).join(', ');

	// Identifiers are allowlist-validated constants; values are bound. The id
	// set rides as a comma string through string_to_array (the driver does not
	// bind a JS array to ANY($n::int[]) — same pattern as readExistingSectionIds).
	const rows = (await sql.unsafe(
		`SELECT id, section_id, section_tipo, ${jsonbProjection}
		 FROM "${tableName}"
		 WHERE section_tipo = $1
		   AND section_id = ANY(string_to_array($2, ',')::int[])`,
		[sectionTipo, ids.join(',')],
	)) as Record<string, unknown>[];

	for (const row of rows) {
		const columns: MatrixRecord['columns'] = {};
		const rawText: MatrixRecord['rawText'] = {};
		for (const column of MATRIX_JSONB_COLUMNS) {
			columns[column] = row[column];
			rawText[column] = row[`${column}__text`] as string | null;
		}
		byId.set(row.section_id as number, {
			id: row.id as number,
			section_id: row.section_id as number,
			section_tipo: row.section_tipo as string,
			columns,
			rawText,
		});
	}
	return byId;
}

/**
 * {@link readMatrixRecordBatch} under a BYTE bound (RDA-042, weighed_rows.ts): the
 * records when the whole batch weighs at most `maxBytes`, none of them otherwise —
 * and the weight either way. WITHOUT the `::text` twins: a read serves the parsed
 * columns, and the twin (byte-faithful writeback: the archive's) doubles the memory.
 */
export async function readMatrixRecordBatchWithin(
	tableName: string,
	sectionTipo: string,
	sectionIds: readonly number[],
	maxBytes: number,
	/** Load (and weigh) these columns alone; reading another throws (partial_record.ts). */
	jsonb: readonly MatrixJsonbColumn[] = MATRIX_JSONB_COLUMNS,
): Promise<{ records: Map<number, MatrixRecord>; bytes: number }> {
	assertMatrixTable(tableName);
	const ids = int4RowIds(sectionIds);
	if (ids.length === 0) return { records: new Map(), bytes: 0 };
	const plain = ['id', 'section_id', 'section_tipo'] as const;
	for (const column of jsonb) assertJsonbColumn(column);
	const projection = [...plain, ...jsonb].map((column) => `"${column}"`).join(', ');
	const { rows, bytes } = await readWeighedRows(
		{
			sql: `SELECT ${projection} FROM "${tableName}"
			      WHERE section_tipo = $1
			        AND section_id = ANY(string_to_array($2, ',')::int[])`,
			params: [sectionTipo, ids.join(',')],
		},
		{ plain, jsonb },
		maxBytes,
	);
	const records = new Map(
		rows.map((row) => [row.section_id as number, textlessRecordOf(row, jsonb)]),
	);
	return { records, bytes };
}

/** Identifier gate: a projected column is one of the closed set. */
function assertJsonbColumn(column: string): void {
	if ((MATRIX_JSONB_COLUMNS as readonly string[]).includes(column)) return;
	throw new DedaloError('internal.invariant', {
		message: `Refusing unknown matrix column '${column}' (identifier allowlist, spec §7.6)`,
	});
}

/** A fetched row as a MatrixRecord that carries no `::text` twin. */
function textlessRecordOf(
	row: Record<string, unknown>,
	loaded: readonly MatrixJsonbColumn[],
): MatrixRecord {
	const columns: MatrixRecord['columns'] = {};
	for (const column of loaded) columns[column] = row[column];
	guardUnloadedColumns(
		columns,
		MATRIX_JSONB_COLUMNS.filter((column) => !loaded.includes(column)),
	);
	return {
		id: row.id as number,
		section_id: row.section_id as number,
		section_tipo: row.section_tipo as string,
		columns,
		rawText: {},
	};
}

/**
 * EVERY section_id a section holds, ascending — the enumeration the archive
 * extraction (core/archive/extract.ts) walks. It answers ids only: the rows
 * themselves are read in batches through readMatrixRecordBatch, so a section of
 * a million records never has to be held in memory as parsed jsonb twice.
 */
export async function readSectionIdsOfSection(
	tableName: string,
	sectionTipo: string,
): Promise<number[]> {
	assertMatrixTable(tableName);
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${tableName}" WHERE section_tipo = $1 ORDER BY section_id`,
		[sectionTipo],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}
