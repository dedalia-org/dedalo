/**
 * dataframe_control widget — the dd490 pairing integrity scan + orphan fix
 * (PHP widgets/dataframe_control wrapping dataframe_v7_migration::integrity_check).
 */

import { config } from '../../../config/config.ts';
import { int4RowIds } from '../../concepts/section_id.ts';
import { sql, sqlStateOf, withTransaction } from '../../db/postgres.ts';
import { DedaloError, isDedaloError } from '../../errors/index.ts';
import { reportIssue } from '../../errors/report_issue.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import {
	DATAFRAME_DATA_COLUMNS,
	fixDataframeOrphanEntries,
	frameKeyOf,
	historyKnownItemIds,
	isOrphanFrame,
	mainItemsOf,
	pairableItemIds,
} from '../../relations/dataframe.ts';
import type { Principal } from '../../security/permissions.ts';
import { dataframeScanTestScope } from './dataframe_scan_test_scope.ts';
import type { ReportEntry, WidgetModule, WidgetResponse } from './support.ts';

/**
 * The scan SEAM (test injection only; production always takes the default).
 *
 * `get_value`/`run_check` and `run_fix` are the SAME walk and differ by exactly
 * one argument — `fix`. Flip it and a panel load stops being a read-only
 * integrity report and becomes unscoped, irreversible orphan REMOVAL across
 * every matrix table. The seam lets a gate pin the argument each handler
 * constructs without ever running the scan.
 */
export type DataframeScan = (
	fix: boolean,
	scopedTables: string[] | null,
	budgets?: DataframeScanBudgets,
	actor?: number | null,
) => Promise<WidgetResponse>;

/** Models whose column is 'relation' (PHP get_components_with_relations). */
async function isRelationModel(model: string | null): Promise<boolean> {
	if (model === null || model === '') return true; // PHP empty() → true
	const { getColumnNameByModel } = await import('../../ontology/resolver.ts');
	return getColumnNameByModel(model) === 'relation';
}

const DATAFRAME_MAX_REPORT_ITEMS = 500;
const DATAFRAME_BATCH_SIZE = 500;

/**
 * Wall-clock budgets. The scan is a maintenance action an operator waits on,
 * NOT an unbounded job: without a budget one pathological table starves every
 * table after it (alphabetical order put `matrix_activity` third of 24, so the
 * other 21 were never reached). Basis: a warm full walk of `matrix` — the
 * largest table that actually holds frames — measured 18–24 s across its 99
 * batches on dedalo7_mdcat, so 45 s per table leaves headroom without letting
 * a single table run away. Exceeding a budget is NOT an error: it truncates
 * that table and says so in `coverage`.
 */
const DATAFRAME_TABLE_BUDGET_MS = 45_000;
const DATAFRAME_TOTAL_BUDGET_MS = 180_000;

/**
 * The two budgets, as the scan reads them. A SEAM (a gate shrinks them to
 * measure the cut in milliseconds); production always takes the defaults.
 */
export interface DataframeScanBudgets {
	tableMs: number;
	totalMs: number;
}

const DEFAULT_BUDGETS: DataframeScanBudgets = {
	tableMs: DATAFRAME_TABLE_BUDGET_MS,
	totalMs: DATAFRAME_TOTAL_BUDGET_MS,
};

/**
 * Tables the discovery pass will NOT walk, each with the reason the report
 * surfaces verbatim.
 *
 * (!) This is a NAMED, REASONED exemption list, not a silent filter — the AGENTS
 * "never silently narrow scope" rule. Every entry appears in `coverage` with
 * status 'exempt', and an exempt table makes `complete` FALSE: the scan is
 * explicitly not claiming these tables are clean, only that it chose not to
 * look.
 *
 * (!) `matrix_time_machine` is deliberately NOT here. The discovery SQL used to
 * carry `NOT IN ('matrix_time_machine')`, which was DEAD: that table has no
 * `relation` column at all (its jsonb payload is `data`), so the
 * relation-column discovery query cannot return it and never could. Listing it
 * would document a decision that is not being made — the reason it is skipped
 * is structural, not a judgement call. Do not re-add it.
 *
 * (!) The zero-frame property of the activity logs is EMPIRICAL, not
 * structural. They carry the same 15-column jsonb layout including `relation`,
 * and the ontology cannot prove a component never writes frames there (dd560,
 * the global component_iri label dataframe, is hard-coded in
 * component_iri/descriptor.ts and is unreachable by ontology recursion). Their
 * emptiness was measured three ways on dedalo7_mdcat (exhaustive GIN pass,
 * TABLESAMPLE, pg_stats MCV coverage) — measurement, which can go stale, is
 * why this is an exemption with a reason and not a deletion.
 */
export const DATAFRAME_SCAN_EXEMPT_TABLES: Readonly<Record<string, string>> = {
	matrix_activity:
		'append-only activity log (32.9M rows / 81 GB on a scale install); a full walk is ~85 s of pure I/O and cannot finish inside the statement timeout — measured zero matching rows, empirically not structurally',
	matrix_activity_diffusion:
		'append-only diffusion activity log; same shape and same reasoning as matrix_activity',
};

/** One table's outcome. `status` is the whole truth about what was examined. */
export interface TableCoverage {
	table: string;
	status: 'complete' | 'exempt' | 'no_relation_column' | 'budget_exhausted' | 'error';
	/** Required for every status that is not 'complete'. */
	reason?: string;
	rows_scanned: number;
	/** The cursor actually reached; rows above it were NOT examined. */
	last_id: number;
	batches: number;
}

/**
 * The completeness verdict — a PURE function so the tripwire can assert the
 * rule without a database.
 *
 * `complete` is true only when every discovered table was either walked to
 * exhaustion or carries no `relation` column at all (a structural fact the
 * column check proves, unlike an exemption, which is a judgement call). An
 * exemption, a budget truncation or a failed batch all make the scan
 * incomplete — so a caller can never read "0 orphans" as "database is clean"
 * without also reading `complete`.
 */
export function summarizeCoverage(coverage: TableCoverage[]): {
	complete: boolean;
	uncovered: string[];
} {
	const uncovered = coverage
		.filter((entry) => entry.status !== 'complete' && entry.status !== 'no_relation_column')
		.map((entry) => `${entry.table} [${entry.status}]: ${entry.reason ?? 'no reason given'}`);
	if (coverage.length === 0) {
		// FAIL CLOSED. An empty coverage array means the discovery pass returned
		// no tables at all — that is a broken discovery query, not a clean
		// database, and "complete: true" here would be completeness by vacuous
		// truth: the one claim this function exists to prevent.
		return {
			complete: false,
			uncovered: ['no tables were discovered — the scan examined nothing'],
		};
	}
	return { complete: uncovered.length === 0, uncovered };
}

/**
 * dataframe_control.get_value / run_check — the READ-ONLY dd490 pairing
 * integrity scan (PHP dataframe_v7_migration::integrity_check(null, false)
 * behind the widget's build_response): every relation entry that carries
 * pairing keys (id_key/section_id_key + main_component_tipo +
 * from_component_tipo) must find a main item with its id in some data column
 * of the SAME row; unmatched frames report as orphans (details capped at
 * 500).
 */
export async function dataframeControlGetValue(
	_options?: Record<string, unknown>,
	_principal?: Principal,
	scan: DataframeScan = dataframeControlScan,
): Promise<WidgetResponse> {
	return scan(false, null);
}

/**
 * dataframe_control.run_fix — the SAME scan with orphan REMOVAL: unpaired
 * frame locators are stripped from their relation arrays and the row is
 * updated in place (PHP integrity_check(null, true)). Gated on a scoped
 * scratch fixture (matrix_test) — the API call covers every matrix table.
 */
export async function dataframeControlRunFix(
	_options?: Record<string, unknown>,
	principal?: Principal,
	scan: DataframeScan = dataframeControlScan,
): Promise<WidgetResponse> {
	// RCX-276: every removal is authored — the Time Machine names who ran the fix.
	if (principal === undefined) {
		throw new DedaloError('internal.invariant', {
			message: 'dataframe_control.run_fix: no principal — an orphan removal needs its author',
		});
	}
	return scan(true, null, DEFAULT_BUDGETS, principal.userId);
}

/** One batch's outcome: its rows, or why the table stops here. */
type BatchOutcome =
	| { rows: Record<string, unknown>[] }
	| { status: 'budget_exhausted' | 'error'; reason: string };

/**
 * Read ONE batch, bounded by what is LEFT of the budgets (PERF-11 review): the
 * SELECT runs in its own transaction under `SET LOCAL statement_timeout` = the
 * smaller of the remaining budget and the request pool's own ceiling (never
 * raised above it). The budgets used to be checked only BETWEEN batches, so one
 * batch that walks a whole table (few rows match `LIKE '%id_key%'`) ran as long
 * as the table is large — the budget bounded nothing, and on an install without
 * a pool ceiling nothing else did either. A batch cut by the BUDGET truncates
 * the table (`budget_exhausted`); one cut by the pool ceiling, or failing any
 * other way, is an `error` — neither aborts the scan.
 */
async function readBatch(
	query: string,
	lastId: number,
	remainingMs: number,
	budgets: DataframeScanBudgets,
	scopeParams: readonly unknown[] = [],
): Promise<BatchOutcome> {
	const poolCeilingMs = config.ops.dbStatementTimeoutMs;
	const budgetBinds = poolCeilingMs <= 0 || remainingMs <= poolCeilingMs;
	const boundMs = Math.max(1, Math.floor(budgetBinds ? remainingMs : poolCeilingMs));
	try {
		const rows = await withTransaction(async () => {
			await sql.unsafe(`SET LOCAL statement_timeout = ${boundMs}`, []);
			return (await sql.unsafe(query, [lastId, ...scopeParams])) as Record<string, unknown>[];
		});
		return { rows };
	} catch (error) {
		const unexamined = `rows with id > ${lastId} were NOT examined`;
		if (budgetBinds && isDedaloError(error) && error.code === 'db.statement_timeout') {
			return {
				status: 'budget_exhausted',
				reason:
					`batch at id > ${lastId} ran past the ${boundMs}ms left of the budgets ` +
					`(per-table ${budgets.tableMs}ms, total ${budgets.totalMs}ms): ${unexamined}`,
			};
		}
		// SEC-18: the raw driver text goes to the server log; the report (an
		// ok:true payload) carries the failure's CODE and a deliberate sentence.
		console.error(`[dataframe_control] batch at id > ${lastId} failed:`, error);
		return {
			status: 'error',
			reason: `batch at id > ${lastId} failed (${failureCode(error)}; see the server log): ${unexamined}`,
		};
	}
}

/** The budget clock (ms): a gate's test-scope clock inside its call, else wall time. */
function scanNow(): number {
	return dataframeScanTestScope()?.now?.() ?? Date.now();
}

/**
 * The batch's row narrowing: a gate's test scope names its records (bound
 * parameters $2/$3 — never interpolated), else none (the production walk).
 */
function batchRowScope(): { sql: string; params: unknown[] } {
	const rows = dataframeScanTestScope()?.rows;
	if (rows === undefined) return { sql: '', params: [] };
	return {
		sql: ' AND section_tipo = $2 AND section_id = ANY($3::int[])',
		params: [rows.sectionTipo, int4RowIds([...rows.sectionIds])],
	};
}

/** When the table's walk started, when the scan did, and the budgets that bound both. */
interface ScanClock {
	tableStart: number;
	scanStart: number;
	budgets: DataframeScanBudgets;
}

/** The budget verdict NOW: why the table stops (rows after `lastId` unexamined), or null. */
function budgetCut(clock: ScanClock, batches: number, lastId: number): string | null {
	const tableElapsed = scanNow() - clock.tableStart;
	const totalElapsed = scanNow() - clock.scanStart;
	if (tableElapsed <= clock.budgets.tableMs && totalElapsed <= clock.budgets.totalMs) return null;
	return (
		`stopped after ${batches} batches / ${tableElapsed}ms ` +
		`(per-table budget ${clock.budgets.tableMs}ms, total ${clock.budgets.totalMs}ms): ` +
		`rows with id > ${lastId} were NOT examined`
	);
}

/** What examineRow needs of the table being walked. */
interface TableWalk {
	tableColumns: readonly string[];
	table: string;
	report: ScanReport;
	actor: number | null;
}

/**
 * One batch, row by row, the budget checked before EACH ROW (review fold): a
 * row's history read and, in fix mode, its locked fix transaction are real
 * work — a batch of them must not run past the budget. Advances `cursor`
 * (lastId = the last row examined); returns the cut reason, or null.
 */
async function examineBatch(
	rows: readonly Record<string, unknown>[],
	cursor: { lastId: number; rowsScanned: number },
	clock: ScanClock,
	batches: number,
	walk: TableWalk,
): Promise<string | null> {
	for (const row of rows) {
		const cut = budgetCut(clock, batches, cursor.lastId);
		if (cut !== null) return cut;
		cursor.rowsScanned++;
		cursor.lastId = Number(row.id);
		walk.report.scanned++;
		await examineRow(row, walk.tableColumns, walk.table, walk.report, walk.actor);
	}
	return null;
}

/** The failure's registered code or SQLSTATE — never its message. */
function failureCode(error: unknown): string {
	if (isDedaloError(error)) return error.code;
	return sqlStateOf(error) ?? 'unexpected';
}

export async function dataframeControlScan(
	fix: boolean,
	scopedTables: string[] | null,
	budgets: DataframeScanBudgets = DEFAULT_BUDGETS,
	actor: number | null = null,
): Promise<WidgetResponse> {
	if (fix && actor === null) {
		throw new DedaloError('internal.invariant', {
			message: 'dataframe_control: a fix run needs its author (actor)',
		});
	}
	const report: ScanReport = {
		scanned: 0,
		frames_checked: 0,
		legacy_unmigrated: 0,
		frame_first: 0,
		unresolved: 0,
		unresolved_items: [],
		orphans_fixed: 0,
		rows_changed: 0,
		errors: [],
	};

	// An EXPLICIT scope (tests, a future operator-chosen run) overrides the
	// exemptions: naming a table is a deliberate choice and must win. Only the
	// discovery pass consults DATAFRAME_SCAN_EXEMPT_TABLES.
	const scoped = scopedTables !== null;
	const tableRows = scoped
		? (scopedTables as string[]).map((table) => ({ table_name: table }))
		: ((await sql.unsafe(
				`SELECT table_name FROM information_schema.columns
					 WHERE column_name = 'relation' AND data_type = 'jsonb'
					   AND table_name LIKE 'matrix%'
					 ORDER BY table_name`,
				[],
			)) as { table_name: string }[]);
	const coverage: TableCoverage[] = [];
	const scanStart = scanNow();
	const dataColumns = DATAFRAME_DATA_COLUMNS;

	for (const { table_name: table } of tableRows) {
		const exemptReason = scoped ? undefined : DATAFRAME_SCAN_EXEMPT_TABLES[table];
		if (exemptReason !== undefined) {
			coverage.push({
				table,
				status: 'exempt',
				reason: exemptReason,
				rows_scanned: 0,
				last_id: 0,
				batches: 0,
			});
			continue;
		}

		const columnRows = (await sql.unsafe(
			`SELECT column_name FROM information_schema.columns
			 WHERE table_name = $1 AND data_type = 'jsonb'`,
			[table],
		)) as { column_name: string }[];
		const tableColumns = columnRows
			.map((row) => row.column_name)
			.filter((column) => dataColumns.includes(column));
		if (!tableColumns.includes('relation')) {
			coverage.push({
				table,
				status: 'no_relation_column',
				reason: 'no jsonb relation column — cannot hold frame locators (structural)',
				rows_scanned: 0,
				last_id: 0,
				batches: 0,
			});
			continue;
		}

		const selectColumns = tableColumns.map((column) => `"${column}"`).join(', ');
		const tableStart = scanNow();
		let lastId = 0;
		let batches = 0;
		let rowsScanned = 0;
		let status: TableCoverage['status'] = 'complete';
		let reason: string | undefined;

		const clock: ScanClock = { tableStart, scanStart, budgets };
		for (;;) {
			// Budgets are checked BEFORE issuing the next batch, so the cursor
			// recorded below is exactly the last id we actually examined.
			const cut = budgetCut(clock, batches, lastId);
			if (cut !== null) {
				status = 'budget_exhausted';
				reason = cut;
				report.errors.push(`${table} | ${reason}`);
				break;
			}
			const tableElapsed = scanNow() - tableStart;
			const totalElapsed = scanNow() - scanStart;

			// A cut or failed batch must NOT abort the whole scan: every later
			// table would silently go unexamined and the caller would get no
			// report at all (see readBatch).
			const rowScope = batchRowScope();
			const batch = await readBatch(
				`SELECT id, section_tipo, section_id, ${selectColumns}
				 FROM "${table}"
				 WHERE id > $1 AND (relation::text LIKE '%id_key%')${rowScope.sql}
				 ORDER BY id ASC LIMIT ${DATAFRAME_BATCH_SIZE}`,
				lastId,
				Math.min(budgets.tableMs - tableElapsed, budgets.totalMs - totalElapsed),
				budgets,
				rowScope.params,
			);
			if (!('rows' in batch)) {
				status = batch.status;
				reason = batch.reason;
				report.errors.push(`${table} | ${reason}`);
				break;
			}
			const rows = batch.rows;
			batches++;
			if (rows.length === 0) break;

			const cursor = { lastId, rowsScanned };
			const rowCut = await examineBatch(rows, cursor, clock, batches, {
				tableColumns,
				table,
				report,
				actor: fix ? actor : null,
			});
			lastId = cursor.lastId;
			rowsScanned = cursor.rowsScanned;
			if (rowCut !== null) {
				status = 'budget_exhausted';
				reason = rowCut;
				report.errors.push(`${table} | ${reason}`);
				break;
			}
		}

		coverage.push({ table, status, reason, rows_scanned: rowsScanned, last_id: lastId, batches });
	}

	// The completeness verdict rides WITH the counts, never separately: a caller
	// that reads `orphans: 0` must be able to see, in the same object, whether
	// the scan actually looked everywhere.
	const { complete, uncovered } = summarizeCoverage(coverage);
	const outcome = complete ? 'OK' : 'PARTIAL';
	const scope = complete
		? ''
		: ` - INCOMPLETE, ${uncovered.length} of ${coverage.length} tables not fully examined`;

	return {
		data: {
			scanned: report.scanned,
			frames_checked: report.frames_checked,
			orphans: report.unresolved,
			orphan_items: report.unresolved_items,
			legacy_unmigrated: report.legacy_unmigrated,
			frame_first: report.frame_first,
			orphans_fixed: report.orphans_fixed,
			complete,
			coverage,
			uncovered,
			errors: report.errors,
		},
		msg: fix
			? `${outcome}. Integrity scan done. Orphans removed: ${report.orphans_fixed}${scope}`
			: `${outcome}. Integrity scan done. Orphans found: ${report.unresolved}${
					report.legacy_unmigrated > 0
						? ` - legacy (pre-migration) frames: ${report.legacy_unmigrated}`
						: ''
				}${
					report.frame_first > 0
						? ` - frames awaiting their item (frame-first, kept): ${report.frame_first}`
						: ''
				}${scope}`,
		// Passed unconditionally: the ONE wrapping site
		// (api/handlers/dd_area_maintenance_api.ts) omits an empty list.
		errors: report.errors,
	};
}

/** The scan's running tally. */
interface ScanReport {
	scanned: number;
	frames_checked: number;
	legacy_unmigrated: number;
	/** Unpaired frames whose key the main's history never knew (frame-first — kept, RCX-276). */
	frame_first: number;
	unresolved: number;
	unresolved_items: string[];
	orphans_fixed: number;
	rows_changed: number;
	/** Fixed sentences, and the ReportIssue of a caught fix failure (P2-23). */
	errors: ReportEntry[];
}

/** A stored relation entry as the scan reads it. */
interface FrameLike {
	id_key?: unknown;
	section_id_key?: unknown;
	main_component_tipo?: unknown;
	from_component_tipo?: unknown;
	section_tipo?: unknown;
	section_id?: unknown;
}

/** Only dataframe PAIRING locators are checked: a key (id_key | section_id_key), a main and a slot. */
function isPairingLocator(el: unknown): el is FrameLike {
	if (el === null || typeof el !== 'object') return false;
	const frame = el as FrameLike;
	const keyed = frame.id_key !== undefined || frame.section_id_key !== undefined;
	return (
		keyed && frame.main_component_tipo !== undefined && frame.from_component_tipo !== undefined
	);
}

/** A pre-migration frame (no id_key) of a RELATION main: counted, never judged. */
async function isLegacyUnmigrated(frame: FrameLike): Promise<boolean> {
	if (frame.id_key !== undefined) return false;
	return isRelationModel(await getModelByTipo(String(frame.main_component_tipo)));
}

/** Every entry of the row's relation column, flattened (an absent / non-object column = none). */
function relationEntries(row: Record<string, unknown>): unknown[] {
	const relation = row.relation as Record<string, unknown> | null;
	if (relation === null || typeof relation !== 'object' || Array.isArray(relation)) return [];
	return Object.values(relation).flatMap((entries) => (Array.isArray(entries) ? entries : []));
}

/** One scanned row: its frames classified by THE ORPHAN LAW, then (fix) its orphans stripped. */
async function examineRow(
	row: Record<string, unknown>,
	tableColumns: readonly string[],
	table: string,
	report: ScanReport,
	actor: number | null,
): Promise<void> {
	const contextRef = `${table} ${row.section_tipo}_${row.section_id}`;
	const judge = rowJudge(row, tableColumns);
	const orphansOfRow: FrameLike[] = [];
	for (const el of relationEntries(row)) {
		if (await classifyFrame(el, judge, report, contextRef)) orphansOfRow.push(el as FrameLike);
	}
	if (actor !== null && orphansOfRow.length > 0) {
		await fixRow(table, row, orphansOfRow, actor, report, contextRef);
	}
}

/** The row's orphan verdict per frame (THE ORPHAN LAW against this row's main items and history). */
function rowJudge(
	row: Record<string, unknown>,
	tableColumns: readonly string[],
): (frame: FrameLike) => Promise<'paired' | 'orphan' | 'frame_first'> {
	const target = { sectionTipo: String(row.section_tipo), sectionId: Number(row.section_id) };
	const known = new Map<string, Set<string>>();
	return async (frame) => {
		const mainTipo = String(frame.main_component_tipo);
		const held = pairableItemIds(mainItemsOf(row, mainTipo, tableColumns));
		if (held.has(frameKeyOf(frame))) return 'paired';
		const knownIds = known.get(mainTipo) ?? (await historyKnownItemIds(target, mainTipo));
		known.set(mainTipo, knownIds);
		return (await isOrphanFrame(frame, knownIds, held)) ? 'orphan' : 'frame_first';
	};
}

/** Classify ONE relation entry into the report; true = an orphan (to fix). */
async function classifyFrame(
	el: unknown,
	judge: (frame: FrameLike) => Promise<'paired' | 'orphan' | 'frame_first'>,
	report: ScanReport,
	contextRef: string,
): Promise<boolean> {
	if (!isPairingLocator(el)) return false;
	report.frames_checked++;
	if (await isLegacyUnmigrated(el)) {
		report.legacy_unmigrated++;
		return false;
	}
	const verdict = await judge(el);
	if (verdict === 'frame_first') report.frame_first++;
	if (verdict !== 'orphan') return false;
	reportOrphan(el, report, contextRef);
	return true;
}

/** Tally one orphan; its line is reported up to DATAFRAME_MAX_REPORT_ITEMS. */
function reportOrphan(el: FrameLike, report: ScanReport, contextRef: string): void {
	report.unresolved++;
	if (report.unresolved_items.length >= DATAFRAME_MAX_REPORT_ITEMS) return;
	report.unresolved_items.push(
		`${contextRef} | ORPHAN frame: main ${el.main_component_tipo}` +
			` has no item id ${frameKeyOf(el)} (slot ${el.from_component_tipo},` +
			` target ${el.section_tipo ?? '?'}_${el.section_id ?? '?'})`,
	);
}

/**
 * The fix of one row (RCX-276): fixDataframeOrphanEntries RE-JUDGES every
 * scanned orphan under the row lock against the live main and its history —
 * a main item restored since the scan pairs its frame again, an entry edited
 * since no longer matches — and strips through the record-write chokepoint
 * with the main's frame-lane history row, authored by `actor`.
 */
async function fixRow(
	table: string,
	row: Record<string, unknown>,
	orphans: FrameLike[],
	actor: number,
	report: ScanReport,
	contextRef: string,
): Promise<void> {
	try {
		const removed = await fixDataframeOrphanEntries(
			table,
			String(row.section_tipo),
			Number(row.section_id),
			orphans as Record<string, unknown>[],
			actor,
		);
		report.orphans_fixed += removed;
		if (removed > 0) report.rows_changed++;
	} catch (error) {
		// The thrown text to the log; the report names the row + the registered body (P2-23).
		report.errors.push(
			reportIssue(error, {
				subsystem: 'dataframe_control',
				subject: `${contextRef} | fix failed`,
				code: 'maintenance.action_failed',
			}),
		);
	}
}

export const widget: WidgetModule = {
	spec: {
		id: 'dataframe_control',
		category: 'integrity',
		class: 'width_100',
		label: { kind: 'literal', text: 'Dataframe pairing integrity' },
	},
	apiActions: {
		get_value: dataframeControlGetValue,
		run_check: dataframeControlGetValue,
		run_fix: dataframeControlRunFix,
	},
	// NO `getValue` (WC-071): the module deliberately does not answer the
	// get_widget_value panel-load RQO. This scan walks EVERY matrix% table
	// end to end — on a scale install (dedalo7_mdcat: 24 tables / ~36.6M rows
	// / ~92 GB) a single invocation is ~80s of DB work that ends in a
	// statement_timeout cancel, and it was previously fired on every
	// area_maintenance page load, per admin, in both views. It is an OPERATOR
	// action now: the panel renders a "not run" state and the scan happens
	// only through apiActions.run_check / run_fix. The client peer must not
	// call get_widget_value for this widget — see the matching removal of
	// `dataframe_control.prototype.get_value` in the client module.
};
