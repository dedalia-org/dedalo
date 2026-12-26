/**
 * Time Machine component-search conformer — the dd15 twin of the standard
 * search builders (src/core/search/builders), for the flat matrix_time_machine
 * table whose components map to PHYSICAL SCALAR COLUMNS rather than tipo-keyed
 * jsonb. This is the TS port of PHP's `search_tm` + the five `trait.search_*_tm`
 * traits (component_{number,date,string_common,relation_common,json}_tm).
 *
 * The dd15 virtual section exposes seven column-components; each maps to a
 * physical column of matrix_time_machine and a comparison KIND:
 *
 *   Id           dd1573 → id              number
 *   When         dd559  → "timestamp"     date
 *   Who          dd578  → user_id         relation (scalar user id)
 *   Section tipo dd1772 → section_tipo    string (scalar varchar)
 *   Section id   dd1212 → section_id      number
 *   Process      dd1371 → bulk_process_id number
 *   Value        dd1574 → data            json (secret-free text contains — RCY-025)
 *   (tipo)       dd577  → tipo            string  (also the record-snapshot key)
 *
 * Before this, buildTmWhere ignored every component clause and returned ALL
 * rows (Time Machine search silently did nothing). Emits direct-column SQL with
 * `$N` positional params (matrix_time_machine has no per-type jsonb column, so
 * the jsonb-path builders do not apply). Operators mirror the `_tm` traits;
 * date directional operators follow WC-036 (the whole-period span semantics).
 *
 * SECURITY: column names come only from the fixed TM_FILTER_COLUMNS map (never
 * client input); every comparison VALUE travels as a bound `$N` parameter.
 */

import { allComponentModels } from '../components/registry.ts';
import { isEmptySearchInput, searchLeafQ, searchValues } from '../concepts/search_terms.ts';
import { filterOperatorOf, isReferencedByLeaf, isReferencesLeaf } from '../concepts/sqo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { tiposOfModelsSubquerySql } from '../ontology/model_tipos_sql.ts';
import {
	dateComparison,
	type NormalizedDate,
	normalizeDateQ,
	timeMachineDatePredicates,
} from '../search/builders/builder_date.ts';
import { splitOpenRange } from '../search/builders/open_range.ts';
import {
	assertOperatorTakesValue,
	assertUnaddressedLeafEmpty,
	assertValueCount,
	oneOperator,
} from '../search/leaf_law.ts';
import { TM_COLUMN_MATRIX_ID } from '../tm_record/tm_record.ts';

/** How a dd15 column-component compares (its physical column + value kind). */
interface TmColumn {
	/** Physical matrix_time_machine column (already SQL-safe; quoted where needed). */
	column: string;
	kind: 'number' | 'date' | 'string' | 'json' | 'relation';
}

/** dd15 column-component tipo → physical column + kind (PHP DEDALO_TIME_MACHINE_COLUMN_*). */
const TM_FILTER_COLUMNS: Readonly<Record<string, TmColumn>> = {
	[TM_COLUMN_MATRIX_ID]: { column: 'id', kind: 'number' }, // dd1573 Id = the TM row PK
	dd1212: { column: 'section_id', kind: 'number' },
	dd1371: { column: 'bulk_process_id', kind: 'number' },
	dd559: { column: '"timestamp"', kind: 'date' },
	dd578: { column: 'user_id', kind: 'relation' },
	dd577: { column: 'tipo', kind: 'string' },
	dd1772: { column: 'section_tipo', kind: 'string' },
	dd1574: { column: 'data', kind: 'json' },
};

const BOOLEAN_OPERATORS: ReadonlySet<string> = new Set(['$and', '$or', '$not', '$nand', '$nor']);

/** Mutable positional-parameter accumulator (buildTmWhere's `$N` convention). */
export interface ParamSink {
	params: unknown[];
	/**
	 * Set when any emitted leaf is a RANGE comparison (`>`, `>=`, `<`, `<=`) as
	 * opposed to equality / IS NULL / ILIKE. read_tm.ts reads this to decide
	 * whether the page query needs the optimisation barrier: a range predicate
	 * combined with the `id` sort has NO index that carries both, and the planner
	 * then walks the `id` PK filtering inline — which is catastrophic exactly when
	 * the filtered column CORRELATES with id. On this append-only log `timestamp`
	 * correlates almost perfectly, so a 2026 date search discarded 45,992,453 PK
	 * entries to return 10 rows (48.9 s). Equality leaves are NOT flagged: their
	 * column's `(col, id DESC)` index carries the equality AND the id order, and
	 * they are already 2.6 ms — barriering those would make them ~170x slower.
	 */
	rangePredicate?: boolean;
}

/** Register a value, return its `$N` placeholder. */
function bind(sink: ParamSink, value: unknown): string {
	sink.params.push(value);
	return `$${sink.params.length}`;
}

/** SQL comparison operators that select a RANGE rather than a point. */
const RANGE_OPERATORS: ReadonlySet<string> = new Set(['>', '>=', '<', '<=']);

/** Flag the sink when `cmp` is a range comparison (see ParamSink.rangePredicate). */
function markRange(sink: ParamSink, cmp: string): void {
	if (RANGE_OPERATORS.has(cmp)) sink.rangePredicate = true;
}

/** Unwrap the SQO q shape to its first scalar/object (array → [0], strip UI id). */
function firstQ(q: unknown): unknown {
	let value = Array.isArray(q) ? q[0] : q;
	if (value !== null && typeof value === 'object' && 'value' in (value as object)) {
		value = (value as { value: unknown }).value;
	}
	return value;
}

/** A LIKE pattern that matches q as a substring; q's own %/_ act as wildcards (PHP parity). */
function containsPattern(q: string): string {
	return `%${likeText(q)}%`;
}

/** A backslash is LIKE's escape character: doubled, it is the backslash that was typed (RDA-1672). */
function likeText(q: string): string {
	return q.replaceAll('\\', '\\\\');
}

/** A typed text as the snapshot's JSON spells it (a stored `\` is `\\` there, a `"` is `\"`). */
function jsonText(q: string): string {
	return JSON.stringify(q).slice(1, -1);
}

/** The number comparisons, longest first: '' and '==' are equality. */
const NUMBER_COMPARISON = /^(>=|<=|!=|==|>|<|=)?/;

/** One typed number, truncated to the column's integer; null when it is none. */
function typedInteger(text: string): number | null {
	const value = Number(text.trim());
	return text.trim() !== '' && Number.isFinite(value) ? Math.trunc(value) : null;
}

function emitNumber(col: string, rawQ: unknown, operator: string, sink: ParamSink): string | null {
	if (operator === '!*') return `${col} IS NULL`;
	if (operator === '*') return `${col} IS NOT NULL`;
	const typed = String(firstQ(rawQ) ?? '').trim();
	const effective = operator + typed;
	if (effective.includes('...')) return emitNumberRange(col, effective, sink);
	if (effective.includes(',')) return emitNumberList(col, effective, sink);
	const comparison = NUMBER_COMPARISON.exec(effective)?.[1] ?? '';
	// an operator these columns do not have ('-', '!!') was read as '='
	if (operator !== '' && comparison === '') refuseOperator(operator);
	const value = typedInteger(effective.slice(comparison.length));
	if (value === null) return '1=0'; // non-numeric input can never match (PHP parity)
	const sqlOp = comparison === '' || comparison === '==' ? '=' : comparison;
	markRange(sink, sqlOp);
	return `${col} ${sqlOp} ${bind(sink, value)}`;
}

/** `a...b`, either side open (the operator the panel offers); no side at all asks nothing. */
function emitNumberRange(col: string, effective: string, sink: ParamSink): string | null {
	const { low, high } = splitOpenRange(effective, (side) => side.trim());
	const parts: string[] = [];
	for (const [bound, sqlOp] of [
		[low, '>='],
		[high, '<='],
	] as const) {
		if (bound === null) continue;
		const value = typedInteger(bound);
		if (value === null) return '1=0';
		markRange(sink, sqlOp);
		parts.push(`${col} ${sqlOp} ${bind(sink, value)}`);
	}
	return parts.length === 0 ? null : `(${parts.join(' AND ')})`;
}

/** `a,b,c`: any of them. */
function emitNumberList(col: string, typed: string, sink: ParamSink): string {
	const values = typed.split(',').map(typedInteger);
	const known = values.filter((value) => value !== null);
	if (known.length === 0) return '1=0';
	return `(${known.map((value) => `${col} = ${bind(sink, value)}`).join(' OR ')})`;
}

/** An operator the column's kind does not have: refused, never read as another one. */
function refuseOperator(operator: string): never {
	throw new DedaloError('search.invalid_sqo', {
		message: `time machine search: operator '${operator.slice(0, 20)}' is not one this column has`,
		publicMessage: `The operator '${operator.slice(0, 20)}' cannot be used on this Time Machine column`,
	});
}

/**
 * Free text that is no date drops its clause (RCZ-100, the picker's text); with an
 * explicit operator it claims a date comparison: refused (search/leaf_law.ts).
 */
function notADate(rawQ: unknown, operator: string): null {
	if (operator === '' || typeof firstQ(rawQ) === 'object') return null;
	throw new DedaloError('search.invalid_sqo', {
		message: `time machine search: ${JSON.stringify(rawQ)?.slice(0, 80)} is no date for operator '${operator}'`,
		publicMessage: 'The date search cannot be applied: its value is not a date',
	});
}

function emitDate(col: string, rawQ: unknown, operator: string, sink: ParamSink): string | null {
	if (operator === '!*') return `${col} IS NULL`;
	if (operator === '*') return `${col} IS NOT NULL`;
	const date: NormalizedDate | null = normalizeDateQ(rawQ);
	if (date === null) return notADate(rawQ, operator);
	const predicates = timeMachineDatePredicates(date, dateComparison(date, operator));
	// A yearless q (e.g. `{start:{hour:14}}` typed into the dd559 "When" field)
	// has no expression on a timestamptz column — timeMachineDatePredicates
	// returns null and the clause is DROPPED, the same contract builder_date.ts
	// applies on the matrix_activity path. leaf.q reaches here straight from the
	// client SQO, so anything else here is a 500 from ordinary user input.
	if (predicates === null) return null;
	const parts = predicates.map((predicate) => {
		// Every date match is a range — even "on this day" is `>= d AND < d+1`.
		markRange(sink, predicate.cmp);
		return `${col} ${predicate.cmp} ${bind(sink, predicate.bound)}::${predicate.cast}`;
	});
	return parts.length > 1 ? `(${parts.join(' AND ')})` : (parts[0] as string);
}

/**
 * `!*` / `*` of a code column: empty, or holding a code. Null for any other question; beside
 * a value the star anchors it (`*x`, "ends with"), as in every text field.
 */
function codePresence(col: string, operator: string, text: string): string | null {
	if (operator === '!*') return `(${col} IS NULL OR ${col} = '')`;
	if (operator !== '*' || !isOnlyStars(text)) return null;
	return `(${col} IS NOT NULL AND ${col} != '')`;
}

/** Scalar varchar columns (tipo, section_tipo): exact by default, ILIKE for wildcards. */
function emitString(col: string, rawQ: unknown, operator: string, sink: ParamSink): string | null {
	const text = String(firstQ(rawQ) ?? '');
	const presence = codePresence(col, operator, text);
	if (presence !== null) return presence;
	const effective = operator !== '' ? operator + text : text;
	if (effective === '') return null;
	if (effective.startsWith('!!')) refuseOperator('!!');
	// '=' ("similar to") on a code is equality too: it was compared with its own sign
	const equal = operator === '=' ? 1 : (/^==?/.exec(effective)?.[0].length ?? 0);
	if (equal > 0) return `${col} = ${bind(sink, effective.slice(equal))}`;
	// '!=' / '-' → not-contains (PHP resolve_different / not_contain _tm).
	const negated = negatedQ(effective);
	if (negated !== null) return `${col} NOT ILIKE ${bind(sink, containsPattern(negated))}`;
	if (effective.startsWith('*') || effective.endsWith('*')) {
		return `${col} ILIKE ${bind(sink, wildcardPattern(effective))}`;
	}
	if (effective.length >= 2 && effective.startsWith("'") && effective.endsWith("'")) {
		return `${col} = ${bind(sink, effective.slice(1, -1))}`;
	}
	// Default: exact equality (PHP scalar-column default — avoids full scans on
	// the tipo/section_tipo code columns).
	return `${col} = ${bind(sink, effective)}`;
}

/**
 * A SECRET VALUE IS NEVER A SEARCH OPERAND (owner ruling D3 — RC deep audit
 * RCY-025, WC-2026-12-13-tm-value-filter-secret-free). Every display door masks a
 * `secretValue` model (security/secret_value.ts), but the Value filter and the
 * Value sort compare the RAW snapshot: an ILIKE on a dd133 row's `data` is a
 * prefix oracle on the stored credential hash (and on a v6 AES blob), for any
 * reader of the unscoped browse, global admins included; a jsonb sort ranks the
 * hash among known ones. So whenever a predicate or an order reads `data`, a row
 * that may hold a secret contributes NULL instead of its bytes:
 *  - a per-component row whose `tipo`'s ONTOLOGY model is a secretValue model;
 *  - a record-level row (`tipo = section_tipo`: the delete snapshot of a whole
 *    record) whose COLUMN MAP holds a secret tipo as a KEY — `data -> <column>
 *    ? <tipo>`, any column (the v7 `string` bag, a legacy era's own bag): where a
 *    slice lives. A row whose text merely NAMES the tipo (a profile's access
 *    entry, a preset's config) is not redacted — a spelling test over-redacted
 *    those and missed escaped spellings.
 * NULL matches neither ILIKE nor NOT ILIKE and sorts LAST in either direction
 * (buildTmOrderSql NULLS LAST): a secret row is never an operand. Model names are engine constants (the descriptor registry), never
 * client input; the ontology layer turns them into the live tipo subquery
 * (sql_confinement T3: no dd_ontology SQL here).
 */
function secretTiposSql(): string {
	return tiposOfModelsSubquerySql(
		allComponentModels()
			.filter((model) => model.secretValue === true)
			.map((model) => model.model),
	);
}

/**
 * SQL: may this matrix_time_machine row's `data` hold a secret value? (see
 * above). `table` qualifies the row's columns ('' in an unaliased WHERE).
 */
function snapshotMayHoldSecret(table: string): string {
	const prefix = table === '' ? '' : `${table}.`;
	const secretTipos = secretTiposSql();
	// CASE guards the jsonb_each: a non-object snapshot has no column map.
	const columnMapHoldsSecret =
		`CASE WHEN jsonb_typeof(${prefix}data) = 'object' THEN EXISTS (SELECT 1 FROM jsonb_each(${prefix}data) c(col, bag)` +
		` WHERE jsonb_typeof(c.bag) = 'object' AND c.bag ?| ARRAY(SELECT s.tipo::text FROM ${secretTipos} s(tipo))) ELSE false END`;
	return `(${prefix}tipo IN ${secretTipos} OR (${prefix}tipo = ${prefix}section_tipo AND ${columnMapHoldsSecret}))`;
}

/** The snapshot's text projection, NULL on a row that may hold a secret (RCY-025). */
export function secretFreeSnapshotText(table = ''): string {
	const prefix = table === '' ? '' : `${table}.`;
	return `(CASE WHEN ${snapshotMayHoldSecret(table)} THEN NULL ELSE CAST(${prefix}data AS text) END)`;
}

/** The snapshot jsonb for an ORDER BY, NULL on a row that may hold a secret (RCY-025). */
export function secretFreeSnapshotValue(table: string): string {
	const prefix = table === '' ? '' : `${table}.`;
	return `(CASE WHEN ${snapshotMayHoldSecret(table)} THEN NULL ELSE ${prefix}data END)`;
}

/** The `data` jsonb column (Value): compared as its SECRET-FREE text projection. */
function emitJson(col: string, rawQ: unknown, operator: string, sink: ParamSink): string | null {
	const q = String(firstQ(rawQ) ?? '');
	const presence = isOnlyStars(q) ? presencePredicate(col, operator) : null;
	if (presence !== null) return presence;
	const effective = operator !== '' ? operator + q : q;
	if (effective === '') return null;
	const { negated, pattern } =
		operator === '='
			? { negated: false, pattern: wildcardPattern(jsonText(q)) }
			: jsonLikePattern(effective);
	// `col` is the fixed TM_FILTER_COLUMNS entry for dd1574 — always `data`.
	return `${secretFreeSnapshotText()} ${negated ? 'NOT ILIKE' : 'ILIKE'} ${bind(sink, pattern)}`;
}

/** Nothing, or the `*` operator itself typed as the value. */
function isOnlyStars(text: string): boolean {
	return /^!?\**$/.test(text);
}

/** `!*` / `*`: the column's emptiness (no comparison of its bytes), else null. */
function presencePredicate(col: string, operator: string): string | null {
	if (operator === '!*') return `${col} IS NULL`;
	if (operator === '*') return `${col} IS NOT NULL`;
	return null;
}

/**
 * The Value q as an ILIKE pattern: `==` exact (the WHOLE snapshot, given as its JSON text),
 * `!=`/`-` negated contains, `*` anchors, else (and `=`, "similar to") contains.
 */
function jsonLikePattern(typed: string): { negated: boolean; pattern: string } {
	if (typed.startsWith('!!')) refuseOperator('!!');
	if (typed.startsWith('==')) return { negated: false, pattern: likeText(typed.slice(2)) };
	const effective = jsonText(typed);
	if (effective.startsWith('='))
		return { negated: false, pattern: wildcardPattern(effective.slice(1)) };
	const negatedInner = negatedQ(effective);
	if (negatedInner !== null) return { negated: true, pattern: containsPattern(negatedInner) };
	return { negated: false, pattern: wildcardPattern(effective) };
}

/** The inner text of a negated q (`!=x` / `-x`, `*` stripped), or null. */
function negatedQ(effective: string): string | null {
	if (effective.startsWith('!=')) return effective.slice(2).replaceAll('*', '');
	if (effective.startsWith('-')) return effective.slice(1).replaceAll('*', '');
	return null;
}

/** `*x*` / `*x` / `x*` → the anchored LIKE pattern; a bare q → contains. */
function wildcardPattern(effective: string): string {
	const hasLead = effective.startsWith('*');
	const hasTrail = effective.endsWith('*');
	const inner = likeText(effective.replaceAll('*', ''));
	if (hasLead && hasTrail) return `%${inner}%`;
	if (hasLead) return `%${inner}`;
	if (hasTrail) return `${inner}%`;
	return containsPattern(effective);
}

/** user_id scalar column (Who): a portal locator's section_id, or a bare id. */
function emitRelation(
	col: string,
	rawQ: unknown,
	operator: string,
	sink: ParamSink,
): string | null {
	if (operator === '!*') return `${col} IS NULL`;
	if (operator === '*') return `${col} IS NOT NULL`;
	const value = firstQ(rawQ);
	const id =
		value !== null && typeof value === 'object' && 'section_id' in (value as object)
			? (value as { section_id: unknown }).section_id
			: value;
	if (id === undefined || id === null || String(id) === '') return null;
	if (!['', '=', '==', '!=', '!=='].includes(operator)) refuseOperator(operator);
	const sqlOp = operator === '!=' || operator === '!==' ? '!=' : '=';
	return `${col} ${sqlOp} ${bind(sink, String(id))}`;
}

/** The leaf's operator: `*` / `!*` ask the same thing typed in the value box. */
function tmOperator(qOperator: unknown, q: unknown): string {
	if (typeof qOperator === 'string' && qOperator.trim() !== '') return qOperator.trim();
	const typed = firstQ(q);
	const text = typeof typed === 'string' ? typed.trim() : '';
	if (!/^!?\*+$/.test(text)) return '';
	return text.startsWith('!') ? '!*' : '*';
}

/** Conform ONE leaf (a component path clause) to TM column SQL, or null to drop it. */
function emitLeaf(leaf: Record<string, unknown>, sink: ParamSink): string | null {
	const path = Array.isArray(leaf.path) ? (leaf.path as { component_tipo?: string }[]) : [];
	const componentTipo = path[path.length - 1]?.component_tipo;
	if (componentTipo === undefined) {
		assertUnaddressedLeafEmpty(leaf);
		return null;
	}
	// OWN key only (RCZ-095): an inherited key ('toString', 'constructor') is
	// not a column, and read off the plain object it was a function that
	// matched no `kind` below — the leaf emitted `undefined` into the WHERE.
	const target = Object.hasOwn(TM_FILTER_COLUMNS, componentTipo)
		? TM_FILTER_COLUMNS[componentTipo]
		: undefined;
	if (target === undefined) {
		throw new DedaloError('engine.uncovered_scope', {
			message: `time machine search: component '${componentTipo}' has no matrix_time_machine column (uncovered — ledger, never silently narrowed)`,
			coordinates: { tipo: componentTipo },
		});
	}
	const values = searchValues(leaf.q);
	assertValueCount(values);
	return anyValue(values.map((value) => emitValue(target, value, leaf.q_operator, sink)));
}

/** One value's clause, and whether it excludes (`!*`, `!=x`, `-x`). */
interface TmClause {
	sql: string | null;
	negated: boolean;
}

/** The clauses of a leaf's values: any of the positive ones, none of the negated ones. */
function anyValue(clauses: readonly TmClause[]): string | null {
	const held = clauses.filter((clause) => clause.sql !== null);
	const positive = held.filter((clause) => !clause.negated).map((clause) => clause.sql);
	const parts = held.filter((clause) => clause.negated).map((clause) => clause.sql);
	if (positive.length > 0) {
		parts.unshift(positive.length === 1 ? (positive[0] as string) : `(${positive.join(' OR ')})`);
	}
	if (parts.length === 0) return null;
	return parts.length === 1 ? (parts[0] as string) : `(${parts.join(' AND ')})`;
}

/** Does the clause exclude? A `-` only on text: on a number it is a sign. */
function excludes(kind: TmColumn['kind'], q: unknown, operator: string): boolean {
	const asked = `${operator}${typeof firstQ(q) === 'object' ? '' : (firstQ(q) ?? '')}`.trim();
	return asked.startsWith('!') || (TEXT_KINDS.has(kind) && asked.startsWith('-'));
}

/** Text columns: beside a q_operator, every sign typed in the value is its text. */
const TEXT_KINDS: ReadonlySet<TmColumn['kind']> = new Set(['string', 'json']);

/** Conform ONE value of a leaf on its column. */
function emitValue(
	target: TmColumn,
	value: unknown,
	qOperator: unknown,
	sink: ParamSink,
): TmClause {
	// the panel's 'only_operator' is no value; an empty input contributes nothing (C41)
	const given = searchLeafQ(value);
	const read = { q: given, qOperator: tmOperator(qOperator, given) };
	const { kind } = target;
	const { q, qOperator: operator } = TEXT_KINDS.has(kind)
		? read
		: oneOperator(read, { list: kind === 'number', date: kind === 'date' });
	assertOperatorTakesValue(q, operator, TEXT_KINDS.has(kind));
	const negated = excludes(kind, q, operator ?? '');
	if (isEmptySearchInput(q, operator)) return { sql: null, negated };
	return { sql: emitColumn(target, q, operator ?? '', sink), negated };
}

/** The column kind's own emitter. */
function emitColumn(
	target: TmColumn,
	q: unknown,
	operator: string,
	sink: ParamSink,
): string | null {
	switch (target.kind) {
		case 'number':
			return emitNumber(target.column, q, operator, sink);
		case 'date':
			return emitDate(target.column, q, operator, sink);
		case 'string':
			return emitString(target.column, q, operator, sink);
		case 'json':
			return emitJson(target.column, q, operator, sink);
		case 'relation':
			return emitRelation(target.column, q, operator, sink);
		default:
			return unknownColumnKind(target.kind);
	}
}

/** The exhaustive end of emitLeaf's switch: a kind no emitter models is never `undefined` SQL. */
function unknownColumnKind(kind: never): never {
	throw new DedaloError('engine.uncovered_scope', {
		message: `time machine search: column kind '${String(kind)}' has no emitter`,
	});
}

/**
 * The Time Machine refusal of a `referenced_by` leaf
 * (WC-2026-10-30-search-referenced-by-leaf). The leaf compiles to a predicate
 * over T's SCOPED MATRIX ROW SET — `(section_tipo, section_id) IN (<the targets
 * stored in the source rows' relation column>)`, evaluated against T's matrix
 * rows under T's own WHERE (sql_assembler buildScopedRowSetSql). The Time
 * Machine conformer works over the flat matrix_time_machine log, whose rows are
 * snapshots, not T's record rows: that predicate has no form here. Pathless, the
 * leaf would fall into the drop below and WIDEN the list — so it refuses loudly
 * instead. `engine.uncovered_scope`, not
 * `request.invalid_options`: the leaf is VALID input (sanitizeClientSqo accepts
 * it for any section); what is missing is engine scope on this table — the same
 * code as the unmapped-component refusal in emitLeaf.
 */
function refuseReferencedBy(): never {
	throw new DedaloError('engine.uncovered_scope', {
		message:
			'time machine search: a referenced_by filter leaf has no matrix_time_machine form (uncovered — ledger, never silently widened)',
	});
}

/**
 * The same refusal for its inverse twin, the `references` leaf
 * (WC-2026-12-05-search-references-leaf): it compiles to `(section_tipo,
 * section_id) IN (<owners in matrix_relation_index>)` over T's MATRIX rows —
 * the index names live records, not the log's snapshots — so it has no
 * matrix_time_machine form either, and pathless it would WIDEN the list.
 */
function refuseReferences(): never {
	throw new DedaloError('engine.uncovered_scope', {
		message:
			'time machine search: a references filter leaf has no matrix_time_machine form (uncovered — ledger, never silently widened)',
	});
}

/** Refuse either relational leaf (referenced_by / references) — TM has a form for neither. */
function refuseRelationalLeaf(filter: object): void {
	if (isReferencedByLeaf(filter)) refuseReferencedBy();
	if (isReferencesLeaf(filter)) refuseReferences();
}

/**
 * Throw when ANY node of a TM read's sqo.filter is a `referenced_by` leaf — or
 * its inverse twin, a `references` leaf (the name kept for its callers).
 * buildTmWhere calls it FIRST, on every surface.
 */
export function assertNoTmReferencedBy(filter: unknown): void {
	if (filter === null || typeof filter !== 'object') return;
	refuseRelationalLeaf(filter);
	for (const child of filterChildren(filter)) assertNoTmReferencedBy(child);
}

/**
 * Refuse every `column_name` condition but `recordList`, the one the WHERE reads
 * (concepts/sqo.ts tmRecordListClause): any other was dropped, and the read answered the
 * whole history (RDA-673). One that asks nothing stays inert.
 */
export function assertTmColumnClauses(node: unknown, recordList: unknown): void {
	if (node === null || typeof node !== 'object') return;
	for (const child of filterChildren(node)) assertTmColumnClauses(child, recordList);
	if (!('column_name' in node) || node === recordList) return;
	const { q, q_operator, column_name } = node as Record<string, unknown>;
	if (isEmptySearchInput(q, q_operator as string | null)) return;
	throw new DedaloError('search.invalid_sqo', {
		message: `time machine search: column_name '${String(column_name).slice(0, 40)}' is honoured only as the filter's one top '$and' condition on 'tipo', with no filter_by_locators`,
		publicMessage:
			'This Time Machine condition cannot be applied: search the column by its component (path)',
	});
}

/** Does the filter compare the recorded value (dd1574)? */
export function comparesTmValue(node: unknown): boolean {
	if (node === null || typeof node !== 'object') return false;
	const { path } = node as { path?: unknown };
	const last = Array.isArray(path) ? path.at(-1) : undefined;
	if (TM_FILTER_COLUMNS[String(last?.component_tipo)]?.kind === 'json') return true;
	return filterChildren(node).some(comparesTmValue);
}

/** A filter object's child nodes, in walk order: an array's items, else each boolean operator's items. */
function filterChildren(filter: object): unknown[] {
	if (Array.isArray(filter)) return filter;
	const children: unknown[] = [];
	for (const key of BOOLEAN_OPERATORS) {
		const items = (filter as Record<string, unknown>)[key];
		if (Array.isArray(items)) children.push(...items);
	}
	return children;
}

/** One boolean-operator node's conformed parts joined under its operator (null when none). */
function joinTmGroup(opKey: string, parts: readonly string[]): string | null {
	if (parts.length === 0) return null;
	if (opKey === '$or') return `(${parts.join(' OR ')})`;
	if (opKey === '$not' || opKey === '$nand') return `NOT (${parts.join(' AND ')})`;
	if (opKey === '$nor') return `NOT (${parts.join(' OR ')})`;
	return `(${parts.join(' AND ')})`;
}

/**
 * Conform a dd15 sqo.filter tree into a matrix_time_machine WHERE fragment.
 * Returns null when the filter carries no component clause (e.g. only the record-list
 * clause, which buildTmWhere applies). A `column_name` leaf is skipped here:
 * {@link assertTmColumnClauses} has refused every one the WHERE does not read.
 */
export function conformTmFilter(filter: unknown, sink: ParamSink): string | null {
	if (filter === null || typeof filter !== 'object') return null;
	refuseRelationalLeaf(filter);
	const node = filter as Record<string, unknown>;

	const opKey = filterOperatorOf(node);
	if (opKey !== null) {
		const rawItems = Array.isArray(node[opKey]) ? (node[opKey] as unknown[]) : [];
		const parts = rawItems
			.map((item) => conformTmFilter(item, sink))
			.filter((part): part is string => part !== null && part !== '');
		return joinTmGroup(opKey, parts);
	}

	if ('column_name' in node) return null;
	return emitLeaf(node, sink);
}
