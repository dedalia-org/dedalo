/**
 * PUBLIC TIER ↔ MATRIX RECONCILE (audit 2026-08-26 P1-12: LIFE-02, LIFE-07,
 * PUB-02, PUB-03).
 *
 * THE DEFECT THIS CLOSES. What the public tier holds — rows in the MariaDB
 * publication tables, the `.publication/dbs/` media markers that make a
 * record's media anonymously fetchable, and the per-record rdf/xml/markdown
 * documents — was maintained ONLY by live events: a publish run upserts, a
 * record delete unpublishes. Nothing ever compared the two stores. So a matrix
 * RESTORE (rows that vanish without a delete event), a delete whose unpublish
 * never settled, or a curator flipping a record to "not publishable" without a
 * re-publish left GHOSTS served indefinitely under stable public URLs — and a
 * re-published id later REPLACED a ghost's content at the same address.
 *
 * WHAT THIS IS. One `ReconcileDefinition` (core/reconcile/registry.ts) with
 * the registry's shape — dry-run / apply / gauge — over the pair:
 *
 *   MATRIX  the record exists AND its publication flag (component_publication
 *           → dd64/1; a section without the component is always publishable)
 *   TIER    (a) `.publication/dbs/<db>/<table>/<st>_<id>` markers,
 *           (b) `SELECT DISTINCT section_id` per sql target table when the
 *               MariaDB target answers, (c) the per-record files under
 *               `<files root>/<type>/<service>/` (the ONE producer's grammar,
 *               core/diffusion_bridge/published_files.ts)
 *
 * DRIFT (units of disagreement):
 *   - GHOST: the tier holds a record the matrix does not, or holds as
 *     unpublishable, or whose section the ontology no longer knows;
 *   - MISSING: the matrix flags a record publishable and a target of its
 *     section lacks it (REPORTED ONLY — publishing is a job with a principal
 *     and a plan, never a reconcile side effect). For a GLOBAL table only
 *     where the compiled plan writes it (globalWrittenProbe);
 *   - the dd1758 debt is reported beside them: rows still pending, and rows
 *     TERMINAL (PUB-02: a csv/json export still carrying a deleted record can
 *     only be settled by a re-publish — the operator must know).
 *
 * APPLY unpublishes GHOSTS only: the marker is dropped through the store's own
 * writer, the MariaDB row through the same executor a record delete uses,
 * the file by unlinking the exact path the producer named. MISSING stays a
 * report. A store that does not answer (a MariaDB target, an unmounted volume) is REPORTED in
 * `detail.unreachable` and the others are still compared — never
 * silent, never a throw that hides the rest. A store target whose writing
 * element's plan does not COMPILE is not judged at all (RCZ-178): the plan's
 * table-level override decides before the flag (RCY-093), so without it a
 * record the plan publishes would read as a ghost — the target is listed in
 * `detail.unjudgeable`, neither its ghosts nor its missing side compared, and
 * the apply's re-check removes nothing from it. A section the ontology stores
 * in a table this version does not hold is listed there too, none of its
 * records judged, and the rest of the scan completes (RDF-2).
 *
 * `scope` = section tipos: only records of those sections are examined
 * (markers/files keyed by them, targets that publish them). Schedule is
 * 'operator': the walk reads every target table and the whole marker store.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { sql, withSavepoint } from '../../../core/db/postgres.ts';
import {
	activityTable,
	DECIDED_BY_RECONCILE,
	ledgerConfirmedWithdrawals,
	owedUnpublishClause,
	RETRY_STAMP_KEY,
	serviceNameOf,
	unknownPublicationsSentence,
} from '../../../core/diffusion_bridge/diffusion_delete.ts';
import type { DiffusionSqlTarget } from '../../../core/diffusion_bridge/diffusion_map.ts';
import {
	getAllSectionDiffusionTargets,
	getElementIdentity,
} from '../../../core/diffusion_bridge/diffusion_map.ts';
import {
	globalRowKey,
	globalRowKeyLikePattern,
	parseGlobalRowKey,
} from '../../../core/diffusion_bridge/global_tables.ts';
import {
	canonicalNameOfLegacyFile,
	diffusionFilesRoot,
	directoriesOf,
	type EarlierFiles,
	legacyFlatDir,
	listEarlierFiles,
	MissingDiffusionFilesRootError,
	PER_RECORD_FILE_FORMATS,
	parsePublishedRecordFileName,
	recordFilesToWithdraw,
	withdrawRecordFiles,
} from '../../../core/diffusion_bridge/published_files.ts';
import {
	type MatrixVerdict,
	recordExists,
	recordPublicationVerdicts,
} from '../../../core/diffusion_bridge/record_verdict.ts';
import {
	fileTargetLockKey,
	OPERATOR_FENCE_BOUND_MS,
	remainingFenceBudget,
	sqlTargetLockKey,
	withTargetLock,
} from '../../../core/diffusion_bridge/target_lock.ts';
import { DedaloError, isDedaloError } from '../../../core/errors/index.ts';
import { syncPathAsync } from '../../../core/files/durable_async.ts';
import { emit } from '../../../core/log/emit.ts';
import { assertMediaMounted } from '../../../core/media/mounted_tree.ts';
import { findRecordTable, getSectionTableVerdict } from '../../../core/ontology/resolver.ts';
import { type ReconcileReport, unjudgedUnits } from '../../../core/reconcile/registry.ts';
import { planSectionOverride } from '../../api/publication_override.ts';
import { getCompiledPlan } from '../../plan/cache.ts';
import { escapeSqlIdentifier } from '../../plan/identifier.ts';
import type { PublicationPlan } from '../../plan/types.ts';
import { reportFailureText } from '../../report_line.ts';
import { applyTableState, markerStoreBase } from '../mediastore/media_index.ts';
import {
	boundedStatement,
	getTargetPool,
	isMissingDatabaseError,
	isMissingTableError,
	isStatementTimeoutError,
} from './db.ts';
import { executeSqlDeleteTargets } from './delete_record.ts';

/** Marker keys are `<tipo>_<id>` — the store's own grammar (media_index.ts). */
const MARKER_KEY = /^([a-z0-9]+)_([0-9]+)$/i;

/**
 * How long ONE probe statement may run on a MariaDB target (its `max_statement_time`, seconds)
 * before the SERVER ends it (errno 1969): that TABLE is listed as not compared, and the
 * database's other tables still are. The bound covers the statement, not the connect: a
 * connection that does not open is given up at {@link TARGET_PROBE_CEILING_MS} and the
 * DATABASE is listed unreachable.
 */
const TARGET_PROBE_SECONDS = 5;

/**
 * The client-side ceiling on one probe's wait, a little above the server bound so a
 * statement the server ends answers first. It counts EVERYTHING before the answer — waiting
 * for a pool connection, the connect, the statement — so its verdict is "the target did not
 * answer in time", and the database is listed unreachable for the rest of the scan: probing
 * its other tables would only queue more connections behind the one that hangs (P2-14). It
 * only stops WAITING; a statement that did start is still ended by the server bound.
 */
const TARGET_PROBE_CEILING_MS = (TARGET_PROBE_SECONDS + 2) * 1000;

/** One probe's answer: the ids, or why the table was not compared. */
type TierRows = number[] | 'unreachable' | 'too_slow';

export interface PublicTierGhost {
	store: 'marker' | 'mariadb' | 'file';
	/** `db|table` for marker/mariadb, `<type>:<service>` for a file. */
	target: string;
	section_tipo: string;
	section_id: number;
	reason: 'record_absent' | 'unpublishable' | 'unknown_section';
	/** The marker or file path (apply unlinks exactly this). */
	path?: string;
	/**
	 * A row of a GLOBAL table (`target` = `db|<global table>`), keyed there by
	 * `<section_tipo>_<section_id>` (core/diffusion_bridge/global_tables.ts).
	 */
	global?: true;
}

export interface PublicTierMissing {
	target: string;
	section_tipo: string;
	section_id: number;
}

export interface PublicTierScan {
	ghosts: PublicTierGhost[];
	missing: PublicTierMissing[];
	/**
	 * Stores that did not answer and were not compared: MariaDB databases by name, a
	 * `db|table (scan exceeded Ns)` whose scan the server ended at the probe bound (the
	 * database answered; its other tables are compared), and the `media marker store` /
	 * `published files` of a media volume that is not mounted.
	 */
	unreachable: string[];
	/**
	 * RCX-056: source tables more than one section claims (`db|table: A, B`) —
	 * keyed (section_id, lang) only, their rows cannot be attributed to one
	 * section, so they are neither compared nor applied. An ontology defect.
	 */
	shared_tables: string[];
	/**
	 * RCZ-178: store targets whose writing element's plan does not compile (`<store>
	 * <target> <section>: element <tipo> does not compile`) — its EXISTING records are not
	 * compared: without the plan's override one it publishes would read as a ghost. Fix the
	 * element. A record that does not exist is reported all the same (RDA-402).
	 * RDF-2: also a target of a section whose declared table this version does not hold —
	 * none of its records is compared, whatever store they are in. Fix the section's node.
	 */
	unjudgeable: string[];
	/** dd1758 unpublish_pending rows still retryable. */
	pending_debt: number;
	/** dd1758 rows no retry can settle (reason in misc.dd1758_retry.terminal). */
	terminal_debt: number;
	/** What was examined — so an empty report is legible. */
	examined: { targets: number; markers: number; mariadb_rows: number; files: number };
}

/** Every publishable record id of one section under a plan override (the MISSING side's ground truth). */
async function publishableIds(sectionTipo: string, override?: boolean): Promise<number[]> {
	const table = await findRecordTable(sectionTipo);
	if (table === null) return [];
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${table}" WHERE section_tipo = $1 ORDER BY section_id`,
		[sectionTipo],
	)) as { section_id: number }[];
	const ids = rows.map((row) => Number(row.section_id));
	const verdicts = await recordPublicationVerdicts(sectionTipo, ids, override);
	return ids.filter((id) => verdicts.get(id) === 'publishable');
}

/** Which store target a judgement is about: the targets of the section that write it. */
type TargetMatch = (target: DiffusionSqlTarget) => boolean | Promise<boolean>;

/**
 * RCY-093: the compiled table-level override (SectionPlan.publishable) the
 * runner's gate decides by FIRST, for the targets of a section that write one
 * store target. Several elements may write it: any `true` wins (a record some
 * plan publishes there is not a ghost), all-`false` → false, otherwise none.
 * An element that does not compile makes the target UNJUDGEABLE (RCZ-178: no
 * existing record of it is judged; an absent one still is, RDA-402) — unless another element's compiled `true` already publishes the record there.
 */
export type OverrideLookup = (sectionTipo: string, match: TargetMatch) => Promise<OverrideVerdict>;

/** RCZ-178: the writing element (tipo) whose plan does not compile — no verdict may be read. */
export interface Unjudgeable {
	unjudgeable: string;
	/** The reason when it is not that element's compile error. */
	why?: string;
	/** The matrix cannot say which of the section's records exist: not even an absent one is judged. */
	recordsUnreadable?: true;
}

/**
 * RDA-523: a map that names no section (the diffusion domain is unset or matches no node, or
 * declares nothing) knows no override: a marker of an existing record is not judged by it.
 */
const NO_DIFFUSION_MAP: Unjudgeable = {
	unjudgeable: '',
	why: 'the diffusion domain declares no published section (check DEDALO_DIFFUSION_DOMAIN)',
};

/**
 * RDF-2: a section the ontology stores in a table outside this version's set. The scan walks
 * every section the tier holds, so such a one is NAMED and skipped — the refusing record door
 * (getMatrixTableFromTipo, inside recordPublicationVerdicts) would end the whole run on it.
 */
async function misdeclaredSection(sectionTipo: string): Promise<Unjudgeable | null> {
	const verdict = await getSectionTableVerdict(sectionTipo);
	if (verdict.kind === 'table') return null;
	return {
		unjudgeable: '',
		why: `the section stores its records in '${verdict.name}', which is not a record table in this version (repoint or retire the section in the ontology)`,
		recordsUnreadable: true,
	};
}

/** Why a target is not judged, as the report says it. */
function unjudgeableReason(verdict: Unjudgeable): string {
	return verdict.why ?? `element ${verdict.unjudgeable} does not compile`;
}

/** The override a target is judged by, or why it cannot be judged. */
export type OverrideVerdict = boolean | undefined | Unjudgeable;

export function isUnjudgeable(verdict: OverrideVerdict): verdict is Unjudgeable {
	return typeof verdict === 'object';
}

export function overrideLookup(
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
	planOf: ElementPlanLookup,
): OverrideLookup {
	return async (sectionTipo, match) => {
		const misdeclared = await misdeclaredSection(sectionTipo);
		if (misdeclared !== null) return misdeclared;
		if (targetsBySection.size === 0) return NO_DIFFUSION_MAP;
		const matched: DiffusionSqlTarget[] = [];
		for (const target of targetsBySection.get(sectionTipo) ?? []) {
			if (await match(target)) matched.push(target);
		}
		return judgeOverrides(matched, sectionTipo, planOf);
	};
}

/** The matched targets' verdict: any compiled true wins; else a plan that fails is unjudgeable. */
async function judgeOverrides(
	matched: readonly DiffusionSqlTarget[],
	sectionTipo: string,
	planOf: ElementPlanLookup,
): Promise<OverrideVerdict> {
	const overrides: (boolean | undefined)[] = [];
	let unjudgeable: Unjudgeable | null = null;
	for (const target of matched) {
		const plan = await planOf(target.element_tipo);
		if (plan === null) unjudgeable ??= { unjudgeable: target.element_tipo };
		else overrides.push(planSectionOverride(plan, sectionTipo));
	}
	if (overrides.includes(true)) return true;
	return unjudgeable ?? combineOverrides(overrides);
}

/** The scan's override lookup: a target (`what`) it cannot judge is noted as it is answered. */
function notedOverrides(
	scan: PublicTierScan,
	overrideOf: OverrideLookup,
): (what: string, sectionTipo: string, match: TargetMatch) => Promise<OverrideVerdict> {
	return async (what, sectionTipo, match) => {
		const override = await overrideOf(sectionTipo, match);
		if (isUnjudgeable(override)) noteUnjudgeable(scan, `${what} ${sectionTipo}`, override);
		return override;
	};
}

/** Note a target the scan did not judge (RCZ-178), once per line. */
function noteUnjudgeable(scan: PublicTierScan, what: string, verdict: Unjudgeable): void {
	const line = `${what}: ${unjudgeableReason(verdict)}`;
	if (!scan.unjudgeable.includes(line)) scan.unjudgeable.push(line);
}

/** Any true → true; every one false → false; else none. PURE. */
export function combineOverrides(overrides: readonly (boolean | undefined)[]): boolean | undefined {
	if (overrides.includes(true)) return true;
	if (overrides.length > 0 && overrides.every((value) => value === false)) return false;
	return undefined;
}

/** A sql/socrata target writing `db|table` (its source table or one of its globals). */
function writesTable(database: string, table: string): TargetMatch {
	return (target) =>
		(target.type === 'sql' || target.type === 'socrata') &&
		target.database_name === database &&
		(target.table_name === table || (target.global_tables ?? []).includes(table));
}

/** A file target publishing into `<type>/<service>` (the effective service, RCY-095). */
function writesFileDir(type: string, service: string): TargetMatch {
	return async (target) =>
		target.type === type && (await elementServiceName(target.element_tipo)) === service;
}

/**
 * Append `value` to the `key` group IN PLACE (RCD-36). The scan groups every
 * marker / per-record file of a store by section: a spread-copy append
 * (`set(k, [...(get(k) ?? []), x])`) made one section of n entries cost n²/2
 * copies — 300k markers ≈ 4.5e10, hours for a post-restore dry run.
 */
export function appendToGroup<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
	const group = groups.get(key);
	if (group === undefined) groups.set(key, [value]);
	else group.push(value);
}

async function readdirQuiet(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
		throw error;
	}
}

/** One per-record file of a target directory. */
interface PublishedFile {
	id: number;
	sectionTipo: string;
	path: string;
	/** Written by an earlier engine, under its own name. */
	legacy: boolean;
}

/** The per-record files of `dir` (the canonical ones and earlier engines'), record by record. */
async function publishedFilesIn(dir: string | null, type: string): Promise<PublishedFile[]> {
	if (dir === null) return [];
	const files: PublishedFile[] = [];
	for (const name of await readdirQuiet(dir)) {
		const parsed = parsePublishedRecordFileName(type, name);
		if (parsed === null) continue;
		files.push({
			id: parsed.sectionId,
			sectionTipo: parsed.sectionTipo,
			path: `${dir}/${name}`,
			legacy: canonicalNameOfLegacyFile(type, name) !== null,
		});
	}
	return files;
}

/**
 * `SELECT DISTINCT section_id` of one target table; `'too_slow'` when the server ended the
 * scan at its bound, `'unreachable'` when the target did not answer. With `globalOf`, the
 * table is a GLOBAL table: only the keys of that section are read and parsed back to its
 * section ids.
 */
async function tierRowIds(
	database: string,
	table: string,
	globalOf: string | undefined,
	poolOf: TargetPoolOf | undefined,
): Promise<TierRows> {
	// The literal getTargetPool call stays HERE (target_lock_census exempts this
	// read-only holder by name); a gate's fake only replaces it.
	const pool = poolOf === undefined ? getTargetPool(database) : poolOf(database);
	try {
		return tierIdsOf(await withProbeCeiling(tierQuery(pool, table, globalOf)), globalOf);
	} catch (error) {
		return tierFailure(error);
	}
}

/**
 * The scan statement, bounded by the SERVER (P2-14: `max_statement_time` ends the statement
 * and its connection returns to the pool — a JS timer raced alone only stopped waiting: the
 * query kept its connection, and four slow probes held the pool publish and delete share).
 */
function tierQuery(
	pool: ReturnType<TargetPoolOf>,
	table: string,
	globalOf: string | undefined,
): Promise<unknown> {
	const select = `SELECT DISTINCT section_id FROM ${escapeSqlIdentifier(table)}`;
	if (globalOf === undefined)
		return pool.unsafe(boundedStatement(select, TARGET_PROBE_SECONDS), []);
	return pool.unsafe(boundedStatement(`${select} WHERE section_id LIKE ?`, TARGET_PROBE_SECONDS), [
		globalRowKeyLikePattern(globalOf),
	]);
}

/**
 * The client ceiling over a server-bound probe: a target that never answers at all (a
 * connect that hangs) is not waited on forever. The server's own bound fires first.
 */
async function withProbeCeiling<T>(query: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const ceiling = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`no answer within ${TARGET_PROBE_CEILING_MS}ms`)),
			TARGET_PROBE_CEILING_MS,
		);
	});
	try {
		return await Promise.race([query, ceiling]);
	} finally {
		clearTimeout(timer);
	}
}

/** The section ids of the scanned rows (a GLOBAL table's keys parsed back to its section). */
function tierIdsOf(rows: unknown, globalOf: string | undefined): number[] {
	const list = rows as { section_id: unknown }[];
	if (globalOf !== undefined) {
		return list
			.map((row) => parseGlobalRowKey(String(row.section_id), globalOf))
			.filter((id): id is number => id !== null);
	}
	return list.map((row) => Number(row.section_id)).filter((id) => Number.isSafeInteger(id));
}

/**
 * What a failed scan means. Missing table/database = nothing published there (the delete
 * executor's own errno posture). The server ending the scan at its bound = THIS table was
 * not compared, the database answered. Anything else = the target is unreachable — the
 * caller REPORTS it (`scan.unreachable`), never reads it as an empty tier.
 */
function tierFailure(error: unknown): TierRows {
	if (isMissingTableError(error) || isMissingDatabaseError(error)) return [];
	return isStatementTimeoutError(error) ? 'too_slow' : 'unreachable';
}

/** The ghost classification of a verdict, or null when the record belongs in the tier. */
function ghostReason(verdict: MatrixVerdict | undefined): PublicTierGhost['reason'] | null {
	switch (verdict) {
		case 'publishable':
			return null;
		case 'unpublishable':
			return 'unpublishable';
		case 'unknown_section':
			return 'unknown_section';
		case 'absent':
			return 'record_absent';
		default:
			return null; // no verdict: nothing is removed on a guess
	}
}

/**
 * The verdicts of a target whose override cannot be read (RDA-402): a record that does not
 * exist is a ghost under any plan; an existing one gets NO verdict — neither ghost nor held.
 */
async function absentOnly(
	verdicts: Promise<Map<number, MatrixVerdict>>,
): Promise<Map<number, MatrixVerdict>> {
	return new Map([...(await verdicts)].filter(([, verdict]) => !recordExists(verdict)));
}

/** The dd1758 debt counts (pending retryable / terminal), scoped when asked. */
async function debtCounts(
	scope: ReadonlySet<string> | null,
): Promise<{ pending: number; terminal: number }> {
	const params: unknown[] = [];
	const owed = owedUnpublishClause('relation', (payload) => `$${params.push(payload)}`);
	let scopeClause = '';
	if (scope !== null) {
		// PG array literal; tipos are alphanumerics, quoted anyway (array_in grammar).
		params.push(`{${[...scope].map((tipo) => `"${tipo.replace(/["\\]/g, '')}"`).join(',')}}`);
		scopeClause = ` AND (relation->'dd1763'->0->>'section_tipo') = ANY($${params.length}::text[])`;
	}
	let rows: { terminal: boolean; n: number }[];
	try {
		rows = (await sql.unsafe(
			`SELECT (misc->'${RETRY_STAMP_KEY}'->>'terminal') IS NOT NULL AS terminal, count(*)::int AS n
			 FROM "${activityTable()}"
			 WHERE section_tipo = 'dd1758' AND ${owed}${scopeClause}
			 GROUP BY 1`,
			params,
		)) as { terminal: boolean; n: number }[];
	} catch (error) {
		// A scratch activity table that was never materialized (test seam) holds no
		// debt. Bun's PostgresError carries the SQLSTATE in `errno` (`code` is the
		// driver's own ERR_POSTGRES_SERVER_ERROR); read both spellings.
		const { code, errno } = error as { code?: string; errno?: string };
		if (errno === '42P01' || code === '42P01') return { pending: 0, terminal: 0 };
		throw error;
	}
	const counts = { pending: 0, terminal: 0 };
	for (const row of rows) {
		if (row.terminal) counts.terminal += Number(row.n);
		else counts.pending += Number(row.n);
	}
	return counts;
}

/** The target's tables to scan: its globals always, its source table unless shared (RCX-056). */
function scannableTablesOf(
	scan: PublicTierScan,
	target: DiffusionSqlTarget,
	sectionTipo: string,
): ReturnType<typeof sqlTablesOf> {
	const shared = skipSharedSource(scan, target, sectionTipo);
	return sqlTablesOf(target).filter((table) => table.global || !shared);
}

/** RCX-056: a source table other sections also claim is reported once, never scanned. */
function skipSharedSource(
	scan: PublicTierScan,
	target: DiffusionSqlTarget,
	sectionTipo: string,
): boolean {
	if (target.shared_with === undefined || target.shared_with.length === 0) return false;
	const line = `${target.database_name}|${target.table_name}`;
	if (!scan.shared_tables.some((entry) => entry.startsWith(`${line}:`))) {
		const sections = [sectionTipo, ...target.shared_with].sort();
		scan.shared_tables.push(`${line}: claimed by ${sections.join(', ')}`);
	}
	return true;
}

/** Verdicts memoized per (section, override) — one matrix read per id per judgement rule. */
function verdictMemo(): (
	sectionTipo: string,
	ids: number[],
	override?: OverrideVerdict,
) => Promise<Map<number, MatrixVerdict>> {
	const cache = new Map<string, Map<number, MatrixVerdict>>();
	const read = async (
		sectionTipo: string,
		ids: number[],
		override: OverrideVerdict,
	): Promise<Map<number, MatrixVerdict>> => {
		if (isUnjudgeable(override)) {
			if (override.recordsUnreadable) return new Map();
			return absentOnly(read(sectionTipo, ids, undefined));
		}
		const cacheKey = `${sectionTipo}|${String(override)}`;
		const cached = cache.get(cacheKey) ?? new Map<number, MatrixVerdict>();
		const unknown = ids.filter((id) => !cached.has(id));
		if (unknown.length > 0) {
			for (const [id, verdict] of await recordPublicationVerdicts(sectionTipo, unknown, override))
				cached.set(id, verdict);
		}
		cache.set(cacheKey, cached);
		return cached;
	};
	return read;
}

/** The section's publishable ids, read once per override. */
function publishableMemo(sectionTipo: string): (override?: boolean) => Promise<number[]> {
	const cache = new Map<string, Promise<number[]>>();
	return (override) => {
		const cacheKey = String(override);
		let pending = cache.get(cacheKey);
		if (pending === undefined) {
			pending = publishableIds(sectionTipo, override);
			cache.set(cacheKey, pending);
		}
		return pending;
	};
}

/** The MariaDB pool of one target database (injectable: a gate scans without a server). */
export type TargetPoolOf = typeof getTargetPool;

/**
 * The root of a store that lives on the media volume, or null when it cannot be compared:
 * no root configured, or the volume is not mounted — LISTED then, because a bare mount
 * point read as a store says "nothing is published" of everything that is.
 */
function volumeStore(
	scan: PublicTierScan,
	label: string,
	resolve: () => string | null,
): string | null {
	try {
		return resolve();
	} catch (error) {
		if (error instanceof MissingDiffusionFilesRootError) return null;
		if (!isDedaloError(error) || error.code !== 'media.not_configured') throw error;
		console.error(`[public_tier] ${label} not compared:`, error);
		scan.unreachable.push(label);
		return null;
	}
}

/**
 * THE DRY RUN: compare every tier store against the matrix. Writes nothing.
 */
export async function scanPublicTier(
	scope?: readonly string[],
	/** Gate seams: the target pool, and the element plans (an element that does not compile). */
	options: { poolOf?: TargetPoolOf; planOf?: ElementPlanLookup } = {},
): Promise<PublicTierScan> {
	const poolOf = options.poolOf;
	const inScope = scope === undefined || scope.length === 0 ? null : new Set(scope);
	const scan: PublicTierScan = {
		ghosts: [],
		missing: [],
		unreachable: [],
		shared_tables: [],
		unjudgeable: [],
		pending_debt: 0,
		terminal_debt: 0,
		examined: { targets: 0, markers: 0, mariadb_rows: 0, files: 0 },
	};
	const verdictOf = verdictMemo();
	const targetsBySection = await getAllSectionDiffusionTargets();
	const planOf = options.planOf ?? elementPlanLookup();
	const overrideOf = notedOverrides(scan, overrideLookup(targetsBySection, planOf));
	const unknown = await unknownPublicationsSentence();
	if (unknown !== null)
		noteUnjudgeable(scan, 'every MariaDB and file target', { ...NO_DIFFUSION_MAP, why: unknown });

	// (a) the marker store — every dbs/<db>/<table>/<key>, whatever the ontology says now.
	const base = volumeStore(scan, 'media marker store', () => {
		const store = markerStoreBase();
		if (store !== null) assertMediaMounted(store);
		return store;
	});
	if (base !== null) {
		const dbsDir = path.join(base, 'dbs');
		for (const dbName of await readdirQuiet(dbsDir)) {
			for (const tableName of await readdirQuiet(path.join(dbsDir, dbName))) {
				const tableDir = path.join(dbsDir, dbName, tableName);
				const byTipo = new Map<string, number[]>();
				for (const key of await readdirQuiet(tableDir)) {
					const match = MARKER_KEY.exec(key);
					if (match === null) continue;
					const sectionTipo = match[1] as string;
					if (inScope !== null && !inScope.has(sectionTipo)) continue;
					scan.examined.markers++;
					appendToGroup(byTipo, sectionTipo, Number(match[2]));
				}
				for (const [sectionTipo, ids] of byTipo) {
					const override = await overrideOf(
						`marker ${dbName}|${tableName}`,
						sectionTipo,
						writesTable(dbName, tableName),
					);
					const verdicts = await verdictOf(sectionTipo, ids, override);
					for (const id of ids) {
						const reason = ghostReason(verdicts.get(id));
						if (reason === null) continue;
						scan.ghosts.push({
							store: 'marker',
							target: `${dbName}|${tableName}`,
							section_tipo: sectionTipo,
							section_id: id,
							reason,
							path: path.join(tableDir, `${sectionTipo}_${id}`),
						});
					}
				}
			}
		}
	}

	// (b) + (c) + MISSING: per section, per target the ontology declares.
	const filesRoot = volumeStore(scan, 'published files', diffusionFilesRoot);
	const probedDatabases = new Map<string, boolean>();
	const shared = { inScope, readDirs: new Set<string>(), overrideOf, verdictOf };
	for (const [sectionTipo, targets] of targetsBySection) {
		if (inScope !== null && !inScope.has(sectionTipo)) continue;
		const publishableOf = publishableMemo(sectionTipo);
		for (const target of targets) {
			scan.examined.targets++;
			if (target.type === 'sql' || target.type === 'socrata') {
				if (target.database_name === '' || target.table_name === '') continue; // terminal, on the ledger
				const written = globalWrittenProbe(planOf, target, sectionTipo);
				for (const table of scannableTablesOf(scan, target, sectionTipo)) {
					const override = await overrideOf(
						`mariadb ${target.database_name}|${table.name}`,
						sectionTipo,
						writesTable(target.database_name, table.name),
					);
					const unjudged = isUnjudgeable(override);
					await scanSqlTable(scan, {
						database: target.database_name,
						table: table.name,
						sectionTipo,
						global: table.global,
						reportMissing: !unjudged && (!table.global || (await written(table.name))),
						probedDatabases,
						poolOf,
						verdictOf: (tipo, ids) => verdictOf(tipo, ids, override),
						publishableOf: () => (unjudged ? Promise.resolve([]) : publishableOf(override)),
					});
				}
				continue;
			}
			if (!PER_RECORD_FILE_FORMATS.has(target.type) || filesRoot === null) continue;
			await scanFileTarget(scan, {
				...shared,
				filesRoot,
				target,
				sectionTipo,
				publishableOf,
			});
		}
	}

	// v6's files of a section no element publishes any more (RDA-1237).
	await scanLeftoverFiles(scan, targetsBySection, { ...shared, filesRoot });

	const debt = await debtCounts(inScope);
	scan.pending_debt = debt.pending;
	scan.terminal_debt = debt.terminal;
	scan.ghosts.sort(compareGhosts);
	scan.missing.sort(
		(a, b) =>
			a.target.localeCompare(b.target) ||
			a.section_tipo.localeCompare(b.section_tipo) ||
			a.section_id - b.section_id,
	);
	return scan;
}

/** What every file target of a scan shares. */
interface FileScan {
	filesRoot: string;
	inScope: ReadonlySet<string> | null;
	/** What this scan already judged: a service directory once, v6's flat one once per section
	 * of a service, then once for the sections no service publishes. */
	readDirs: Set<string>;
	overrideOf: ReturnType<typeof notedOverrides>;
	verdictOf: ReturnType<typeof verdictMemo>;
}

/** What one file target of a section is compared with. */
interface FileTargetScan extends FileScan {
	target: DiffusionSqlTarget;
	sectionTipo: string;
	publishableOf: ReturnType<typeof publishableMemo>;
}

/** One file target of a section compared against the matrix (ghosts + missing). */
async function scanFileTarget(scan: PublicTierScan, input: FileTargetScan): Promise<void> {
	const { target, sectionTipo } = input;
	const service = await elementServiceName(target.element_tipo);
	if (service === null) return; // never published (terminal on the ledger)
	const key = `${target.type}:${service}`;
	const dir = `${input.filesRoot}/${target.type}/${service}`;
	const inDir = await publishedFilesIn(dir, target.type);
	const judged = [
		...(firstRead(input.readDirs, dir) ? inDir : []),
		...(await legacyFilesToJudge(input, dir)),
	];
	await judgePublishedFiles(scan, input, target.type, service, judged);

	const override = await input.overrideOf(
		`file ${key}`,
		sectionTipo,
		writesFileDir(target.type, service),
	);
	if (isUnjudgeable(override)) return;
	// an earlier engine's copy is not the publication this run owes
	const held = new Set(
		inDir.filter((file) => file.sectionTipo === sectionTipo && !file.legacy).map((file) => file.id),
	);
	for (const id of await input.publishableOf(override)) {
		if (!held.has(id))
			scan.missing.push({ target: key, section_tipo: sectionTipo, section_id: id });
	}
}

/** Is this the scan's first read of `key`? */
function firstRead(readDirs: Set<string>, key: string): boolean {
	if (readDirs.has(key)) return false;
	readDirs.add(key);
	return true;
}

/**
 * v6 wrote its xml files in the directory above the service one, every element's together: the
 * files of THIS section. Asked for each section the element publishes: once per service directory
 * looked at the first of them only, and a withdrawn record of the others stayed public in a clean
 * report (RDA-792).
 */
async function legacyFilesToJudge(input: FileTargetScan, dir: string): Promise<PublishedFile[]> {
	const flat = legacyFlatDir(input.target.type, dir);
	if (flat === null || !firstRead(input.readDirs, `${dir}|${input.sectionTipo}`)) return [];
	input.readDirs.add(flatSectionKey(flat, input.sectionTipo));
	const files = await publishedFilesIn(flat, input.target.type);
	return files.filter((file) => file.sectionTipo === input.sectionTipo);
}

/** A section's v6 files in the flat directory were judged (by any element that publishes it). */
function flatSectionKey(flat: string, sectionTipo: string): string {
	return `${flat}#${sectionTipo}`;
}

/**
 * The files no target of an examined section leads to (RDA-1237): v6's flat directory holds every
 * section's, so those of a section no element publishes any more belong to none of the targets
 * above; and a run scoped to such a section visits no target at all. Read through every file target
 * the domain declares — a flat file is a ghost of the first element that shares its directory.
 */
async function scanLeftoverFiles(
	scan: PublicTierScan,
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
	{ filesRoot, ...shared }: Omit<FileScan, 'filesRoot'> & { filesRoot: string | null },
): Promise<void> {
	if (filesRoot === null) return; // no files root: listed as not compared already
	const input: FileScan = { ...shared, filesRoot };
	for (const { type, element_tipo } of [...targetsBySection.values()].flat()) {
		if (!PER_RECORD_FILE_FORMATS.has(type)) continue;
		const service = await elementServiceName(element_tipo);
		if (service === null) continue;
		const dir = `${filesRoot}/${type}/${service}`;
		const inDir = firstRead(input.readDirs, dir) ? await publishedFilesIn(dir, type) : [];
		const left = [...inDir, ...(await legacyLeftovers(input, type, dir))];
		await judgePublishedFiles(scan, input, type, service, left);
	}
}

/** v6's flat files above `dir` whose section no target of this scan judged; read once per scan. */
async function legacyLeftovers(
	{ readDirs }: FileScan,
	type: string,
	dir: string,
): Promise<PublishedFile[]> {
	const flat = legacyFlatDir(type, dir);
	if (flat === null || !firstRead(readDirs, flat)) return [];
	const files = await publishedFilesIn(flat, type);
	return files.filter((file) => !readDirs.has(flatSectionKey(flat, file.sectionTipo)));
}

/** The files the matrix does not back, as ghosts of the file target `<type>:<service>`. */
async function judgePublishedFiles(
	scan: PublicTierScan,
	input: FileScan,
	type: string,
	service: string,
	files: readonly PublishedFile[],
): Promise<void> {
	const key = `${type}:${service}`;
	const bySection = new Map<string, PublishedFile[]>();
	for (const file of files) {
		if (input.inScope !== null && !input.inScope.has(file.sectionTipo)) continue;
		scan.examined.files++;
		appendToGroup(bySection, file.sectionTipo, file);
	}
	for (const [sectionTipo, entries] of bySection) {
		const override = await input.overrideOf(
			`file ${key}`,
			sectionTipo,
			writesFileDir(type, service),
		);
		const verdicts = await input.verdictOf(
			sectionTipo,
			entries.map((entry) => entry.id),
			override,
		);
		for (const { id, path: file } of entries) {
			const reason = ghostReason(verdicts.get(id));
			if (reason === null) continue;
			scan.ghosts.push({
				store: 'file',
				target: key,
				section_tipo: sectionTipo,
				section_id: id,
				reason,
				path: file,
			});
		}
	}
}

/** A sql target's tables to compare: its own, then every global table it writes. */
function sqlTablesOf(target: DiffusionSqlTarget): { name: string; global: boolean }[] {
	return [
		{ name: target.table_name, global: false },
		...(target.global_tables ?? []).map((name) => ({ name, global: true })),
	];
}

/** The compiled plan of an element (null = it does not compile), once per scan. */
export type ElementPlanLookup = (elementTipo: string) => Promise<PublicationPlan | null>;

function elementPlanLookup(): ElementPlanLookup {
	const plans = new Map<string, Promise<PublicationPlan | null>>();
	return (elementTipo) => {
		let pending = plans.get(elementTipo);
		if (pending === undefined) {
			pending = getCompiledPlan(elementTipo).catch(() => null);
			plans.set(elementTipo, pending);
		}
		return pending;
	};
}

/**
 * Whether PUBLISH writes `<section>`'s rows into a global table of a target —
 * the MISSING side of a global table is judged by the compiled plan, the
 * publish path's own truth (plan/global_tables.ts), never by the raw maps the
 * target carries. The two differ by design: the target's `global_tables` is
 * the WITHDRAW set (diffusion_graph.ts globalTablesOfNode — every table a map
 * names, so a row an earlier engine wrote is still withdrawn and still a
 * ghost), while a table only a map the compiler does not write names (since
 * owner C11, 2026-11-13, such a map refuses its ELEMENT — the plan cannot be
 * judged, see below) can never hold a row publish owes — a `missing` there
 * is drift no republish clears. A plan that cannot be judged (the element does
 * not compile, or its plan holds no such section table) reports as before.
 */
function globalWrittenProbe(
	planOf: ElementPlanLookup,
	target: DiffusionSqlTarget,
	sectionTipo: string,
): (globalTable: string) => Promise<boolean> {
	return async (globalTable) => {
		const plan = await planOf(target.element_tipo);
		const tableName = target.table_name.toLowerCase();
		const sections = (plan?.sections ?? []).filter(
			(section) =>
				section.sectionTipo === sectionTipo && section.tableName.toLowerCase() === tableName,
		);
		if (sections.length === 0) return true;
		const wanted = globalTable.toLowerCase();
		return sections.some((section) =>
			(section.globalTables ?? []).some(
				(global) => global.schema.tableName.toLowerCase() === wanted,
			),
		);
	};
}

/** One scanned table's rows the matrix does not back, as ghosts of that table. */
function pushTableGhosts(
	scan: PublicTierScan,
	table: { key: string; sectionTipo: string; global: boolean },
	ids: readonly number[],
	verdicts: Map<number, MatrixVerdict>,
): void {
	for (const id of ids) {
		const reason = ghostReason(verdicts.get(id));
		if (reason === null) continue;
		const ghost: PublicTierGhost = {
			store: 'mariadb',
			target: table.key,
			section_tipo: table.sectionTipo,
			section_id: id,
			reason,
		};
		if (table.global) ghost.global = true;
		scan.ghosts.push(ghost);
	}
}

/** One MariaDB table of a section compared against the matrix (ghosts + missing). */
async function scanSqlTable(
	scan: PublicTierScan,
	input: {
		database: string;
		table: string;
		sectionTipo: string;
		global: boolean;
		/** false: publish never writes this table for the section — ghosts only (globalWrittenProbe). */
		reportMissing: boolean;
		probedDatabases: Map<string, boolean>;
		poolOf: TargetPoolOf | undefined;
		verdictOf: (sectionTipo: string, ids: number[]) => Promise<Map<number, MatrixVerdict>>;
		publishableOf: () => Promise<number[]>;
	},
): Promise<void> {
	const { database, table, sectionTipo } = input;
	const key = `${database}|${table}`;
	// Already listed unreachable in this scan: probing its next table would only hold
	// another connection for another bound (P2-14).
	if (input.probedDatabases.get(database) === false) return;
	const ids = await tierRowIds(
		database,
		table,
		input.global ? sectionTipo : undefined,
		input.poolOf,
	);
	if (ids === 'too_slow') {
		// The database answered: only this table goes uncompared — its siblings are scanned.
		scan.unreachable.push(`${key} (scan exceeded ${TARGET_PROBE_SECONDS}s)`);
		return;
	}
	if (ids === 'unreachable') {
		input.probedDatabases.set(database, false);
		scan.unreachable.push(database);
		return;
	}
	input.probedDatabases.set(database, true);
	scan.examined.mariadb_rows += ids.length;
	const verdicts = await input.verdictOf(sectionTipo, ids);
	pushTableGhosts(scan, { key, sectionTipo, global: input.global }, ids, verdicts);
	if (!input.reportMissing) return;
	const held = new Set(ids);
	for (const id of await input.publishableOf()) {
		if (!held.has(id))
			scan.missing.push({ target: key, section_tipo: sectionTipo, section_id: id });
	}
}

function compareGhosts(a: PublicTierGhost, b: PublicTierGhost): number {
	return (
		a.store.localeCompare(b.store) ||
		a.target.localeCompare(b.target) ||
		a.section_tipo.localeCompare(b.section_tipo) ||
		a.section_id - b.section_id
	);
}

/**
 * The element's EFFECTIVE `properties.diffusion.service_name`, or null — by
 * the one identity rule publish and the delete door use (RCY-095: an element
 * alias declaring its own service publishes into its own directory).
 */
async function elementServiceName(elementTipo: string): Promise<string | null> {
	return serviceNameOf((await getElementIdentity(elementTipo)).properties);
}

/**
 * APPLY: unpublish every ghost the scan found — nothing else. MISSING is
 * never repaired here (publishing is a job). Returns how many ghosts left the
 * tier; the ones that did not are reported in `failed`.
 *
 * Each publication TARGET is unpublished under its fence (SHARED — the lock a
 * publication run's batch holds exclusively, so a ghost never leaves while a
 * runner writes the target — `sql:<database>` for a MariaDB target and its
 * markers, `files:<type>/<service>` for a per-record file directory), targets
 * in sorted order. A ghost is never removed while an exclusive writer is inside
 * the same target. The apply waits for writers on ONE budget (`boundMs`,
 * default OPERATOR_FENCE_BOUND_MS) across every target: a runner's unit can
 * hold its target for as long as its target statement runs (R4), so a target
 * still held when the budget is spent is reported in `failed`, its ghosts left
 * for the next apply — never waited on.
 */
export async function unpublishGhosts(
	ghosts: readonly PublicTierGhost[],
	options: { boundMs?: number; recheck?: GhostRecheck } = {},
): Promise<{ removed: number; failed: string[] }> {
	const outcome = { removed: 0, failed: [] as string[] };
	const deadline = Date.now() + (options.boundMs ?? OPERATOR_FENCE_BOUND_MS);
	const byTarget = new Map<string, PublicTierGhost[]>();
	for (const ghost of ghosts) appendToGroup(byTarget, ghostLockKey(ghost), ghost);
	const targetsBySection = await getAllSectionDiffusionTargets();
	const recheck = options.recheck ?? ghostRecheck(targetsBySection);
	for (const lockKey of [...byTarget.keys()].sort()) {
		const group = byTarget.get(lockKey) as PublicTierGhost[];
		// SHARED (a delete-only door): excludes a writing runner, not a record delete.
		const fenced = await withTargetLock(
			lockKey,
			async () =>
				unpublishTargetGhosts(
					await stillGhosts(group, recheck, outcome),
					outcome,
					targetsBySection,
				),
			{
				mode: remainingFenceBudget(deadline),
				shared: true,
			},
		);
		if (!fenced.acquired) {
			outcome.failed.push(
				`${lockKey}: publication target busy (held by a publication writer past the apply's wait) — ${group.length} ghost(s) left; re-run the reconcile`,
			);
		}
	}
	return outcome;
}

/**
 * RE-ASK UNDER THE FENCE (RCY-251 — the W7 #13 rule every delete door obeys,
 * REMEDIATION rule 1): the scan holds no fence and can take minutes; a record
 * re-flagged and republished meanwhile is publishable again. Inside the target
 * fence (no runner writes it now) each ghost's verdict is read again, by the
 * same rule the scan judged it (plan override first, then the flag), and only
 * the ids that are STILL ghosts are removed. A read that fails removes nothing
 * from that group (fail closed — reported in `failed`).
 */
export type GhostRecheck = (
	sectionTipo: string,
	ids: number[],
	ghost: PublicTierGhost,
) => Promise<Map<number, MatrixVerdict>>;

/**
 * The production recheck: the scan's own judgement rule over a fresh target map.
 * Exported for the gate (`planOf` is its seam: an element that does not compile).
 */
export function ghostRecheck(
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
	planOf: ElementPlanLookup = elementPlanLookup(),
): GhostRecheck {
	const overrideOf = overrideLookup(targetsBySection, planOf);
	return async (sectionTipo, ids, ghost) => {
		const override = await overrideOf(sectionTipo, ghostTargetMatch(ghost));
		if (isUnjudgeable(override)) {
			// Records that do not exist are ghosts under any plan (RDA-402) — unless the matrix
			// cannot say which exist (RDF-2).
			if (override.recordsUnreadable) throw recheckRefusal(override);
			const absent = await absentOnly(recordPublicationVerdicts(sectionTipo, ids));
			if (ids.every((id) => absent.has(id))) return absent;
			throw recheckRefusal(override);
		}
		return recordPublicationVerdicts(sectionTipo, ids, override);
	};
}

/**
 * The re-check's fail-closed answer (RCZ-178): stillGhosts reports the group in `failed` and
 * removes nothing. An engine-authored sentence naming the element, or the section's table: the
 * public message of a public code, so the report line (reportFailureText) carries it.
 */
function recheckRefusal(verdict: Unjudgeable): DedaloError {
	const why = unjudgeableReason(verdict);
	const sentence = verdict.recordsUnreadable
		? why
		: `${why} — the table-level override cannot be read`;
	return new DedaloError('diffusion.plan_compile_failed', {
		message: sentence,
		publicMessage: sentence,
	});
}

/** The store target a ghost lives in, as a target matcher. */
function ghostTargetMatch(ghost: PublicTierGhost): TargetMatch {
	if (ghost.store === 'file') {
		const separator = ghost.target.indexOf(':');
		return writesFileDir(ghost.target.slice(0, separator), ghost.target.slice(separator + 1));
	}
	const [database, table] = ghost.target.split('|') as [string, string];
	return writesTable(database, table);
}

/** The ghosts of one fenced group that the matrix still says are ghosts. */
async function stillGhosts(
	ghosts: readonly PublicTierGhost[],
	recheck: GhostRecheck,
	outcome: { failed: string[] },
): Promise<PublicTierGhost[]> {
	const bySection = new Map<string, PublicTierGhost[]>();
	for (const ghost of ghosts)
		appendToGroup(bySection, `${ghost.section_tipo}#${ghost.store}#${ghost.target}`, ghost);
	const kept: PublicTierGhost[] = [];
	for (const group of bySection.values()) {
		const first = group[0] as PublicTierGhost;
		try {
			const verdicts = await recheck(
				first.section_tipo,
				group.map((ghost) => ghost.section_id),
				first,
			);
			for (const ghost of group) {
				if (ghostReason(verdicts.get(ghost.section_id)) !== null) kept.push(ghost);
			}
		} catch (error) {
			// The thrown value goes to the log; the report line carries the registered sentence (P2-23).
			const failure = reportFailureText(error, {
				subsystem: 'public_tier',
				coordinates: { target: first.target, section_tipo: first.section_tipo, stage: 'recheck' },
			});
			outcome.failed.push(
				`${first.store} ${first.target} ${first.section_tipo}: verdict re-check failed — ${group.length} ghost(s) left (${failure})`,
			);
		}
	}
	return kept;
}

/** The fence key of the target a ghost lives in. */
function ghostLockKey(ghost: PublicTierGhost): string {
	if (ghost.store === 'file') {
		const separator = ghost.target.indexOf(':');
		return fileTargetLockKey(ghost.target.slice(0, separator), ghost.target.slice(separator + 1));
	}
	return sqlTargetLockKey(ghost.target.split('|')[0] as string);
}

/** What one apply answers: how many ghosts left the tier, and a line per one that did not. */
interface ApplyOutcome {
	removed: number;
	failed: string[];
}

/** One target's ghosts (inside its fence). */
async function unpublishTargetGhosts(
	ghosts: readonly PublicTierGhost[],
	outcome: ApplyOutcome,
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
): Promise<void> {
	const left = new Set<PublicTierGhost>(); // the ghosts whose removal is not proven
	await removeRowGhosts(ghosts, outcome, left);
	await removeMarkerGhosts(ghosts, outcome, left);
	await removeFileGhosts(ghosts, outcome, left);
	await ledgerWithdrawnGhosts(ghosts, left, targetsBySection, outcome);
}

/** The ghosts of one store, grouped by `keyOf`. */
function ghostGroups(
	ghosts: readonly PublicTierGhost[],
	store: PublicTierGhost['store'],
	keyOf: (ghost: PublicTierGhost) => string,
): PublicTierGhost[][] {
	const groups = new Map<string, PublicTierGhost[]>();
	for (const ghost of ghosts) if (ghost.store === store) appendToGroup(groups, keyOf(ghost), ghost);
	return [...groups.values()];
}

/**
 * MariaDB rows: one executor call per (db|table, section), the record delete's own executor —
 * it chunks the ids (any count: RCD-14) in one transaction and also drops the markers of the
 * ids it removes (its own fence is re-entrant: this unit already holds the database).
 */
async function removeRowGhosts(
	ghosts: readonly PublicTierGhost[],
	outcome: ApplyOutcome,
	left: Set<PublicTierGhost>,
): Promise<void> {
	const groups = ghostGroups(
		ghosts,
		'mariadb',
		(ghost) => `${ghost.target}#${ghost.section_tipo}#${ghost.global === true ? 'g' : 's'}`,
	);
	for (const group of groups) {
		const target = group[0] as PublicTierGhost;
		const ids = group.map((ghost) => ghost.section_id);
		const [database_name, table_name] = target.target.split('|') as [string, string];
		// A global row is keyed `<section_tipo>_<section_id>` and carries no
		// media markers (its source table holds them).
		const result = await executeSqlDeleteTargets([
			target.global === true
				? {
						database_name,
						table_name,
						section_ids: ids.map((id) => globalRowKey(target.section_tipo, id)),
					}
				: { database_name, table_name, section_ids: ids, section_tipo: target.section_tipo },
		]);
		if (result.deleted.includes(target.target)) outcome.removed += ids.length;
		else {
			outcome.failed.push(...result.errors);
			for (const ghost of group) left.add(ghost);
		}
	}
}

/**
 * Marker ghosts: ONE store call per (db|table, section) — one durable flush and one union-lock
 * window for them all, not one per marker (RDA-407). A group that fails is tried again marker
 * by marker, so the failure stays the one ghost's.
 */
async function removeMarkerGhosts(
	ghosts: readonly PublicTierGhost[],
	outcome: ApplyOutcome,
	left: Set<PublicTierGhost>,
): Promise<void> {
	for (const group of ghostGroups(ghosts, 'marker', (g) => `${g.target}#${g.section_tipo}`)) {
		if ((await withdrawMarkers(group)) === group.length) {
			outcome.removed += group.length;
			continue;
		}
		for (const ghost of group) await removeOneMarkerGhost(ghost, outcome, left);
	}
}

/** Withdraw one group's markers: how many the store applied, null when the call failed. */
async function withdrawMarkers(group: readonly PublicTierGhost[]): Promise<number | null> {
	try {
		return await applyMarkerGhosts(group);
	} catch (error) {
		// swallow:probe the group is retried one by one, each failure its own report line
		emit({
			severity: 'error',
			subsystem: 'public_tier',
			event: 'marker_group_not_withdrawn',
			error,
		});
		return null;
	}
}

/** The store call: how many of the group's markers it applied. */
async function applyMarkerGhosts(group: readonly PublicTierGhost[]): Promise<number> {
	const { target, section_tipo } = group[0] as PublicTierGhost;
	const [database_name, table_name] = target.split('|') as [string, string];
	const ids = group.map((ghost) => ghost.section_id);
	return (await applyTableState(database_name, table_name, section_tipo, [], ids)).applied;
}

async function removeOneMarkerGhost(
	ghost: PublicTierGhost,
	outcome: ApplyOutcome,
	left: Set<PublicTierGhost>,
): Promise<void> {
	const removed = await attemptGhost(ghost, outcome, async () => {
		if ((await applyMarkerGhosts([ghost])) === 1) outcome.removed++;
		else {
			outcome.failed.push(`${ghostName(ghost)}: not applied`);
			left.add(ghost);
		}
	});
	if (!removed) left.add(ghost);
}

/** `<store> <target> <section>_<id>`, as a report line names a ghost. */
function ghostName(ghost: PublicTierGhost): string {
	return `${ghost.store} ${ghost.target} ${ghost.section_tipo}_${ghost.section_id}`;
}

/**
 * One step of the apply: false when it failed, its line then in `outcome.failed` — one step's
 * failure never stops the others. fs/driver text (paths) goes to the log; the line carries the
 * registered sentence (P2-23).
 */
async function attempt(
	outcome: ApplyOutcome,
	coordinates: Record<string, string | number>,
	lineOf: (failure: string) => string,
	step: () => void | Promise<void>,
): Promise<boolean> {
	try {
		await step();
		return true;
	} catch (error) {
		outcome.failed.push(
			lineOf(reportFailureText(error, { subsystem: 'public_tier', coordinates })),
		);
		return false;
	}
}

/** One ghost's removal, as a step of the apply. */
function attemptGhost(
	ghost: PublicTierGhost,
	outcome: ApplyOutcome,
	step: () => void | Promise<void>,
): Promise<boolean> {
	const { target, section_tipo, section_id } = ghost;
	return attempt(
		outcome,
		{ target, section_tipo, section_id, stage: 'unpublish_ghost' },
		(failure) => `${ghostName(ghost)}: ${failure}`,
		step,
	);
}

/**
 * File ghosts. Their directories are made durable ONCE each, after the loop (review of
 * RCZ-046: a synchronous fsync per ghost stalled the server's one event loop). For the same
 * reason each target directory is LISTED once for all its ghosts, and the loop gives the event
 * loop a turn after each ghost: unlinks are synchronous, and an apply can remove tens of
 * thousands (RDA-615).
 */
async function removeFileGhosts(
	ghosts: readonly PublicTierGhost[],
	outcome: ApplyOutcome,
	left: Set<PublicTierGhost>,
): Promise<void> {
	const touched = new Map<string, PublicTierGhost[]>();
	const listings = new Map<string, Promise<EarlierFiles>>();
	try {
		for (const ghost of ghosts) {
			const filePath = ghost.path;
			if (ghost.store !== 'file' || filePath === undefined) continue;
			const removed = await attemptGhost(ghost, outcome, async () => {
				const dirs = await withdrawFileGhost(ghost, filePath, listings);
				for (const dir of dirs) appendToGroup(touched, dir, ghost);
				outcome.removed++;
			});
			if (!removed) left.add(ghost);
			await new Promise<void>((turn) => setImmediate(turn));
		}
	} finally {
		await flushGhostDirectories(touched, outcome, left);
	}
}

/**
 * RCY-090 / RCZ-046: THE file-record withdrawal rule — the directory's merged document +
 * zip still carry the record, so they go FIRST (a failure keeps the record file, so the
 * next apply repeats both); the next run re-renders them. EVERY file of the record goes, an
 * earlier engine's too (recordFilesToWithdraw, RDA-488). Answers the directories to fsync.
 */
async function withdrawFileGhost(
	ghost: PublicTierGhost,
	filePath: string,
	listings: Map<string, Promise<EarlierFiles>>,
): Promise<string[]> {
	const [type, service] = ghost.target.split(':') as [string, string];
	const legacy = canonicalNameOfLegacyFile(type, path.basename(filePath));
	// a v6 xml file lies in the directory above its service's
	const parent = path.dirname(filePath);
	const dir = type === 'xml' && legacy !== null ? path.join(parent, service) : parent;
	const listing = listings.get(`${type}:${dir}`) ?? listEarlierFiles(dir, type);
	listings.set(`${type}:${dir}`, listing);
	const name = legacy ?? path.basename(filePath);
	const files = recordFilesToWithdraw(path.join(dir, name), type, await listing);
	withdrawRecordFiles(dir, type, files.length > 0 ? files : [filePath]);
	return directoriesOf([filePath, ...files]);
}

/**
 * The file ghosts' directories made durable, EACH attempted: a directory that refuses its
 * fsync is its own failure line (its unlinks happened, their survival of a power cut is not
 * assured) and never stops the others (review 2 of RCZ-046).
 */
async function flushGhostDirectories(
	touched: ReadonlyMap<string, readonly PublicTierGhost[]>,
	outcome: ApplyOutcome,
	left: Set<PublicTierGhost>,
): Promise<void> {
	for (const dir of [...touched.keys()].sort()) {
		const durable = await attempt(
			outcome,
			{ dir, stage: 'directory_fsync' },
			(failure) => `file ghosts: directory fsync ${dir}: ${failure}`,
			() => syncPathAsync(dir, true),
		);
		if (durable) continue;
		for (const ghost of touched.get(dir) ?? []) left.add(ghost);
	}
}

/**
 * RDA-522: a record this apply withdrew says so — one 'unpublished' dd1758 row per element
 * that published it there, so the inspector stops showing it as published. Proven only by the
 * element's own row or file: a marker or a global row alone is not the publication, and a
 * record with any ghost left in this target is not withdrawn. Its failure is a report line:
 * the removal stands.
 */
async function ledgerWithdrawnGhosts(
	ghosts: readonly PublicTierGhost[],
	left: ReadonlySet<PublicTierGhost>,
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
	outcome: ApplyOutcome,
): Promise<void> {
	const recordKey = (ghost: PublicTierGhost) => `${ghost.section_tipo}_${ghost.section_id}`;
	const held = new Set([...left].map(recordKey));
	const proven = ghosts.filter(
		(ghost) => ghost.store !== 'marker' && ghost.global !== true && !held.has(recordKey(ghost)),
	);
	const groups = new Map<string, PublicTierGhost[]>();
	for (const ghost of proven) appendToGroup(groups, `${ghost.target}#${ghost.section_tipo}`, ghost);
	for (const group of groups.values()) {
		const first = group[0] as PublicTierGhost;
		await attempt(
			outcome,
			{ target: first.target, section_tipo: first.section_tipo, stage: 'ledger' },
			(failure) =>
				`${first.store} ${first.target} ${first.section_tipo}: ${group.length} withdrawal(s) not written to the publication history (${failure})`,
			() => withSavepoint(() => ledgerGhostGroup(group, targetsBySection)),
		);
	}
}

/** The 'unpublished' rows of one (target, section) group, for every element publishing it there. */
async function ledgerGhostGroup(
	group: readonly PublicTierGhost[],
	targetsBySection: ReadonlyMap<string, readonly DiffusionSqlTarget[]>,
): Promise<void> {
	const ghost = group[0] as PublicTierGhost;
	const publishes = publishesInto(ghost);
	const elements = new Set<string>();
	for (const target of targetsBySection.get(ghost.section_tipo) ?? []) {
		if (await publishes(target)) elements.add(target.element_tipo);
	}
	const sectionIds = [...new Set(group.map((one) => one.section_id))];
	for (const elementTipo of elements) {
		await ledgerConfirmedWithdrawals({
			sectionTipo: ghost.section_tipo,
			sectionIds,
			elementTipo,
			decidedBy: DECIDED_BY_RECONCILE,
		});
	}
}

/** The targets whose OWN table or directory the ghost lay in (never one that only shares a global). */
function publishesInto(ghost: PublicTierGhost): TargetMatch {
	const match = ghostTargetMatch(ghost);
	if (ghost.store === 'file') return match;
	return async (target) =>
		(await match(target)) && target.table_name === ghost.target.split('|')[1];
}

/**
 * The tail of this process's public-tier run line (P2-14): runs are SERIALIZED, so the boot
 * scheduler, the interval and an operator's button never probe the targets at once — each
 * probe holds one connection of a target pool publish and delete share.
 */
let operatorRunTail: Promise<void> = Promise.resolve();

/** Run `run` after every run queued before it; its own failure goes to its own caller. */
function serializedOperatorRun<T>(run: () => Promise<T>): Promise<T> {
	const next = operatorRunTail.then(run);
	// The line only ORDERS the next run: it waits for this one to settle, either way — the
	// failure itself goes to the caller of `next`, never into the line.
	operatorRunTail = Promise.allSettled([next]).then(() => undefined);
	return next;
}

/** The registry-shaped run (dry by default), one at a time per process. */
export function runPublicTierReconcile(options: {
	apply: boolean;
	scope?: readonly string[];
}): Promise<ReconcileReport> {
	return serializedOperatorRun(async () => {
		const scan = await scanPublicTier(options.scope);
		const drift = scan.ghosts.length + scan.missing.length;
		const { unreachable, shared_tables, unjudgeable, missing } = scan;
		const unjudged = unjudgedUnits({ missing, unreachable, unjudgeable, shared_tables });
		if (!options.apply) return { drift, applied: 0, unjudged, detail: { ...scan } };
		const applied = await unpublishGhosts(scan.ghosts);
		return {
			drift,
			applied: applied.removed,
			unjudged: { ...unjudged, ...unjudgedUnits({ failed: applied.failed }) },
			detail: { ...scan, apply: applied },
		};
	});
}

export const __test = { TARGET_PROBE_SECONDS, TARGET_PROBE_CEILING_MS, serializedOperatorRun };
