/**
 * Diffusion unpublish on delete (PHP diffusion_delete::delete_record): a
 * deleted record's published copies leave every diffusion target.
 *
 *   - sql / socrata elements → the NATIVE in-process executor registered at
 *     boot (src/diffusion/targets/mariadb/delete_record.ts) receives
 *     [{database_name, table_name, section_ids:[id], section_tipo}] — the
 *     engine wire shape, kept verbatim across the seam;
 *   - rdf / xml / markdown elements → published-file unlinks under the
 *     published-files root — the ONE producer publish uses too
 *     (./published_files.ts, PUB-03): rdf = /rdf/{service}/
 *     {sanitize(rdfName_st_id)}.rdf (+ the legacy '{base}_*.rdf' variants),
 *     xml/markdown = /{type}/{service}/{st}_{id}.{ext}; nothing published →
 *     idempotent success; no root configured → pending;
 *   - TERMINAL targets (PUB-02): a csv/json full-export element (a record
 *     leaves it only by re-publishing), an element without service_name, an
 *     rdf element with no owl:Class for the section, an sql element with no
 *     database/table — none of these ever published a per-record artifact,
 *     or cannot unpublish one. They are ledgered pending WITH a terminal
 *     reason and EXCLUDED from the retry queue, so they can neither starve
 *     it nor pretend to be settled; the public_tier reconcile reports them;
 *   - per-element outcomes land in the dd1758 diffusion log
 *     (matrix_activity_diffusion): unpublished (2) on success,
 *     unpublish_pending (3) on failure — retryPendingDiffusion() re-runs the
 *     pending rows and flips them in place (PHP retry_pending, DIFFU-08
 *     rule: only flip when the retry actually resolved targets). Every retry
 *     stamps the row (misc.dd1758_retry {attempts,last_attempt}) and the
 *     queue is drained least-recently-attempted first, so one row that fails
 *     forever cannot occupy the head for every run (PUB-02);
 *   - DURABLE INTENT (LIFE-07): the record delete writes its pending rows
 *     INSIDE its transaction (ledgerUnpublishIntent) — when target resolution
 *     itself throws, a record-level row — and settles them post-commit
 *     (settleUnpublishIntent). A committed delete therefore always leaves
 *     the debt it owes on the ledger, whatever happens after the commit.
 *
 * No registered executor → DEC-19 loud warning + pending rows (see
 * deleteDiffusionRecord); no targets → silent no-op, matching a fresh
 * install. The old-engine unix-socket/token transport
 * (DEDALO_DIFFUSION_SOCKET_PATH / DEDALO_DIFFUSION_INTERNAL_TOKEN) was
 * retired at the 2026-07-11 cutover (DIFFUSION_PLAN P5 step 3;
 * rewrite/CUTOVER_RUNBOOK.md §5) — the native paths are primary since S2-31.
 */

import { existsSync } from 'node:fs';
import { readEnv } from '../../config/env.ts';
import { canonicalizeStoredSectionId } from '../concepts/section_id.ts';
import {
	type PruneBatchOptions,
	type PruneCursor,
	type PruneStepResult,
	type PruneStepRow,
	pruneInBatches,
	pruneStepResult,
} from '../db/batched_prune.ts';
import { sessionWallClockCutoff } from '../db/db_timestamp.ts';
import { isInTransaction, sql } from '../db/postgres.ts';
import { recordEpoch } from '../db/record_generation.ts';
import { DedaloError, isDedaloError } from '../errors/index.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { fsyncDirectory } from '../files/durable.ts';
import { assertTestMediaRoot } from '../media/test_media_root.ts';
import { nameOrLabelOf } from '../ontology/labels.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import { relationProbeGroups } from '../search/containment.ts';
import { virtualDateNow } from '../section/record/create_record.ts';
import { resolveInside } from '../security/path_confinement.ts';
import type { DiffusionSqlTarget } from './diffusion_graph.ts';
import {
	diffusionDomainState,
	getElementIdentity,
	getSectionDiffusionTargets,
} from './diffusion_map.ts';
import { globalRowKey } from './global_tables.ts';
import {
	diffusionFilesRoot,
	directoriesOf,
	legacyFlatDir,
	PER_RECORD_FILE_FORMATS,
	publishedRecordFilePath,
	recordFilesToWithdraw,
	sanitizePublishedFileName,
	withdrawRecordFiles,
} from './published_files.ts';
import { type MatrixVerdict, recordExists, recordPublicationVerdicts } from './record_verdict.ts';
import { elementServiceName } from './service_name.ts';
import { fileTargetLockKey, withDeleteDoorLock } from './target_lock.ts';
import { withUnansweredTargets } from './unanswered_targets.ts';

// The sanitizer is the producer's (published_files.ts); the name stays exported
// here for the delete-side callers and the gates that pin it.
export { sanitizePublishedFileName };

export interface DiffusionDeleteOutcome {
	/** db|table keys the engine confirmed deleted. */
	deleted: string[];
	/** Targets that failed transiently (retryable): executor errors, unlink failures, no root. */
	pending: string[];
	/**
	 * Targets that can NEVER be settled by a retry (PUB-02): full-export
	 * formats, an element without service_name, an rdf without an owl:Class
	 * for the section, an sql element without database/table. Ledgered with
	 * their reason, excluded from the retry queue, reported by the
	 * public_tier reconcile.
	 */
	terminal: { key: string; reason: string }[];
}

/**
 * TEST-ONLY dd1758 activity-table override (the DIFFUSION_JOBS_TABLE seam
 * twin — S1-17/DEC-18a pattern). Every dd1758 read/write funnels through this
 * module; without the seam, a test's retryPendingDiffusion selects the oldest
 * pending rows of the REAL matrix_activity_diffusion — its stub engine can
 * flip REAL pending rows to 'unpublished' without any actual delete, and ≥10
 * older real rows starve the test's probe rows (the ledgered intermittent).
 * The bun-test preload (test/preload/session_db.ts) points
 * DIFFUSION_ACTIVITY_TABLE at a per-run scratch table. Guard: an override
 * MUST carry the scratch prefix `dedalo_ts_test_` — production (including the
 * live dev server's delete executor) can never be redirected; no env → the
 * real 'matrix_activity_diffusion'.
 */
function resolveActivityTable(): string {
	// readEnv (not process.env) per the S2-21 config rule; the bun-test preload
	// sets this in the real process env, which wins the precedence chain anyway,
	// and the dedalo_ts_test_ guard below keeps ANY source from redirecting
	// production to an arbitrary table.
	const override = readEnv('DIFFUSION_ACTIVITY_TABLE');
	if (override === undefined || override === '') {
		return 'matrix_activity_diffusion';
	}
	if (!/^dedalo_ts_test_[a-z0-9_]*$/.test(override)) {
		throw new Error(
			`DIFFUSION_ACTIVITY_TABLE override '${override}' rejected: it is a TEST seam and must match /^dedalo_ts_test_[a-z0-9_]*$/.`,
		);
	}
	return override;
}

/**
 * The dd1758 table for THIS call. Resolved per call, never at module load: the
 * whole unit tier runs in ONE process with ONE module registry, so a load-time
 * const froze whichever value the first importer saw and made a per-file seam
 * structurally impossible (the guard in resolveActivityTable is re-applied on
 * every call, so call-time resolution is strictly stronger, not weaker).
 */
export function activityTable(): string {
	return resolveActivityTable();
}

// Fail FAST: an invalid override is refused at module load, not at the first
// dd1758 write — the boot-time refusal the jobs-table-seam gate pins. The
// resolved value is deliberately discarded; only the guard matters here.
resolveActivityTable();

/** DDL latch, one entry per resolved scratch table (see activityTable). */
const activityTableEnsured = new Map<string, Promise<void>>();

/**
 * Scratch-table bootstrap. The REAL matrix_activity_diffusion is PHP-owned
 * (install/db/matrix_activity_diffusion.sql) — never touched here. When the
 * test seam is active the scratch twin must exist before the first write;
 * columns mirror the PHP DDL (the subset this module and the matrix codecs
 * use), section_id keeps its own sequence default ("sequence-allocated
 * section_id", same as the real table).
 *
 * EXPORTED (2026-09-24): a gate that runs raw SQL on the scratch table (a
 * sweep DELETE, a row-shape SELECT) needs it to EXIST first, and the lazy
 * creation here runs only on this module's own entry points. Unexported, the
 * gates materialized it through a side effect (`retryPendingDiffusion(1)`) or
 * not at all — and went 42P01 whenever no earlier file in the process had
 * created it (the unit-census reds right after `test:db:setup`). Tests reach
 * it through test/helpers/diffusion_scratch_tables.ts, never directly.
 */
export async function ensureDiffusionActivityTable(): Promise<void> {
	const table = activityTable();
	if (table === 'matrix_activity_diffusion') return; // PHP owns the real DDL
	if (!activityTableEnsured.has(table)) {
		const ensuring = (async () => {
			await sql.unsafe(`CREATE SEQUENCE IF NOT EXISTS "${table}_section_id_seq"`);
			await sql.unsafe(`
				CREATE TABLE IF NOT EXISTS "${table}" (
					id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, -- the real log id is bigint (E9)
					"timestamp" timestamp without time zone DEFAULT now(),
					section_id integer NOT NULL DEFAULT nextval('${table}_section_id_seq'),
					section_tipo character varying(255) NOT NULL,
					data jsonb,
					relation jsonb,
					string jsonb,
					date jsonb,
					iri jsonb,
					geo jsonb,
					number jsonb,
					media jsonb,
					misc jsonb,
					relation_search jsonb,
					meta jsonb
				)
			`);
		})().catch((error) => {
			// A failed bootstrap must not poison the memo forever — retry next call.
			activityTableEnsured.delete(table);
			throw error;
		});
		activityTableEnsured.set(table, ensuring);
	}
	return activityTableEnsured.get(table);
}

/** One sql/socrata delete target handed to the executor (engine wire shape). */
export interface NativeSqlDeleteTarget {
	database_name: string;
	table_name: string;
	section_ids: (number | string)[];
	section_tipo?: string;
}

/**
 * THE VERDICT RE-ASKED UNDER THE DELETE-DOOR LOCK (W7 review #13). A settle
 * proves the record no longer belongs in the public tier BEFORE it removes
 * anything — but that read holds no lock, and a restore + republish landing
 * between it and the DELETE would be removed. Every delete door
 * (executeSqlDeleteTargets per database, unlinkPublishedFiles per directory)
 * calls this INSIDE its withDeleteDoorLock, right before the removal: a run's
 * batch revalidates under the SAME lock, so a republish is either already
 * written (then this answers false and nothing is removed) or waits for the
 * lock and writes the record back after. false = remove NOTHING (the target
 * stays unconfirmed); absent = a caller with no verdict to keep (a record
 * delete's own unpublish).
 */
export type StillOwed = () => Promise<boolean>;

type NativeSqlDeleteExecutor = (
	targets: NativeSqlDeleteTarget[],
	stillOwed?: StillOwed,
) => Promise<{ deleted: string[]; errors: string[] }>;

/**
 * Native in-process SQL delete executor, registered by the diffusion module
 * at boot (src/diffusion/targets/mariadb/delete_record.ts). Registration seam
 * instead of an import because core must never import src/diffusion/**
 * (DIFFUSION_SPEC §2.5 boundary; ragRecordHook precedent). While unregistered
 * there is NO fallback (the old-engine socket retired at the 2026-07-11
 * cutover): sql deletes go pending with the DEC-19 loud warning.
 */
let nativeSqlDeleteExecutor: NativeSqlDeleteExecutor | null = null;

export function registerNativeDiffusionSqlDelete(executor: NativeSqlDeleteExecutor): void {
	nativeSqlDeleteExecutor = executor;
}

/** Test hook: drop the registered executor (restores the DEC-19 pending state). */
export function resetNativeDiffusionSqlDeleteForTests(): void {
	nativeSqlDeleteExecutor = null;
}

/**
 * Native media-index (publication-marker store) operations, registered by the
 * diffusion module at boot (src/diffusion/targets/mediastore/media_index.ts)
 * through the same seam pattern as the SQL delete executor (S2-31 port).
 * While unregistered there is NO fallback: rebuild reports the DEC-19 loud
 * error (the old-engine socket retired at the 2026-07-11 cutover).
 */
export interface NativeMediaIndexOps {
	/**
	 * The FOREIGN shape of src/diffusion/targets/mediastore/media_index.ts
	 * (`rebuildMediaIndexStore`) — declared here as the seam contract, owned
	 * there. Its `ok` flag is that module's field name, not a wire body:
	 * `rebuildMediaIndex` below turns a false one into a typed throw.
	 */
	rebuild(
		targets: { database_name: string; table_name: string; section_tipo: string }[],
	): Promise<{ ok: boolean; message: string; markers: number; errors?: string[] }>;
	getStatus(): Promise<{
		enabled: boolean;
		base: string | null;
		/** At most the marker cap; `…_capped`: that many or more (RDA-1233). */
		pub_markers: number;
		pub_markers_capped: boolean;
		auth_markers: number;
		auth_markers_capped: boolean;
		databases: string[];
	}>;
	/** Healed, DEFERRED (a writer kept a marker database past the bounded wait — nothing applied), or null (store off). */
	reconcile(): Promise<
		| { added: number; removed: number; deferred?: undefined }
		| { deferred: { busy_target: string } }
		| null
	>;
}

let nativeMediaIndexOps: NativeMediaIndexOps | null = null;

export function registerNativeMediaIndex(ops: NativeMediaIndexOps): void {
	nativeMediaIndexOps = ops;
}

/** The registered native media-index ops (null while unregistered). */
export function getNativeMediaIndexOps(): NativeMediaIndexOps | null {
	return nativeMediaIndexOps;
}

/** Test hook: drop the registered ops (restores the DEC-19 unregistered state). */
export function resetNativeMediaIndexForTests(): void {
	nativeMediaIndexOps = null;
}

/**
 * The keys of an sql/socrata target that never published anything: the
 * compiler refuses an element without a database or table label, so a
 * delete-side target with an empty name has NOTHING to unpublish — terminal,
 * never pending (PUB-02: these rows used to sit at the head of the retry
 * queue forever). A table another section also claims is terminal too
 * (RCX-056): deleting by section_id there could remove the other's record.
 * Exported for its gate; deleteDiffusionRecord is its one caller.
 */
export function sqlTargetTerminalReason(target: DiffusionSqlTarget): string | null {
	if (target.database_name === '') return 'sql element has no database node — never published';
	if (target.table_name === '') return 'sql element has no table label — never published';
	// RCX-056: rows keyed (section_id, lang) only — a DELETE by section_id would
	// remove the other section's record of the same id. Nothing is deleted.
	if (target.shared_with !== undefined && target.shared_with.length > 0) {
		return `table '${target.database_name}.${target.table_name}' is also claimed by section(s) ${target.shared_with.join(', ')} — its rows cannot be attributed to one section, so nothing is deleted; give each section its own table`;
	}
	return null;
}

/** Propagate a record deletion to the diffusion targets. Never throws. */
export async function deleteDiffusionRecord(
	sectionTipo: string,
	sectionId: number,
	/** false when a retry drives the call (the pending row IS the log). */
	logActivity = true,
	/** The acting user for the dd1758 ledger; absent → dd1762 omitted. */
	userId?: number,
	/**
	 * Restrict the run to these element tipos (PHP retry_pending's
	 * `only_element_tipos`). The retry loop passes the pending row's dd1766
	 * element so its flip criterion is that element's outcome, never the
	 * record's; absent → every element of the section.
	 */
	onlyElementTipos?: readonly string[],
	/** Re-asked under each delete door's lock before its removal (StillOwed). */
	stillOwed?: StillOwed,
): Promise<DiffusionDeleteOutcome> {
	const outcome: DiffusionDeleteOutcome = { deleted: [], pending: [], terminal: [] };
	// Hoisted so the dd1758 fold below sees the SAME (restricted) target set
	// this run acted on — and is reached on every path that produced one.
	let targets: readonly DiffusionSqlTarget[] = [];
	try {
		targets = restrictToElements(await getSectionDiffusionTargets(sectionTipo), onlyElementTipos);

		const sqlTargets: DiffusionSqlTarget[] = [];
		for (const target of targets) {
			if (target.type === 'sql' || target.type === 'socrata') {
				const terminal = sqlTargetTerminalReason(target);
				if (terminal === null) sqlTargets.push(target);
				else outcome.terminal.push({ key: targetKey(target), reason: terminal });
				continue;
			}
			const unlinked = await unlinkPublishedFiles(
				target.element_tipo,
				target.type,
				sectionTipo,
				sectionId,
				undefined,
				stillOwed,
			);
			if (unlinked.kind === 'unpublished') outcome.deleted.push(targetKey(target));
			else if (unlinked.kind === 'terminal') {
				outcome.terminal.push({ key: targetKey(target), reason: unlinked.reason });
			} else outcome.pending.push(targetKey(target));
		}

		// NATIVE path (DIFFUSION_SPEC §4.2) — the ONLY executor since the
		// 2026-07-11 cutover: MariaDB deletes run through the registered
		// in-process executor, then execution falls through to the dd1758
		// ledger below. No sql target → nothing to execute, and execution
		// falls through to that same ledger (D10, fixed 2026-08-09: the old
		// `if (sqlTargets.length === 0) return outcome;` returned first and
		// left a file-only section's failed unlink with no pending row).
		if (sqlTargets.length > 0) {
			if (nativeSqlDeleteExecutor === null) {
				// DEC-19: sql targets exist but no native executor is registered —
				// delete propagation is NOT running and published rows/markers will
				// rot. Loud, per DECISIONS.md:391-395. (No dd1758 rows here — the
				// deliberate fresh-install no-op posture; with the executor
				// registered at boot this branch only fires when that registration
				// failed, which server.ts already reports as FATAL-FOR-DELETES.)
				console.error(
					`[diffusion] DEC-19: record ${sectionTipo}/${sectionId} has ${sqlTargets.length} sql publication target(s) but no native delete executor is registered — unpublish is deferred to pending rows. Fix the boot registration (src/server.ts).`,
				);
				for (const target of sqlTargets) {
					outcome.pending.push(targetKey(target));
				}
				return outcome;
			}
			await executeNativeSqlDeletes(
				nativeSqlDeleteExecutor,
				sqlTargets,
				sectionTipo,
				sectionId,
				outcome,
				stillOwed,
			);
		}
	} catch (error) {
		// Swallowed on purpose (a delete must not fail on its side effects) — but
		// NOT silent about the debt: the caller that owns the record delete has
		// already written its intent rows inside its transaction
		// (ledgerUnpublishIntent, LIFE-07); a direct caller gets the ledger below
		// from whatever target list was resolved (possibly none — which is why
		// the record delete no longer relies on this path for its debt).
		console.error(
			`diffusion unpublish of ${sectionTipo}/${sectionId} failed (swallowed; the intent rows written inside the delete transaction keep the debt):`,
			error,
		);
		leaveUnsettledPending(targets, outcome);
	}
	await logUnpublishOutcome(targets, sectionTipo, sectionId, outcome, logActivity, userId);
	return outcome;
}

/**
 * A run cut short by an error proved nothing about the targets it had not
 * settled: each of them stays pending (RDA-814). Without this, a record-level
 * retry whose files settled before its sql targets threw answered "nothing
 * pending" and its ledger row was closed with the rows still published.
 */
function leaveUnsettledPending(
	targets: readonly DiffusionSqlTarget[],
	outcome: DiffusionDeleteOutcome,
): void {
	const settled = new Set([
		...outcome.deleted,
		...outcome.pending,
		...outcome.terminal.map((entry) => entry.key),
	]);
	const left = targets.map(targetKey).filter((key) => !settled.has(key));
	outcome.pending.push(...new Set(left));
}

/**
 * Keep only the named elements (PHP retry_pending's `only_element_tipos`).
 * An absent/empty restriction means "every element", never "no element".
 * A target answers to its publishing element AND, for an element alias, to the
 * real element it re-parents (RCY-089): runner debt is ledgered under the
 * alias, rows written before the fix under the real tipo — both address it.
 */
function restrictToElements(
	targets: readonly DiffusionSqlTarget[],
	onlyElementTipos: readonly string[] | undefined,
): readonly DiffusionSqlTarget[] {
	if (onlyElementTipos === undefined || onlyElementTipos.length === 0) return targets;
	return targets.filter((target) => targetAnswersTo(target, onlyElementTipos));
}

/** Does the target belong to one of these element tipos (publishing or real)? */
function targetAnswersTo(target: DiffusionSqlTarget, elementTipos: readonly string[]): boolean {
	if (elementTipos.includes(target.element_tipo)) return true;
	return target.element_real_tipo !== undefined && elementTipos.includes(target.element_real_tipo);
}

/** Hand the sql/socrata targets to the registered executor and record each outcome. */
async function executeNativeSqlDeletes(
	executor: NativeSqlDeleteExecutor,
	sqlTargets: readonly DiffusionSqlTarget[],
	sectionTipo: string,
	sectionId: number,
	outcome: DiffusionDeleteOutcome,
	stillOwed?: StillOwed,
): Promise<void> {
	const native = await executor(
		nativeDeleteTargetsOf(sqlTargets, sectionTipo, sectionId),
		stillOwed,
	);
	const confirmed = new Set(native.deleted);
	for (const target of sqlTargets) {
		const key = targetKey(target);
		if (isTargetConfirmed(target, confirmed)) outcome.deleted.push(key);
		else outcome.pending.push(key);
	}
	if (native.errors.length > 0) {
		console.error('diffusion unpublish reported errors:', native.errors);
	}
}

/**
 * The executor work of one record's sql targets: each source row, plus its row
 * in every GLOBAL table the target writes (`<section_tipo>_<section_id>`,
 * global_tables.ts). A global row carries no section_tipo — no media markers
 * live under a global table (its source table holds them).
 */
function nativeDeleteTargetsOf(
	sqlTargets: readonly DiffusionSqlTarget[],
	sectionTipo: string,
	sectionId: number,
): NativeSqlDeleteTarget[] {
	const work: NativeSqlDeleteTarget[] = [];
	const globalKey = globalRowKey(sectionTipo, sectionId);
	const seenGlobals = new Set<string>();
	for (const target of sqlTargets) {
		work.push({
			database_name: target.database_name,
			table_name: target.table_name,
			section_ids: [sectionId],
			section_tipo: sectionTipo, // enables media marker removal in the store
		});
		for (const globalTable of target.global_tables ?? []) {
			const key = `${target.database_name}|${globalTable}`;
			if (seenGlobals.has(key)) continue;
			seenGlobals.add(key);
			work.push({
				database_name: target.database_name,
				table_name: globalTable,
				section_ids: [globalKey],
			});
		}
	}
	return work;
}

/** A target is unpublished only when its own row AND every global row of it are gone. */
function isTargetConfirmed(target: DiffusionSqlTarget, confirmed: ReadonlySet<string>): boolean {
	if (!confirmed.has(targetKey(target))) return false;
	return (target.global_tables ?? []).every((globalTable) =>
		confirmed.has(`${target.database_name}|${globalTable}`),
	);
}

/**
 * The outcome-ledger key of a target — the SINGLE producer of the strings
 * pushed into DiffusionDeleteOutcome.deleted/pending, so the fold below reads
 * the same grammar the delete path wrote (DIFF-A class of drift):
 * sql/socrata → `db|table`, file elements → `type:element_tipo`.
 */
export function targetKey(target: DiffusionSqlTarget): string {
	return target.type === 'sql' || target.type === 'socrata'
		? `${target.database_name}|${target.table_name}`
		: `${target.type}:${target.element_tipo}`;
}

/** How one element of a run ended (the fold of its targets). */
export type ElementOutcome =
	| { kind: 'unpublished' }
	| { kind: 'pending' }
	| { kind: 'terminal'; reason: string };

/**
 * Fold per-target confirmations into per-element outcomes: an element is
 * successful ONLY when EVERY one of its targets confirmed (AND, not OR — one
 * unconfirmed target poisons its element). Elements fold independently. An
 * element is TERMINAL when nothing of it confirmed and every unconfirmed
 * target is terminal (PUB-02: a retry can never settle it); one transient
 * target keeps the element pending (retryable).
 */
export function foldElementOutcomes(
	targets: readonly DiffusionSqlTarget[],
	outcome: Pick<DiffusionDeleteOutcome, 'deleted' | 'terminal'>,
): Map<string, ElementOutcome> {
	const deletedKeys = new Set(outcome.deleted);
	const terminalReasons = new Map(outcome.terminal.map((entry) => [entry.key, entry.reason]));
	const perElement = new Map<string, DiffusionSqlTarget[]>();
	for (const target of targets) {
		const list = perElement.get(target.element_tipo) ?? [];
		list.push(target);
		perElement.set(target.element_tipo, list);
	}
	const elements = new Map<string, ElementOutcome>();
	for (const [elementTipo, list] of perElement) {
		elements.set(elementTipo, foldOneElement(list, deletedKeys, terminalReasons));
	}
	return elements;
}

/** One element's fold: unpublished when every target confirmed; terminal when none did and none can. */
function foldOneElement(
	list: readonly DiffusionSqlTarget[],
	deletedKeys: ReadonlySet<string>,
	terminalReasons: ReadonlyMap<string, string>,
): ElementOutcome {
	const unconfirmed = list.filter((target) => !deletedKeys.has(targetKey(target)));
	if (unconfirmed.length === 0) return { kind: 'unpublished' };
	const reasons = unconfirmed.map((target) => terminalReasons.get(targetKey(target)) ?? null);
	if (unconfirmed.length === list.length && reasons.every((reason) => reason !== null)) {
		return { kind: 'terminal', reason: reasons.join('; ') };
	}
	return { kind: 'pending' };
}

/** The whole-record fold: every element unpublished / all terminal / else pending. */
export function foldRecordOutcome(
	targets: readonly DiffusionSqlTarget[],
	outcome: Pick<DiffusionDeleteOutcome, 'deleted' | 'terminal'>,
): ElementOutcome {
	const elements = [...foldElementOutcomes(targets, outcome).values()];
	if (elements.length === 0) return { kind: 'pending' }; // nothing resolved: keep the debt
	if (elements.every((element) => element.kind === 'unpublished')) return { kind: 'unpublished' };
	const terminal = elements.filter(
		(element): element is { kind: 'terminal'; reason: string } => element.kind === 'terminal',
	);
	if (terminal.length === elements.length) {
		return { kind: 'terminal', reason: terminal.map((element) => element.reason).join('; ') };
	}
	return { kind: 'pending' };
}

/**
 * dd1758 diffusion log: one row per element (sql AND file) — unpublished (2)
 * when every one of its targets confirmed, unpublish_pending (3) otherwise; a
 * terminal element's pending row carries its reason in misc.dd1758_retry so
 * the retry queue skips it and the reconcile reports it.
 */
async function logUnpublishOutcome(
	/** The targets this run acted on — already restricted by onlyElementTipos. */
	targets: readonly DiffusionSqlTarget[],
	sectionTipo: string,
	sectionId: number,
	outcome: DiffusionDeleteOutcome,
	logActivity: boolean,
	userId?: number,
): Promise<void> {
	if (!logActivity) return;
	try {
		const elements = foldElementOutcomes(targets, outcome);
		for (const [elementTipo, result] of elements) {
			await logDiffusionActivity({
				sectionTipo,
				sectionId,
				elementTipo,
				action:
					result.kind === 'unpublished'
						? DIFFUSION_ACTION.unpublished
						: DIFFUSION_ACTION.unpublishPending,
				userId,
				...(result.kind === 'terminal'
					? { retry: { attempts: 0, last_attempt: null, terminal: result.reason } }
					: {}),
			});
		}
	} catch (error) {
		console.error('diffusion log write failed (swallowed):', error);
	}
}

/** dd1767 action ids (PHP diffusion_activity_logger). */
export const DIFFUSION_ACTION = { published: 1, unpublished: 2, unpublishPending: 3 } as const;

/**
 * D16 — THE ACTION IS NOT AN ADDRESS.
 *
 * PHP wrote the dd1767 action id into a locator's `section_id`, pointing at a
 * `dd1774` section that does not exist in the ontology and holds no records:
 * the field named "record address" carried an ENUM TOKEN. Under
 * WC-2026-08-10-section-id-int-canonical every `section_id` in the matrix is a
 * record address, so the token gets its own key and stops lying:
 *
 *     { type, diffusion_action: 3, section_tipo: 'dd1774', from_component_tipo }
 *
 * `section_tipo: 'dd1774'` stays — it is the ledger's discriminator, and the
 * probes below key on it. WRITE NEW, READ BOTH: rows written before this change
 * (and rows whose legacy `section_id` a canonicalization sweep has since turned
 * from '3' into 3) are still matched by diffusionActionProbePayloads, and the
 * retry loop upgrades every row it flips to the new shape.
 */
export const DIFFUSION_ACTION_KEY = 'diffusion_action';
const DIFFUSION_ACTION_SECTION = 'dd1774';
const DIFFUSION_ACTION_COMPONENT = 'dd1767';

/**
 * Every stored shape of "the dd1767 action is `action`", as jsonb containment
 * payloads to OR together: the new explicit-key shape first, then the two
 * typed forms of the legacy locator shape (string and int section_id — the
 * dual-probe law of core/search/containment.ts).
 */
export function diffusionActionProbePayloads(action: number): string[] {
	const legacy = relationProbeGroups(DIFFUSION_ACTION_COMPONENT, [
		{ section_id: String(action), section_tipo: DIFFUSION_ACTION_SECTION },
	])[0] as string[];
	return [
		`{"${DIFFUSION_ACTION_COMPONENT}":[{"${DIFFUSION_ACTION_KEY}":${action},"section_tipo":"${DIFFUSION_ACTION_SECTION}"}]}`,
		...legacy,
	];
}

/**
 * The shape-tolerant SQL predicate for the probe payloads above. `bind` maps a
 * payload to its placeholder — callers bind, never inline (the payloads are
 * built from numeric constants here, but the discipline is the module's).
 */
export function diffusionActionContains(
	columnRef: string,
	action: number,
	bind: (payload: string) => string,
): string {
	const ors = diffusionActionProbePayloads(action).map(
		(payload) => `${columnRef} @> ${bind(payload)}::text::jsonb`,
	);
	return `(${ors.join(' OR ')})`;
}

/**
 * Append one dd1758 diffusion-log row (matrix_activity_diffusion, sequence-
 * allocated section_id): dd1762 user, dd1763 processed-record locator,
 * dd1764 section_id number, dd1765 section_tipo string, dd1766 element
 * locator ({tld}0 / numeric part — the ontology-node-as-record convention),
 * dd1767 action (see DIFFUSION_ACTION_KEY).
 *
 * Every locator section_id is minted in canonical INT form
 * (WC-2026-08-10-section-id-int-canonical) — the ledger's addresses are matrix
 * record addresses, and readers below read them through `->>` (text either way)
 * or through the dual-form probes.
 *
 * dd1762 records the REAL acting user; when no userId reaches us the field is
 * OMITTED entirely (PHP diffusion_activity_logger `if ($user_id)`) — never a
 * fabricated superuser −1 locator.
 */
/**
 * THE RETRY STAMP — misc.dd1758_retry on a pending row (PUB-02). `attempts`
 * counts the settle/retry runs that did not resolve the row; `last_attempt`
 * orders the queue (least-recently-attempted first, unattempted first of all);
 * `terminal` names why no retry can ever settle it. misc is the matrix column
 * for non-component state, the key is no component tipo, and the section read
 * never emits unknown misc keys — so the stamp is not on the wire (no WC).
 */
export const RETRY_STAMP_KEY = 'dd1758_retry';

/**
 * WHO DECIDED a pending unpublish — misc.dd1758_decided_by (W7 review #6). A
 * row the RUNNER ledgers (src/diffusion/runner.ts removeOrLedgerDebt) records a
 * removal its full gate decided: a table-level `is_publishable:false`, a gate
 * that failed closed, or the record's flag — and its MariaDB rows are ALREADY
 * deleted; only the withdrawal (media markers) is owed. The matrix flag alone
 * cannot overrule that: a 'publishable' verdict never supersedes such a row, the
 * retry completes the withdrawal (a record publishable again is written back,
 * markers included, by its next run). Kept OUTSIDE the retry stamp, which every
 * attempt rebuilds. Absent = the delete door's row (record deleted / unflagged),
 * which a restore does supersede (RCX-055).
 */
export const DECIDED_BY_KEY = 'dd1758_decided_by';
export const DECIDED_BY_RUNNER = 'runner';
/** The public_tier reconcile's own withdrawals (RDA-522): on 'unpublished' rows only, never a debt. */
export const DECIDED_BY_RECONCILE = 'reconcile';
type LedgerDecider = typeof DECIDED_BY_RUNNER | typeof DECIDED_BY_RECONCILE;

/**
 * THE GENERATION an intent row was written for — misc.dd1758_epoch (RCY-099):
 * the record generation epoch (core/db/record_generation.ts recordEpoch) of the
 * deleted record's address at delete time. A record later BORN at that address
 * (explicit-id import, archive restore) opens a new epoch: it is a DIFFERENT
 * record, so its existence must not read as 'the deleted record came back' —
 * the dead record's unpublish stays owed and runs. A Time Machine undelete
 * puts the same record back without a new epoch, so it still supersedes.
 * Absent on runner rows and rows written before this key: no generation check.
 */
export const EPOCH_KEY = 'dd1758_epoch';

/**
 * SQL: a dd1758 row whose unpublish is still OWED — action unpublish_pending and
 * NOT superseded (RCX-055: a superseded row's record was restored and publishes
 * again; it owes nothing and is history). Terminal rows still owe (reported
 * debt, never retried). THE ONE predicate every debt reader asks — the retry
 * queue, the prune, the public-tier debt count, the server-control count and
 * the inspector's publication state — so a new stamp cannot reach some of them
 * and not others. Unqualified columns (`misc`): the row's own table.
 */
export function owedUnpublishClause(columnRef: string, bind: (payload: string) => string): string {
	const pending = diffusionActionContains(columnRef, DIFFUSION_ACTION.unpublishPending, bind);
	return `(${pending} AND ${NOT_SUPERSEDED})`;
}

/** The superseded half of {@link owedUnpublishClause}: only a pending row is ever stamped. */
export const NOT_SUPERSEDED = `(misc->'${RETRY_STAMP_KEY}'->>'superseded') IS NULL`;

/** Why a publication run superseded a row (W7 review 2 #1). */
export const REPUBLISHED_REASON =
	'record was published again by its element — the public copy is current; the unpublish is no longer owed';

/**
 * A PUBLICATION SETTLES THE DEBT IT OUTRAN (W7 review 2 #1). The runner calls
 * this inside its fenced unit, with the rows it just wrote: every OWED dd1758
 * row of these records for THIS element that a RUN decided is superseded, in
 * the same transaction as the write. Without it a runner-decided row
 * (DECIDED_BY_RUNNER — probeRowOwed never reads it 'live') outlived the
 * republish, and the next retry REMOVED the freshly published record.
 *
 * ONLY the runner's own debt (W7 review 3 #1): a delete door's intent row can be
 * committed WHILE this unit writes (the unit checked existence before), and this
 * READ COMMITTED statement sees it — superseding it would leave a deleted record
 * public with no debt anywhere. A matrix-decided row is settled by the matrix
 * read at settle time (probeRowOwed 'live' → RESTORED_REASON), never here —
 * EXCEPT a DEAD GENERATION's intent row (RCY-099 review): its EPOCH_KEY is older
 * than the generation living at the address now, so it cannot be the door that
 * is committing beside this unit (that one carries the current epoch), and the
 * row this unit just wrote is keyed by the same address — the reborn record's
 * copy overwrote the dead one's. Left owed, the retry (probeSameGeneration →
 * 'gone') would DELETE the reborn record's fresh copy. Superseded here, in the
 * same transaction as the write that discharged it.
 * A record-level row (no element) is left alone: it addresses every element,
 * and this run published one. The stamp MERGES into the retry object (attempts
 * kept). Returns how many rows it superseded.
 */
export async function supersedeOwedUnpublishesOnPublish(
	sectionTipo: string,
	sectionIds: readonly number[],
	elementTipo: string,
	epochOf: (sectionTipo: string, sectionId: number) => Promise<number> = recordEpoch,
	/**
	 * Settle only rows up to this dd1758 row id (latestDiffusionActivityRowId, read
	 * when the publication was WRITTEN): a publication settles the debt it outran,
	 * never one written after it — the runner's replay of a unit that could not
	 * commit runs later, after another job may have ledgered fresh debt (review
	 * round 2 #2). Absent → every owed row (the in-unit call: same lock, no gap).
	 * Given → the RUNNER's rows only: they are written under the target lock, so an
	 * id bound read under it is a commit bound for them; a delete door's dead-
	 * generation row commits OUTSIDE that lock (its id may predate the bound and
	 * commit after it), so a bounded call never settles one (review round 2 F5 —
	 * left owed: over-withdrawal at worst, healed by the next publish).
	 */
	upToRowId?: number,
): Promise<number> {
	const elements = (await elementsSharingArtifacts(sectionTipo, elementTipo))
		.map((tipo) => elementLocatorParts(tipo))
		.filter((parts) => parts.element_section !== null);
	if (sectionIds.length === 0 || elements.length === 0) return 0;
	await ensureDiffusionActivityTable();
	const { encodeForJsonb } = await import('../db/json_codec.ts');
	// $1 = the stamp (a literal bind in the SET position), then the WHERE binds.
	const params: string[] = [encodeForJsonb({ superseded: REPUBLISHED_REASON })];
	const bind = (value: string) => `$${params.push(value)}`;
	const owed = owedUnpublishClause('relation', bind);
	const ids = sectionIds.map((id) => bind(String(id))).join(', ');
	const elementMatch = elements
		.map(
			(parts) =>
				`(relation->'dd1766'->0->>'section_tipo' = ${bind(parts.element_section as string)}
		     AND relation->'dd1766'->0->>'section_id' = ${bind(String(canonicalizeStoredSectionId(parts.element_id as string)))})`,
		)
		.join(' OR ');
	const deadGenerations =
		upToRowId === undefined
			? await deadGenerationClause(sectionTipo, sectionIds, bind, epochOf)
			: '';
	const upTo =
		upToRowId === undefined ? '' : `\n\t\t   AND section_id <= ${bind(String(upToRowId))}`;
	const rows = (await sql.unsafe(
		`UPDATE "${activityTable()}"
		 SET misc = jsonb_set(
		         COALESCE(misc, '{}'::jsonb),
		         '{${RETRY_STAMP_KEY}}',
		         COALESCE(misc->'${RETRY_STAMP_KEY}', '{}'::jsonb) || $1::text::jsonb
		     )
		 WHERE section_tipo = 'dd1758'
		   AND ${owed}
		   AND (misc->>'${DECIDED_BY_KEY}' = ${bind(DECIDED_BY_RUNNER)}${deadGenerations})
		   AND relation->'dd1763'->0->>'section_tipo' = ${bind(sectionTipo)}
		   AND relation->'dd1763'->0->>'section_id' IN (${ids})
		   AND (${elementMatch})${upTo}
		 RETURNING section_id`,
		params,
	)) as { section_id: number }[];
	return rows.length;
}

/**
 * The newest dd1758 row id (0 for none) — the bound a publication's later
 * supersede may reach (supersedeOwedUnpublishesOnPublish `upToRowId`). Row ids
 * come from one sequence, so every row written after this read is above it.
 */
export async function latestDiffusionActivityRowId(): Promise<number> {
	await ensureDiffusionActivityTable();
	const rows = (await sql.unsafe(
		`SELECT COALESCE(max(section_id), 0)::int AS id FROM "${activityTable()}" WHERE section_tipo = 'dd1758'`,
		[],
	)) as { id: number }[];
	return Number(rows[0]?.id ?? 0);
}

/**
 * The delete-door rows a publish of `sectionIds` discharges (RCY-099 review):
 * per id whose address has been reborn (current epoch > 0), an intent row whose
 * EPOCH_KEY is a numeric generation OLDER than the current one. An address never
 * reborn contributes nothing (no older generation exists). Returns an
 * ` OR (…)` fragment, or '' — the caller ORs it beside the runner-row match.
 */
async function deadGenerationClause(
	sectionTipo: string,
	sectionIds: readonly number[],
	bind: (value: string) => string,
	epochOf: (sectionTipo: string, sectionId: number) => Promise<number>,
): Promise<string> {
	const legs: string[] = [];
	for (const sectionId of sectionIds) {
		const current = await epochOf(sectionTipo, sectionId);
		if (!(current > 0)) continue;
		legs.push(
			`(relation->'dd1763'->0->>'section_id' = ${bind(String(sectionId))}
		     AND misc->>'${EPOCH_KEY}' ~ '^[0-9]+$'
		     AND (misc->>'${EPOCH_KEY}')::bigint < ${bind(String(current))}::bigint)`,
		);
	}
	if (legs.length === 0) return '';
	return ` OR (misc->>'${DECIDED_BY_KEY}' IS NULL AND (${legs.join(' OR ')}))`;
}

/**
 * THE PUBLIC ARTIFACT, NOT THE ELEMENT (RCY-092). The elements whose debt a
 * publication through `elementTipo` settles: itself, and every element that
 * writes one of the SAME public tables for this section (db|table — the
 * compile lets one section reach one table through two elements). A runner
 * row owed by E1 must not outlive E2 republishing the very row it would
 * DELETE. File targets are per element (their own directory), so they add
 * nobody. A target map that cannot be read narrows to the element itself
 * (logged) — the run must not fail on it.
 */
async function elementsSharingArtifacts(
	sectionTipo: string,
	elementTipo: string,
): Promise<string[]> {
	const elements = new Set([elementTipo]);
	try {
		const targets = await getSectionDiffusionTargets(sectionTipo);
		const keys = new Set(
			targets.filter((t) => targetAnswersTo(t, [elementTipo])).map((t) => targetKey(t)),
		);
		for (const target of targets) {
			if (!keys.has(targetKey(target))) continue;
			elements.add(target.element_tipo);
			if (target.element_real_tipo !== undefined) elements.add(target.element_real_tipo);
		}
	} catch (error) {
		console.error(
			`[diffusion] target map unreadable for ${sectionTipo} — supersede narrowed to element ${elementTipo}:`,
			error,
		);
	}
	return [...elements];
}

/**
 * The section's targets for a door that LEDGERS or settles debt (RDA-534): it THROWS when an
 * empty answer would not mean "not published" — the configured domain matches no node, or no
 * domain is configured although this installation has published (its ledger says so). An
 * installation that never published has no debt to keep: empty.
 */
async function knownSectionTargets(sectionTipo: string): Promise<DiffusionSqlTarget[]> {
	const unknown = await unknownPublications();
	if (unknown !== null) throw unknownDomainError(unknown);
	return getSectionDiffusionTargets(sectionTipo);
}

/**
 * For a door that asks the WHOLE map which sections are published (a thesaurus reset): throws
 * when the domain does not resolve and this installation has published.
 */
export async function assertPublicationsKnown(): Promise<void> {
	const state = await diffusionDomainState();
	if (state !== 'resolved' && (await hasEverPublished())) throw unknownDomainError(state);
}

/** Why an empty target map does not mean "nothing is published" here; null when it does. */
async function unknownPublications(): Promise<'unset' | 'unresolved' | null> {
	const state = await diffusionDomainState();
	if (state === 'unresolved') return state;
	return state === 'unset' && (await hasEverPublished()) ? state : null;
}

/**
 * For a door that REPORTS on the public tier (RDA-815): the sentence that says why it cannot
 * tell what is published, or null when it can. An audit that found no target because the domain
 * is mistyped answered "nothing published, all in order".
 */
export async function unknownPublicationsSentence(): Promise<string | null> {
	const unknown = await unknownPublications();
	return unknown === null ? null : unknownDomainSentence(unknown);
}

function unknownDomainSentence(state: 'unset' | 'unresolved'): string {
	return state === 'unset'
		? 'DEDALO_DIFFUSION_DOMAIN is not set: what this installation has published cannot be known'
		: 'DEDALO_DIFFUSION_DOMAIN matches no diffusion domain of the ontology: what this installation has published cannot be known';
}

/** The typed refusal of a door that cannot tell what is published. */
function unknownDomainError(state: 'unset' | 'unresolved'): DedaloError {
	const sentence = unknownDomainSentence(state);
	return new DedaloError('media.operation_failed', { message: sentence, publicMessage: sentence });
}

/**
 * Has this installation ever published? Two durable proofs, either is enough: a 'published'
 * ledger row (the retention prune always keeps the newest one, newestPublishedRowId) or
 * anything in the marker store — the only proof left where an earlier prune took every
 * 'published' row (RDA-1195).
 */
async function hasEverPublished(): Promise<boolean> {
	return (await newestPublishedRowId()) !== null || (await markerStoreHoldsPublications());
}

/** The id of the ledger's newest 'published' row, or null when it holds none. */
async function newestPublishedRowId(): Promise<string | null> {
	await ensureDiffusionActivityTable();
	const params: string[] = [];
	const published = diffusionActionContains(
		'relation',
		DIFFUSION_ACTION.published,
		(payload) => `$${params.push(payload)}`,
	);
	return newestLedgerRowId(published, params);
}

/** Does the native marker store hold a public marker or a published database? No store: no. */
async function markerStoreHoldsPublications(): Promise<boolean> {
	const store = await nativeMediaIndexOps?.getStatus();
	return store !== undefined && (store.pub_markers > 0 || store.databases.length > 0);
}

/** The id of the ledger's newest row under `where` (authored here; every value is in `params`), or null. */
async function newestLedgerRowId(
	where: string,
	params: (string | number)[],
): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT id::text AS row_id FROM "${activityTable()}"
		 WHERE section_tipo = 'dd1758' AND ${where} ORDER BY id DESC LIMIT 1`,
		params,
	)) as { row_id: string }[];
	return rows[0]?.row_id ?? null;
}

/** Is the row still OWED right now (not superseded, not flipped)? The locked re-check's first read. */
async function rowStillOwed(rowId: number): Promise<boolean> {
	const params: (string | number)[] = [rowId];
	const owed = owedUnpublishClause('relation', (payload) => `$${params.push(payload)}`);
	return (await newestLedgerRowId(`section_id = $1 AND ${owed}`, params)) !== null;
}

/** Every OWED unpublish row, terminal ones included — the server-control widget's count. */
export async function countOwedUnpublishes(): Promise<number> {
	await ensureDiffusionActivityTable();
	const params: string[] = [];
	const owed = owedUnpublishClause('relation', (payload) => `$${params.push(payload)}`);
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${activityTable()}" WHERE section_tipo = 'dd1758' AND ${owed}`,
		params,
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

export interface RetryStamp {
	attempts: number;
	/** ISO instant of the last unsuccessful attempt; null before the first. */
	last_attempt: string | null;
	/** Present ⇔ the row is terminal (never retried, always reported). */
	terminal?: string;
	/**
	 * Present ⇔ the record was restored (RCX-055): the row owes nothing — never
	 * retried, not counted as debt, prunable as history.
	 */
	superseded?: string;
}

/** The row's misc: its retry stamp and who decided it (each only when given). */
function ledgerMiscOf(entry: {
	retry?: RetryStamp;
	decidedBy?: LedgerDecider;
	epoch?: number;
}): Record<string, unknown> {
	const misc: Record<string, unknown> = {};
	if (entry.retry !== undefined) misc[RETRY_STAMP_KEY] = entry.retry;
	if (entry.decidedBy !== undefined) misc[DECIDED_BY_KEY] = entry.decidedBy;
	if (entry.epoch !== undefined) misc[EPOCH_KEY] = entry.epoch;
	return misc;
}

export async function logDiffusionActivity(entry: {
	sectionTipo: string;
	sectionId: number;
	elementTipo: string | null;
	action: number;
	userId?: number;
	now?: Date;
	/** A retry stamp to write with the row (terminal rows are born stamped). */
	retry?: RetryStamp;
	/** Who decided it (DECIDED_BY_KEY): a restore never supersedes the runner's own debt. */
	decidedBy?: LedgerDecider;
	/** The record generation the row is about (EPOCH_KEY); intent rows only. */
	epoch?: number;
}): Promise<number> {
	const now = entry.now ?? new Date();
	const relation: Record<string, unknown[]> = {
		dd1763: [
			{
				type: 'dd151',
				section_id: entry.sectionId,
				section_tipo: entry.sectionTipo,
				from_component_tipo: 'dd1763',
			},
		],
		[DIFFUSION_ACTION_COMPONENT]: [
			{
				type: 'dd151',
				// D16: the action token rides its OWN key, never section_id.
				[DIFFUSION_ACTION_KEY]: entry.action,
				section_tipo: DIFFUSION_ACTION_SECTION,
				from_component_tipo: DIFFUSION_ACTION_COMPONENT,
			},
		],
	};
	// Truthiness on purpose — PHP's `if ($user_id)`: 0/undefined/NaN → omit.
	if (entry.userId) {
		relation.dd1762 = [
			{
				type: 'dd151',
				section_id: entry.userId,
				section_tipo: 'dd128',
				from_component_tipo: 'dd1762',
			},
		];
	}
	if (entry.elementTipo !== null) {
		const match = entry.elementTipo.match(/^([a-z]+)([0-9]+)$/);
		if (match !== null) {
			relation.dd1766 = [
				{
					type: 'dd151',
					// digits of the element tipo as an address: canonical int
					// (canonicalize, not Number — a padded id would be preserved
					// rather than silently renumbered).
					section_id: canonicalizeStoredSectionId(match[2]),
					section_tipo: `${match[1]}0`,
					from_component_tipo: 'dd1766',
				},
			];
		}
	}
	const { encodeForJsonb } = await import('../db/json_codec.ts');
	await ensureDiffusionActivityTable();
	const misc = ledgerMiscOf(entry);
	const inserted = (await sql.unsafe(
		`INSERT INTO "${activityTable()}" (section_tipo, relation, string, date, number, misc)
		 VALUES ('dd1758', $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, $4::text::jsonb, $5::text::jsonb)
		 RETURNING section_id`,
		[
			encodeForJsonb(relation),
			encodeForJsonb({ dd1765: [{ lang: 'lg-nolan', value: entry.sectionTipo }] }),
			encodeForJsonb({ dd1761: [{ start: virtualDateNow(now) }] }),
			encodeForJsonb({ dd1764: [{ value: entry.sectionId }] }),
			encodeForJsonb(misc),
		],
	)) as { section_id: number }[];
	return Number(inserted[0]?.section_id);
}

/**
 * A RUN'S PROVEN WITHDRAWAL IS LEDGERED (RCY-246). The runner removes a record
 * its gate no longer publishes (flag NO, table-level is_publishable:false, a
 * gate that failed closed, a record that vanished): when the writer PROVES the
 * removal, the record's history must say 'unpublished' — the inspector state is
 * the latest non-superseded dd1758 row, and without this row it kept showing
 * the old 'published' one. One 'unpublished' row (decided_by runner) per id
 * whose latest row for THIS element still says something other than
 * 'unpublished' — a record the element never published (or already withdrew)
 * gets none, so a section of never-published records does not grow the ledger
 * on every run. Called inside the runner's fenced unit (same transaction as
 * its 'published' rows), and by the public_tier reconcile's apply for the
 * ghosts it removed (`decidedBy` reconcile, RDA-522). Returns the ids it ledgered.
 */
export async function ledgerConfirmedWithdrawals(entry: {
	sectionTipo: string;
	sectionIds: readonly (number | string)[];
	elementTipo: string;
	userId?: number;
	decidedBy?: LedgerDecider;
}): Promise<number[]> {
	const ledgered: number[] = [];
	await ensureDiffusionActivityTable();
	for (const raw of entry.sectionIds) {
		const sectionId = Number(raw);
		const latest = await latestElementRow(entry.sectionTipo, sectionId, entry.elementTipo);
		if (latest === null || (await rowRecordsAction(latest, DIFFUSION_ACTION.unpublished))) continue;
		await logDiffusionActivity({
			sectionTipo: entry.sectionTipo,
			sectionId,
			elementTipo: entry.elementTipo,
			action: DIFFUSION_ACTION.unpublished,
			userId: entry.userId,
			decidedBy: entry.decidedBy ?? DECIDED_BY_RUNNER,
		});
		ledgered.push(sectionId);
	}
	return ledgered;
}

/**
 * The id of the latest non-superseded dd1758 row of one record for one element
 * (null = none). The record locator rides the relation GIN (dual-typed
 * section_id, the containment law); the element filter narrows that set. Ids
 * only: the action is asked in SQL (rowRecordsAction) — no ledger jsonb is read
 * back into a write (sql_confinement P0-3).
 */
async function latestElementRow(
	sectionTipo: string,
	sectionId: number,
	elementTipo: string,
): Promise<number | null> {
	const element = elementLocatorParts(elementTipo);
	if (element.element_section === null || element.element_id === null) return null;
	const params: string[] = [];
	const bind = (value: string): string => `$${params.push(value)}`;
	const recordVariants = (
		relationProbeGroups('dd1763', [{ section_tipo: sectionTipo, section_id: sectionId }])[0] ?? []
	).map((payload) => `relation @> ${bind(payload)}::text::jsonb`);
	const elementSection = bind(element.element_section);
	const elementId = bind(String(canonicalizeStoredSectionId(element.element_id)));
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${activityTable()}"
		  WHERE section_tipo = 'dd1758' AND (${recordVariants.join(' OR ')}) AND ${NOT_SUPERSEDED}
		    AND relation->'dd1766'->0->>'section_tipo' = ${elementSection}
		    AND relation->'dd1766'->0->>'section_id' = ${elementId}
		  ORDER BY section_id DESC LIMIT 1`,
		params,
	)) as { section_id: number }[];
	return rows[0] === undefined ? null : Number(rows[0].section_id);
}

/** Does ledger row `rowId` record `action` (either dd1767 shape)? */
async function rowRecordsAction(rowId: number, action: number): Promise<boolean> {
	const params: (string | number)[] = [rowId];
	const bind = (payload: string): string => `$${params.push(payload)}`;
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${activityTable()}"
		  WHERE section_tipo = 'dd1758' AND section_id = $1
		    AND ${diffusionActionContains('relation', action, bind)}`,
		params,
	)) as { n: number }[];
	return Number(rows[0]?.n) > 0;
}

/**
 * RETENTION for the dd1758 ledger (audit 2026-08-26 PUB-14).
 *
 * The logger INSERTs — never upserts — one row per PRIMARY record per run, so
 * republishing the same catalogue writes them all again. Measured: 293 MB for a
 * single publish run of a 500k-record catalogue on a reduced-index clone,
 * growing linearly, inside the matrix database `pg_dump` copies. Meanwhile the
 * engine prunes its terminal JOB rows at 7 days and justifies doing so by
 * pointing at THIS table as "the durable audit trail" — so the one store
 * expected to hold history was the one with no policy for it.
 *
 * PENDING ROWS ARE NEVER PRUNED, whatever the window says. A dd1767 = 3
 * (unpublish pending) row is outstanding DEBT to a public target, not history:
 * dropping it would leave a withdrawn record live on a public site with nothing
 * left in the system to say it should not be. A SUPERSEDED pending row (its
 * record was restored, RCX-055) owes nothing and is pruned like history.
 *
 * THE NEWEST 'published' ROW IS NEVER PRUNED either: it is what tells an installation that
 * published from one that never did when DEDALO_DIFFUSION_DOMAIN is lost (hasEverPublished,
 * RDA-1195). Without it a delete left no debt for the public copy.
 *
 * The window itself lives in the retention registry (core/retention/prune.ts);
 * the statement lives here, because this module owns the table.
 */
export async function pruneSettledLedgerRows(
	options: PruneBatchOptions & { windowDays: number; now?: Date },
): Promise<{ candidates: number; deleted: number; detail: Record<string, unknown> }> {
	const table = activityTable();
	const detail: Record<string, unknown> = { table, window_days: options.windowDays };
	if (options.windowDays <= 0) {
		return { candidates: 0, deleted: 0, detail: { ...detail, kept: 'no window set' } };
	}
	if (isInTransaction()) {
		// Each batch commits on its own; inside a caller's transaction the
		// whole prune would be one unit again (T1-24).
		throw new DedaloError('internal.invariant', {
			message: 'pruneSettledLedgerRows: must run outside a transaction (each batch commits)',
			coordinates: { table },
		});
	}
	await ensureDiffusionActivityTable();
	const cutoff = new Date(
		(options.now ?? new Date()).getTime() - options.windowDays * 24 * 60 * 60 * 1000,
	).toISOString();
	// KEYSET BATCHES (T1-24 / S17): never one statement over the whole window.
	const keepId = await newestPublishedRowId();
	const outcome = await pruneInBatches(
		(after, limit, apply) => pruneSettledLedgerStep({ table, cutoff, keepId }, after, limit, apply),
		options,
	);
	return {
		candidates: outcome.candidates,
		deleted: outcome.deleted,
		detail: {
			...detail,
			cutoff,
			batches: outcome.batches,
			batch_rows: outcome.batchRows,
			stopped: outcome.stopped,
		},
	};
}

/**
 * One keyset step of pruneSettledLedgerRows: the next `limit` SETTLED rows
 * older than the cutoff after `after` (pending rows and `keepId` are never matched, so
 * never removed), removed when `apply`. Same predicate dry and apply.
 */
async function pruneSettledLedgerStep(
	{ table, cutoff, keepId }: { table: string; cutoff: string; keepId: string | null },
	after: PruneCursor | null,
	limit: number,
	apply: boolean,
): Promise<PruneStepResult> {
	const params: (string | number)[] = [cutoff, limit];
	const bind = (value: string | number): string => {
		params.push(value);
		return `$${params.length}`;
	};
	// A superseded pending row (record restored, RCX-055) owes nothing: history.
	const owed = owedUnpublishClause('relation', bind);
	const keyset =
		after === null
			? ''
			: ` AND ("timestamp", id) > (${bind(after.ts)}::timestamp, ${bind(after.id)}::bigint)`;
	const kept = keepId === null ? '' : ` AND id <> ${bind(keepId)}::bigint`;
	const removal = apply
		? `, d AS (DELETE FROM "${table}" t USING b WHERE t.id = b.id RETURNING 1)`
		: ', d AS (SELECT 1 WHERE false)';
	const rows = (await sql.unsafe(
		`WITH b AS (SELECT "timestamp" AS ts, id FROM "${table}"
		            WHERE "timestamp" < ${sessionWallClockCutoff('$1')} AND NOT ${owed}${kept}${keyset}
		            ORDER BY "timestamp", id LIMIT $2)${removal},
		      l AS (SELECT ts::text AS last_ts, id AS last_id FROM b ORDER BY ts DESC, id DESC LIMIT 1)
		 SELECT (SELECT count(*) FROM b)::int AS seen, (SELECT count(*) FROM d)::int AS deleted,
		        l.last_ts, l.last_id
		 FROM (SELECT 1) one LEFT JOIN l ON true`,
		params,
	)) as PruneStepRow[];
	return pruneStepResult(rows[0]);
}

/** One pending dd1758 row as the retry/settle loop reads it. */
export interface PendingRow {
	section_id: number;
	target_section: string | null;
	target_id: string | null;
	element_section: string | null;
	element_id: string | null;
	/** DECIDED_BY_KEY: 'runner' for the runner's own debt; absent/null for the delete door's. */
	decided_by?: string | null;
	/** EPOCH_KEY: the record generation an intent row was written for; absent = unchecked. */
	epoch?: string | number | null;
}

const PENDING_ROW_PROJECTION = `section_id,
	        misc->>'${DECIDED_BY_KEY}' AS decided_by,
	        misc->>'${EPOCH_KEY}' AS epoch,
	        relation->'dd1763'->0->>'section_tipo' AS target_section,
	        relation->'dd1763'->0->>'section_id' AS target_id,
	        relation->'dd1766'->0->>'section_tipo' AS element_section,
	        relation->'dd1766'->0->>'section_id' AS element_id`;

/**
 * Re-run pending unpublish rows (PHP diffusion_delete::retry_pending): read
 * dd1758 rows whose dd1767 action is unpublish_pending, re-run the delete
 * restricted to the row's element, and flip the action locator IN PLACE to
 * unpublished — only when the retry actually confirmed targets (DIFFU-08).
 *
 * QUEUE FAIRNESS (PUB-02). The window is the `limit` LEAST-RECENTLY-ATTEMPTED
 * rows — never-attempted first, then by the stamp, then by age — and every
 * row the run could not settle is stamped, so the next run's window starts
 * past it. A row that fails forever therefore rotates through the queue
 * instead of pinning its head; and a TERMINAL row (misc.dd1758_retry.terminal)
 * is not selected at all — it stays on the ledger as reported debt.
 */
function pendingRowsWhere(): { where: string; params: string[] } {
	// `->>` yields text for a stored int as well as a stored string, so the
	// projected target/element ids read identically in both typed forms; only
	// the ACTION probe needs the shape tolerance (D16 + dual-form).
	const params: string[] = [];
	const owed = owedUnpublishClause('relation', (payload) => `$${params.push(payload)}`);
	return {
		where: `section_tipo = 'dd1758'
		   AND ${owed}
		   AND (misc->'${RETRY_STAMP_KEY}'->>'terminal') IS NULL`,
		params,
	};
}

/** The retryable (non-terminal) pending rows — the read behind the tool's badge (PHP count_pending). */
export async function countPendingDiffusion(): Promise<number> {
	await ensureDiffusionActivityTable();
	const { where, params } = pendingRowsWhere();
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM "${activityTable()}" WHERE ${where}`,
		params,
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/**
 * The terminal reason of a pending row whose dd1763 locator names no record (a torn or
 * hand-edited row): no unpublish can ever be addressed from it (P3-6).
 */
const ADDRESSLESS_ROW_REASON =
	'the pending row names no target record (dd1763 section_tipo/section_id missing) — no unpublish can be addressed from it';

/** The most rows one retry pass reads (RCX-204: a caller's limit is clamped, never trusted). */
export const MAX_RETRY_WINDOW = 1000;

/** A caller's retry limit as an integer in [1, MAX_RETRY_WINDOW] (NaN / non-finite → 100). */
export function retryWindow(limit: unknown): number {
	const value = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 100;
	return Math.min(MAX_RETRY_WINDOW, Math.max(1, value));
}

export async function retryPendingDiffusion(
	limit = 100,
): Promise<{ total: number; retried: number; remaining: number }> {
	await ensureDiffusionActivityTable();
	const { where, params: pendingParams } = pendingRowsWhere();
	const rows = (await sql.unsafe(
		`SELECT ${PENDING_ROW_PROJECTION}
		 FROM "${activityTable()}"
		 WHERE ${where}
		 ORDER BY (misc->'${RETRY_STAMP_KEY}'->>'last_attempt') ASC NULLS FIRST, section_id ASC
		 LIMIT ${retryWindow(limit)}`,
		pendingParams,
	)) as PendingRow[];
	// a target that does not answer is asked once per drain, not once per row (RDA-794)
	return withUnansweredTargets(() => settlePendingRows(rows));
}

/** One drain's rows, settled in order. */
async function settlePendingRows(
	rows: readonly PendingRow[],
): Promise<{ total: number; retried: number; remaining: number }> {
	const outcome = { total: rows.length, retried: 0, remaining: 0 };
	for (const row of rows) {
		if (row.target_section === null || row.target_id === null) {
			// P3-6: a row that names no record can never be settled — TERMINAL, so it leaves
			// the retry window (it sorted first, never stamped, and starved every later row)
			// and stays on the ledger as reported debt (countOwedUnpublishes keeps it).
			await stampAttempt(row.section_id, ADDRESSLESS_ROW_REASON);
			outcome.remaining++;
			continue;
		}
		if (
			await settlePendingRow({
				...row,
				target_section: row.target_section,
				target_id: row.target_id,
			})
		)
			outcome.retried++;
		else outcome.remaining++;
	}
	return outcome;
}

/**
 * Re-run ONE pending row's unpublish and update the row from the result:
 * flipped to unpublished (true) when its targets confirmed; stamped terminal
 * when none can ever confirm; otherwise stamped with one more attempt
 * (false). Shared by the retry queue and the post-commit settle of a record
 * delete's intent rows, so both update the ledger by the same rule.
 */
async function settlePendingRow(
	row: PendingRow & { target_section: string; target_id: string },
	probes: SettleProbes = DEFAULT_SETTLE_PROBES,
): Promise<boolean> {
	const element = pendingRowElementTipo(row.element_section, row.element_id);
	const sectionId = Number(row.target_id);
	const blocked = await settlePreconditions(row, element, sectionId, probes);
	if (blocked !== null) return blocked;
	const recheck = lockedRecheck(probes, row, sectionId);
	const retry = await deleteDiffusionRecord(
		row.target_section,
		sectionId,
		false, // the pending row already represents the intent — no new rows
		undefined,
		// D10b (fixed 2026-08-09): restrict the retry to THIS row's element
		// (PHP retry_pending `only_element_tipos`). Without it the flip below
		// — record-level `retry.deleted.length > 0` — marks a still-failing
		// element 'unpublished' because a SIBLING element succeeded.
		elementRestriction(element),
		recheck.stillOwed,
	);
	// Settled ⇔ something confirmed AND nothing this row addresses is still
	// owed: the AND law of the element fold, applied to the row. For an
	// element-restricted row that is the element's own targets; for a
	// record-level row (resolution threw at delete time) it is EVERY element —
	// one confirmed sibling must not flip a row that still owes another.
	if (!isSettled(retry)) return settleUnfinished(row.section_id, retry, recheck.verdict);
	// The record came back AFTER a door removed it under the lock (the locked
	// re-check still said owed): its public copy is gone, but 'unpublished'
	// would be a false entry for a live record — superseded. Its next
	// publication run writes it back, exactly as for any record re-flagged
	// publishable after an unpublish.
	const after = await probeRowOwed(probes, row, sectionId);
	if (after === 'live') return supersedePendingRow(row.section_id, RESTORED_DURING_REASON);
	await flipPendingRowUnpublished(row.section_id);
	return true;
}

/**
 * The proofs a settle needs BEFORE it removes anything; the row's finished
 * answer when one fails (stamped / superseded / terminal), null to go on.
 *
 * P1 (RCX-055): the debt is the unpublish of a record that no longer BELONGS in
 * the public tier (deleted, or flagged not publishable). A record brought back
 * (Time Machine undelete, bulk revert, a re-flag) is publishable again —
 * unpublishing it would remove a live record from the public tier and ledger it
 * 'unpublished'. Asked of the ONE verdict door (record_verdict.ts); a read that
 * fails touches nothing and the row stays pending.
 * P2 (RCX-200): the row's element must still address the section. An empty
 * target set can never settle, so it is TERMINAL (reported), never rotated.
 */
async function settlePreconditions(
	row: PendingRow & { target_section: string },
	element: string | null,
	sectionId: number,
	probes: SettleProbes,
): Promise<boolean | null> {
	const addressed = await addressedTargetCount(probes, row.target_section, element);
	// An element that addresses nothing here is never compiled: one that left the domain
	// does not compile at all, and its row was retried for ever (RDA-533).
	const judged = addressed === 0 ? { ...probes, override: undefined } : probes;
	const before = await probeRowOwed(judged, row, sectionId);
	if (before === 'unknown') return stampAttempt(row.section_id, null);
	if (before === 'live') return supersedePendingRow(row.section_id, RESTORED_REASON);
	if (addressed === null) return stampAttempt(row.section_id, null);
	if (addressed > 0) return null;
	return stampAttempt(row.section_id, noLongerAddressedReason(row.target_section, element));
}

/** The locked re-check's last answer; 'settled' = the row itself no longer owes (superseded meanwhile). */
type LockedVerdict = 'live' | 'gone' | 'unknown' | 'settled' | null;

/**
 * The verdict a delete door re-asks under its lock (StillOwed), remembering the
 * last answer: 'gone' = still owed; 'live' or 'unknown' = remove nothing (a read
 * that fails touches nothing — fail closed).
 */
function lockedRecheck(
	probes: SettleProbes,
	row: PendingRow & { target_section: string },
	sectionId: number,
): { stillOwed: StillOwed; verdict: LockedVerdict } {
	const recheck = {
		verdict: null as LockedVerdict,
		stillOwed: async () => {
			// W7 review 2 #1: a publication run that held the target before this
			// door superseded the row in its own unit — the debt is gone, whatever
			// the matrix says (a runner row never reads 'live').
			if (!(await rowStillOwed(row.section_id))) {
				recheck.verdict = 'settled';
				return false;
			}
			recheck.verdict = await probeRowOwed(probes, row, sectionId);
			return recheck.verdict === 'gone';
		},
	};
	return recheck;
}

/**
 * A retry that did not settle: superseded when the locked re-check found the
 * record publishable again (a door removed nothing), else one more attempt.
 */
function settleUnfinished(
	rowId: number,
	retry: DiffusionDeleteOutcome,
	lockedVerdict: LockedVerdict,
): Promise<boolean> {
	if (lockedVerdict === 'settled') return Promise.resolve(true);
	if (lockedVerdict === 'live') return supersedePendingRow(rowId, RESTORED_REASON);
	return stampAttempt(rowId, terminalReasonOf(retry));
}

/** The element restriction of a row: its own element, or none (record-level row). */
function elementRestriction(element: string | null): string[] | undefined {
	return element === null ? undefined : [element];
}

/** Something confirmed and nothing still owed (pending or terminal). */
function isSettled(retry: DiffusionDeleteOutcome): boolean {
	return retry.deleted.length > 0 && retry.pending.length === 0 && retry.terminal.length === 0;
}

/** The reads a settle proves its preconditions with — the seam a gate injects faults through. */
export interface SettleProbes {
	/** The matrix's verdict per id (record_verdict.ts), honouring the plan's table override. */
	verdicts(
		sectionTipo: string,
		sectionIds: readonly number[],
		override?: boolean,
	): Promise<Map<number, MatrixVerdict>>;
	/** The section's publication targets. */
	targets(sectionTipo: string): Promise<readonly DiffusionSqlTarget[]>;
	/**
	 * The element's compiled table-level `is_publishable` for the section
	 * (RCY-093 — the runner's gate decides by it first); undefined = no override.
	 * Absent from a probe set = no override.
	 */
	override?(elementTipo: string, sectionTipo: string): Promise<boolean | undefined>;
	/** The address's current record generation epoch (RCY-099). Absent = recordEpoch. */
	epoch?(sectionTipo: string, sectionId: number): Promise<number>;
}

const DEFAULT_SETTLE_PROBES: SettleProbes = {
	verdicts: recordPublicationVerdicts,
	targets: knownSectionTargets,
	override: compiledPublishableOverride,
	epoch: recordEpoch,
};

/**
 * The compiled override through the diffusion FACADE (the boundary-seam rule:
 * core reaches src/diffusion only through src/diffusion/api/).
 */
async function compiledPublishableOverride(
	elementTipo: string,
	sectionTipo: string,
): Promise<boolean | undefined> {
	const { sectionPublishableOverride } = await import(
		'../../diffusion/api/publication_override.ts'
	);
	return sectionPublishableOverride(elementTipo, sectionTipo);
}

/** Test hook: the settle loop with its probes injected (fault-injection matrix). */
export async function settlePendingRowForTests(
	row: PendingRow & { target_section: string; target_id: string },
	probes: SettleProbes,
): Promise<boolean> {
	return settlePendingRow(row, probes);
}

const RESTORED_REASON =
	'record is publishable again (restored or re-flagged) — the unpublish is superseded; it publishes on its next run';
const RESTORED_DURING_REASON =
	'record became publishable again while its unpublish ran — its public copy was removed and returns on its next publication run';

/**
 * The record verdict AS THIS ROW reads it: the runner's own debt (its rows are
 * already gone; DECIDED_BY_KEY) is never 'live' — the matrix flag cannot see
 * the plan override or the failed gate that decided it (W7 review #6).
 * A plan that does not compile hides the override, and only an EXISTING record is judged by
 * it: an absent one is owed under any plan (RDA-402), so it is still withdrawn.
 */
async function probeRowOwed(
	probes: SettleProbes,
	row: PendingRow & { target_section: string },
	sectionId: number,
): Promise<'live' | 'gone' | 'unknown'> {
	const element = pendingRowElementTipo(row.element_section, row.element_id);
	const override = await probeOverride(probes, element, row.target_section);
	const verdict = await probeRecordLive(probes, row.target_section, sectionId, override);
	if (verdict === 'gone' || verdict === 'unread') return verdict === 'gone' ? 'gone' : 'unknown';
	if (row.decided_by === DECIDED_BY_RUNNER) return 'gone';
	if (verdict === 'unjudged') return 'unknown';
	return probeSameGeneration(probes, row, sectionId);
}

/**
 * RCY-099: a 'live' record answers for THIS row only when it is the generation
 * the row was written for; a record born at the address since is another
 * record — the debt is still owed ('gone'). A read that fails: 'unknown'.
 */
async function probeSameGeneration(
	probes: SettleProbes,
	row: PendingRow & { target_section: string },
	sectionId: number,
): Promise<'live' | 'gone' | 'unknown'> {
	if (row.epoch === undefined || row.epoch === null || row.epoch === '') return 'live';
	try {
		const current = await (probes.epoch ?? recordEpoch)(row.target_section, sectionId);
		return current === Number(row.epoch) ? 'live' : 'gone';
	} catch (error) {
		console.error(
			`[diffusion] could not read the record generation of ${row.target_section}/${sectionId} — the unpublish stays pending:`,
			error,
		);
		return 'unknown';
	}
}

/** RCZ-178: the element's override could not be read — the settle judges nothing. */
const UNREADABLE_OVERRIDE = null;

/**
 * The plan's table-level override for the row's element (RCY-093). A record-
 * level row, or a probe set without the seam, has none: the per-record flag
 * decides. An element whose plan cannot be compiled is UNREADABLE (RCZ-178,
 * logged): the override decides before the flag, so the flag alone would read
 * a record the plan publishes as owed — an EXISTING record's row stays pending
 * ('unknown'), like a failed matrix read, never an unpublish.
 */
async function probeOverride(
	probes: SettleProbes,
	element: string | null,
	sectionTipo: string,
): Promise<boolean | undefined | typeof UNREADABLE_OVERRIDE> {
	if (element === null || probes.override === undefined) return undefined;
	try {
		return await probes.override(element, sectionTipo);
	} catch (error) {
		// an existing record's row stays pending
		reportDegraded('diffusion', 'override_unreadable', error, {
			element,
			section_tipo: sectionTipo,
		});
		return UNREADABLE_OVERRIDE;
	}
}

/**
 * live = the record belongs in the public tier (publishable); gone = the
 * unpublish is owed (absent / unpublishable / unknown section); unread = the
 * read failed; unjudged = the record exists and its element's override is
 * unreadable — both fail closed: touch nothing.
 */
async function probeRecordLive(
	probes: SettleProbes,
	sectionTipo: string,
	sectionId: number,
	override: boolean | undefined | typeof UNREADABLE_OVERRIDE,
): Promise<'live' | 'gone' | 'unread' | 'unjudged'> {
	if (!Number.isSafeInteger(sectionId) || sectionId < 1) return 'gone';
	const readable = override === UNREADABLE_OVERRIDE ? undefined : override;
	const verdict = await readVerdict(probes, sectionTipo, sectionId, readable);
	if (verdict === undefined) return 'unread';
	if (override === UNREADABLE_OVERRIDE && recordExists(verdict)) return 'unjudged';
	return verdict === 'publishable' ? 'live' : 'gone';
}

/** The record's verdict; undefined when it was not answered or the read failed (reported). */
async function readVerdict(
	probes: SettleProbes,
	sectionTipo: string,
	sectionId: number,
	override: boolean | undefined,
) {
	try {
		return (await probes.verdicts(sectionTipo, [sectionId], override)).get(sectionId);
	} catch (error) {
		// whether it still owes its unpublish is unknown: the row stays pending
		reportDegraded('diffusion', 'verdict_unreadable', error, {
			section_tipo: sectionTipo,
			section_id: sectionId,
		});
		return undefined;
	}
}

/** How many targets the row addresses (restricted to its element); null when resolution failed. */
async function addressedTargetCount(
	probes: SettleProbes,
	sectionTipo: string,
	element: string | null,
): Promise<number | null> {
	try {
		const targets = await probes.targets(sectionTipo);
		return restrictToElements(targets, elementRestriction(element)).length;
	} catch (error) {
		console.error(
			`[diffusion] target resolution for ${sectionTipo} failed (row stays pending):`,
			error,
		);
		return null;
	}
}

function noLongerAddressedReason(sectionTipo: string, element: string | null): string {
	return element === null
		? `section '${sectionTipo}' no longer has any publication target — rows (if any) in its former targets are not removable by retry`
		: `element '${element}' no longer publishes section '${sectionTipo}' — rows (if any) in its former target are not removable by retry`;
}

/** The stamp keys a verdict adds: none, `terminal`, or `superseded`. */
function stampPatch(verdict: string | null | { superseded: string }): Record<string, string> {
	if (verdict === null) return {};
	return typeof verdict === 'string' ? { terminal: verdict } : verdict;
}

/** Stamp one more attempt (or terminal); the row was not settled. */
async function stampAttempt(rowId: number, terminal: string | null): Promise<false> {
	await stampPendingRow(rowId, terminal);
	return false;
}

/**
 * Terminal only when EVERYTHING this row addresses is terminal — an
 * element-less (record-level) row folds over the whole record. Null = retryable.
 */
function terminalReasonOf(
	retry: Pick<DiffusionDeleteOutcome, 'pending' | 'terminal'>,
): string | null {
	if (retry.terminal.length === 0 || retry.pending.length > 0) return null;
	return retry.terminal.map((entry) => entry.reason).join('; ');
}

/**
 * Flip unpublish_pending → unpublished in place, AND upgrade the element to
 * the D16 shape in the same statement: drop whatever legacy `section_id`
 * token the row carried (string '3' or the int 3 a canonicalization sweep
 * left) and stamp the action under its own key. Shape-agnostic, so it is
 * correct for old and new rows alike.
 */
async function flipPendingRowUnpublished(rowId: number): Promise<void> {
	await sql.unsafe(
		`UPDATE "${activityTable()}"
		 SET relation = jsonb_set(
		         relation,
		         '{${DIFFUSION_ACTION_COMPONENT},0}',
		         ((relation->'${DIFFUSION_ACTION_COMPONENT}'->0) - 'section_id')
		             || jsonb_build_object('${DIFFUSION_ACTION_KEY}', $2::int)
		     )
		 WHERE section_tipo = 'dd1758' AND section_id = $1 AND ${NOT_SUPERSEDED}`,
		[rowId, DIFFUSION_ACTION.unpublished],
	);
}

/**
 * SUPERSEDED (RCX-055): the record this row owed an unpublish for exists again.
 * The row leaves the retry queue and the debt count (it owes nothing), keeps
 * its unpublish_pending action (no unpublish happened — never flipped to
 * 'unpublished'), and is prunable like settled history. True: the row is done.
 */
async function supersedePendingRow(rowId: number, reason: string): Promise<true> {
	await stampPendingRow(rowId, { superseded: reason });
	return true;
}

/**
 * attempts + 1, last_attempt = now (+ the terminal / superseded reason when given),
 * MERGED into the stamp: a superseded/terminal key another writer set is kept.
 */
async function stampPendingRow(
	rowId: number,
	verdict: string | null | { superseded: string },
): Promise<void> {
	const { encodeForJsonb } = await import('../db/json_codec.ts');
	await sql.unsafe(
		`UPDATE "${activityTable()}"
		 SET misc = jsonb_set(
		         COALESCE(misc, '{}'::jsonb),
		         '{${RETRY_STAMP_KEY}}',
		         COALESCE(misc->'${RETRY_STAMP_KEY}', '{}'::jsonb) || jsonb_build_object(
		             'attempts', COALESCE((misc->'${RETRY_STAMP_KEY}'->>'attempts')::int, 0) + 1,
		             'last_attempt', $2::text
		         ) || $3::text::jsonb
		     )
		 WHERE section_tipo = 'dd1758' AND section_id = $1`,
		[rowId, new Date().toISOString(), encodeForJsonb(stampPatch(verdict))],
	);
}

/**
 * DURABLE INTENT, half one (LIFE-07): called INSIDE the record delete's
 * transaction, after the matrix row is gone. Writes one unpublish_pending row
 * per publication element of the section — the debt the delete owes the
 * public tier — so a commit can never outrun its ledger: whatever fails after
 * it (the executor, the process, the MariaDB link), the rows are there for the
 * retry queue and the reconcile. When target resolution itself throws, ONE
 * record-level row (no dd1766 element) is written instead; the settle and the
 * retry run such a row unrestricted — and so when the diffusion domain does not
 * resolve ({@link knownSectionTargets}). No targets → no rows (fresh-install
 * posture). `resolveTargets` is the seam the gate uses to make resolution
 * throw; production passes nothing.
 */
export interface UnpublishIntent {
	sectionTipo: string;
	sectionId: number;
	/** The deleted record's generation epoch at delete time (EPOCH_KEY, RCY-099). */
	epoch: number;
	/** dd1758 row ids written, with the element each represents (null = record-level). */
	rows: { rowId: number; elementTipo: string | null }[];
}

export async function ledgerUnpublishIntent(
	sectionTipo: string,
	sectionId: number,
	userId?: number,
	resolveTargets: (
		sectionTipo: string,
	) => Promise<readonly DiffusionSqlTarget[]> = knownSectionTargets,
): Promise<UnpublishIntent> {
	// RCY-099: the generation of the record being deleted, read INSIDE its delete
	// transaction — a later birth at this address opens a newer epoch.
	const intent: UnpublishIntent = {
		sectionTipo,
		sectionId,
		epoch: await recordEpoch(sectionTipo, sectionId),
		rows: [],
	};
	let elements: (string | null)[];
	try {
		const targets = await resolveTargets(sectionTipo);
		elements = [...new Set(targets.map((target) => target.element_tipo))];
	} catch (error) {
		console.error(
			`[diffusion] target resolution for ${sectionTipo}/${sectionId} threw inside the delete — writing a record-level pending row so the debt survives:`,
			error,
		);
		elements = [null];
	}
	for (const elementTipo of elements) {
		const rowId = await logDiffusionActivity({
			sectionTipo,
			sectionId,
			elementTipo,
			action: DIFFUSION_ACTION.unpublishPending,
			userId,
			epoch: intent.epoch,
		});
		intent.rows.push({ rowId, elementTipo });
	}
	return intent;
}

/** The dd1766 locator halves of an element tipo (`zzd7` → `zzd0` / `7`); nulls for a record-level row. */
function elementLocatorParts(elementTipo: string | null | undefined): {
	element_section: string | null;
	element_id: string | null;
} {
	const match = elementTipo?.match(/^([a-z]+)([0-9]+)$/) ?? null;
	if (match === null) return { element_section: null, element_id: null };
	return { element_section: `${match[1]}0`, element_id: match[2] as string };
}

/** Why an intent is retired when the delete that wrote it rolled back (RCY-056 review #14). */
export const ROLLED_BACK_REASON =
	'the delete that owed this unpublish rolled back — the record was never removed; nothing is owed';

/**
 * WITHDRAW an intent whose delete did NOT commit (a hierarchy reset writes its rows
 * before its own unit): every row still OWED is superseded with ROLLED_BACK_REASON —
 * never the restore verdict (the record never left). One conditional statement per
 * row (NOT_SUPERSEDED in the WHERE: a row a drain already stamped keeps its stamp).
 * Never throws: a row it could not withdraw stays pending (logged) and the queue's
 * probe supersedes it. Returns how many rows it withdrew.
 */
export async function withdrawUnpublishIntent(intent: UnpublishIntent): Promise<number> {
	const { encodeForJsonb } = await import('../db/json_codec.ts');
	const stamp = encodeForJsonb({ superseded: ROLLED_BACK_REASON });
	let withdrawn = 0;
	for (const row of intent.rows) {
		try {
			const done = (await sql.unsafe(
				`UPDATE "${activityTable()}"
				 SET misc = jsonb_set(
				         COALESCE(misc, '{}'::jsonb),
				         '{${RETRY_STAMP_KEY}}',
				         COALESCE(misc->'${RETRY_STAMP_KEY}', '{}'::jsonb) || $2::text::jsonb
				     )
				 WHERE section_tipo = 'dd1758' AND section_id = $1 AND ${NOT_SUPERSEDED}
				 RETURNING 1`,
				[row.rowId, stamp],
			)) as unknown[];
			withdrawn += done.length;
		} catch (error) {
			console.error(
				`[diffusion] withdrawing intent row ${row.rowId} failed — it stays pending; the queue's probe supersedes it:`,
				error,
			);
		}
	}
	return withdrawn;
}

/**
 * DURABLE INTENT, half two: post-commit, run the unpublish for each intent row
 * and settle it by the retry rule (flip / stamp terminal / stamp attempt).
 * Never throws — a row it could not settle stays pending for the queue.
 */
export async function settleUnpublishIntent(
	intent: UnpublishIntent,
): Promise<{ settled: number; pending: number }> {
	const summary = { settled: 0, pending: 0 };
	for (const row of intent.rows) {
		try {
			const settled = await settlePendingRow({
				section_id: row.rowId,
				target_section: intent.sectionTipo,
				target_id: String(intent.sectionId),
				epoch: intent.epoch,
				...elementLocatorParts(row.elementTipo),
			});
			if (settled) summary.settled++;
			else summary.pending++;
		} catch (error) {
			summary.pending++;
			console.error(
				`[diffusion] settling intent row ${row.rowId} of ${intent.sectionTipo}/${intent.sectionId} failed (the row stays pending):`,
				error,
			);
		}
	}
	return summary;
}

/**
 * Rebuild an element tipo from a dd1766 locator — the inverse of the
 * ontology-node-as-record encoding logDiffusionActivity writes
 * ({tld}0 / numeric part → 'zzd0' + '7' = 'zzd7'). Null when the row carries
 * no element locator (a record-level pending row): the retry then runs
 * unrestricted, exactly as before.
 */
export function pendingRowElementTipo(
	elementSection: string | null,
	elementId: string | null,
): string | null {
	if (elementSection === null || elementId === null) return null;
	const match = elementSection.match(/^([a-z]+)0$/);
	if (match === null) return null;
	return `${match[1]}${elementId}`;
}

/**
 * What a file element's per-record path resolves to. `terminal` = no retry
 * can ever produce a path (PUB-02); `unavailable` = transient (no root
 * configured here and now) — pending, retried.
 */
/**
 * `properties.diffusion.service_name` when the ONE judge (service_name.ts, Q5.2) finds it a
 * valid directory segment, else null — absent and invalid alike name no directory.
 */
export function serviceNameOf(properties: Record<string, unknown> | null): string | null {
	const verdict = elementServiceName(properties);
	return verdict.kind === 'valid' ? verdict.name : null;
}

export type PublishedFileResolution =
	| {
			kind: 'file';
			path: string;
			/** The target the file belongs to: its lock key is `files:<type>/<dirLabel>`. */
			dirLabel: string;
			/** The published-files root `path` was judged inside — judged again under the lock. */
			root: string;
	  }
	| { kind: 'terminal'; reason: string }
	| { kind: 'unavailable'; reason: string };

/**
 * Resolve one file element's published path THROUGH THE PRODUCER publish
 * uses (published_files.ts; PHP diffusion_rdf/xml/markdown
 * get_record_file_path). The root is `mediaRoot` when a caller passes one
 * (gates), else diffusionFilesRoot() — the same call the writers make.
 */
export async function resolvePublishedFile(
	elementTipo: string,
	type: string,
	sectionTipo: string,
	sectionId: number,
	mediaRoot?: string,
): Promise<PublishedFileResolution> {
	if (!PER_RECORD_FILE_FORMATS.has(type)) {
		return {
			kind: 'terminal',
			reason: `'${type}' publishes no per-record file — a record leaves it only when the element is re-published`,
		};
	}
	let root: string;
	try {
		root =
			mediaRoot !== undefined && mediaRoot !== ''
				? assertTestMediaRoot(mediaRoot, 'resolvePublishedFile')
				: diffusionFilesRoot();
	} catch (error) {
		// The text goes to the log; the reason on the outcome is a sentence.
		console.error('[diffusion] published-files root unavailable:', error);
		return { kind: 'unavailable', reason: 'published-files root unavailable (see log)' };
	}
	// RCY-095: the EFFECTIVE identity, by the rule publish uses — an element
	// alias declaring its own service_name published under IT, not the real one.
	const identity = await getElementIdentity(elementTipo);
	const verdict = elementServiceName(identity.properties);
	if (verdict.kind !== 'valid') {
		// The compiler refuses such an element by the same judge (compile.ts): it never
		// published a file under this name, so there is nothing a retry could remove — and an
		// invalid name is never turned into a path (P2-15: `../..` unlinked outside the root).
		return {
			kind: 'terminal',
			reason:
				verdict.kind === 'absent'
					? `element '${elementTipo}' has no service_name — never published`
					: `element '${elementTipo}' declares an invalid service_name — never published under it`,
		};
	}
	const service = verdict.name;

	let rdfName: string | null = null;
	if (type === 'rdf') {
		rdfName = await rdfClassNameFor(elementTipo, identity.realTipo, sectionTipo);
		if (rdfName === null) {
			return {
				kind: 'terminal',
				reason: `rdf element '${elementTipo}' has no owl:Class for section '${sectionTipo}' — never published`,
			};
		}
	}
	const path = publishedRecordFilePath({
		root,
		type,
		dirLabel: service,
		sectionTipo,
		sectionId,
		rdfName,
	});
	if (path === null) {
		return { kind: 'terminal', reason: `'${type}' publishes no per-record file` };
	}
	return containedFile(root, path, service);
}

/**
 * An rdf element's per-record file name for one section: the owl:Class child whose relations
 * name the section. The class is a name node: its file name is its MACHINE NAME, read by the
 * same nameOrLabelOf as the publish side (virtual_tree), so the two sides can never name a
 * different rdf file. An alias descends into its real element's children (the walk's rule),
 * so the class may hang under either. null: no such class — never published.
 */
async function rdfClassNameFor(
	elementTipo: string,
	realTipo: string | null,
	sectionTipo: string,
): Promise<string | null> {
	const owlRows = (await sql.unsafe(
		`SELECT term, machine_name, use_machine_name, relations FROM dd_ontology
		 WHERE parent = ANY($1::text[]) AND model = 'owl:Class'
		 ORDER BY (parent = $2) DESC, order_number ASC NULLS LAST, tipo ASC`,
		[`{${[elementTipo, realTipo].filter((t) => t !== null).join(',')}}`, elementTipo],
	)) as {
		term: Record<string, string> | null;
		machine_name: string | null;
		use_machine_name: boolean | null;
		relations: { tipo?: string }[] | null;
	}[];
	for (const row of owlRows) {
		if ((await firstRelatedSection(row.relations)) === sectionTipo) return nameOrLabelOf(row);
	}
	return null;
}

/** The section a diffusion node publishes: its FIRST related one (plan/virtual_tree.ts publishedSectionOf, RDA-553). */
async function firstRelatedSection(relations: { tipo?: string }[] | null): Promise<string | null> {
	for (const { tipo } of relations ?? []) {
		if (tipo !== undefined && (await getModelByTipo(tipo)) === 'section') return tipo;
	}
	return null;
}

/**
 * The per-record path only when it is INSIDE the published-files root (P2-15, the one judge
 * `resolveInside`): every name in it is judged. Lexically outside (a name that climbs out — e.g. an rdf class's
 * machine name) is TERMINAL: no publish ever wrote there. The path answered is the one the
 * publish side names (its spelling under the root); it is judged canonically too: lexically
 * inside but not canonically so NOW (a directory symlinked out of the root, a dangling link, an unreadable step) is
 * PENDING: it is never unlinked, and the debt stays for an operator to see and a retry to
 * re-judge.
 */
function containedFile(root: string, path: string, dirLabel: string): PublishedFileResolution {
	if (resolveInside(root, path) === null) {
		return { kind: 'terminal', reason: 'the published file path resolves outside the files root' };
	}
	if (resolveInside(root, path, { realpath: true }) === null) {
		return { kind: 'unavailable', reason: LINK_LEADS_OUT };
	}
	return { kind: 'file', path, dirLabel, root };
}

/**
 * The path form of resolvePublishedFile: the per-record path, or null when
 * there is none (terminal or unavailable — callers that need the distinction
 * use resolvePublishedFile).
 */
export async function resolvePublishedFilePath(
	elementTipo: string,
	type: string,
	sectionTipo: string,
	sectionId: number,
	mediaRoot?: string,
): Promise<string | null> {
	const resolved = await resolvePublishedFile(elementTipo, type, sectionTipo, sectionId, mediaRoot);
	return resolved.kind === 'file' ? resolved.path : null;
}

/** How one file element's unpublish ended. */
export type UnlinkOutcome =
	| { kind: 'unpublished' }
	| { kind: 'pending'; reason: string }
	| { kind: 'terminal'; reason: string };

/**
 * Unlink a file element's published copy (+ rdf legacy '{base}_*.rdf'
 * variants). 'unpublished' on success INCLUDING the nothing-published
 * idempotent case; 'pending' when the root is unavailable, an unlink fails, or
 * an EXCLUSIVE writer holds the target; 'terminal' when no path can ever exist
 * for this element.
 *
 * A DELETE-ONLY DOOR of the publication target (target_lock.ts
 * withDeleteDoorLock, key `files:<type>/<service>`, SHARED — the same lock a
 * run's batch and close hold exclusively, WC-2026-09-30-diffusion-target-fence
 * R2): a run's batch revalidates its records UNDER that lock, so a record
 * deleted from the archive is either seen gone by the batch or unlinked after
 * it — never written back over the unlink; and a close never archives a
 * directory this door is changing. On the request path a held target is not
 * waited for (the row stays pending for the retry queue); inside a patient
 * drain it is, on the drain's one budget.
 *
 * DURABLE (core/files/durable.ts): the directory is fsynced after the unlinks
 * — the dd1758 row flips to 'unpublished' on this answer, and an unlink a
 * power cut takes back would put an unpublished record back on the public tier.
 */
export async function unlinkPublishedFiles(
	elementTipo: string,
	type: string,
	sectionTipo: string,
	sectionId: number,
	mediaRoot?: string,
	/** Re-asked under the directory's lock before any unlink (StillOwed). */
	stillOwed?: StillOwed,
): Promise<UnlinkOutcome> {
	try {
		const resolved = await resolvePublishedFile(
			elementTipo,
			type,
			sectionTipo,
			sectionId,
			mediaRoot,
		);
		if (resolved.kind === 'terminal') return resolved;
		if (resolved.kind === 'unavailable') return { kind: 'pending', reason: resolved.reason };
		const held = await withDeleteDoorLock(fileTargetLockKey(type, resolved.dirLabel), () =>
			unlinkIfStillOwed(resolved, type, stillOwed),
		);
		if (!held.acquired) {
			return {
				kind: 'pending',
				reason:
					'publication target busy (another writer holds it) — the unpublish stays pending for the retry queue',
			};
		}
		if (held.value === 'not_owed') return { kind: 'pending', reason: NOT_OWED_UNDER_LOCK };
		if (held.value === 'escaped') return { kind: 'pending', reason: LINK_LEADS_OUT };
		if (held.value !== 'removed') {
			// P3-28: the unlink happened; its durability did not. Its own reason, never "unlink failed".
			reportDegraded('diffusion', 'unlink_fsync', held.value.error);
			return { kind: 'pending', reason: DIRECTORY_FSYNC_FAILED };
		}
		return { kind: 'unpublished' }; // nothing to unlink = already removed (idempotent)
	} catch (error) {
		console.error('published-file unlink failed:', error);
		return { kind: 'pending', reason: 'published-file unlink failed (see log)' };
	}
}

/**
 * What the locked unlink did: not owed / its path no longer provably inside the root (nothing
 * removed), removed durably, or removed without the fsync.
 */
type LockedUnlink = 'not_owed' | 'escaped' | 'removed' | { kind: 'fsync_failed'; error: unknown };

/**
 * Under the directory's lock: re-ask the verdict, judge the path inside the root AGAIN (a
 * link swapped in while the door waited for the lock is caught here, immediately before the
 * unlink — P2-15), then unlink and fsync the directory.
 */
async function unlinkIfStillOwed(
	file: { path: string; root: string },
	type: string,
	stillOwed: StillOwed | undefined,
): Promise<LockedUnlink> {
	if (stillOwed !== undefined && !(await stillOwed())) return 'not_owed';
	if (resolveInside(file.root, file.path, { realpath: true }) === null) return 'escaped';
	const dirs = unlinkRecordFiles(file.path, type);
	try {
		for (const dir of dirs) fsyncDirectory(dir);
	} catch (error) {
		return { kind: 'fsync_failed', error };
	}
	return 'removed';
}

/**
 * The reason of an unpublish whose files are gone but whose directory fsync failed (P3-28):
 * a power cut could bring them back, so the row stays pending — and the retry, finding
 * nothing left to unlink, fsyncs the directory again before it confirms.
 */
const DIRECTORY_FSYNC_FAILED =
	'published file removed, but the directory fsync failed (durability unconfirmed) — the unpublish stays pending for the retry queue (see log)';

/** The answer of a door whose published-file path is not provably inside the files root. */
const LINK_LEADS_OUT =
	'the published file is not provably inside the files root (a link leads out) — nothing removed';

/** The answer of a door whose locked re-check found the record not owed any more. */
export const NOT_OWED_UNDER_LOCK =
	'record is not owed an unpublish any more (re-checked under the delete-door lock) — nothing removed';

/**
 * Unlink one record's file (+ the rdf legacy variants) AND the directory's
 * consolidated artifacts (RCY-090: the merged document and zip a close built
 * still carry the record — 'unpublished' over them was a false success), then
 * hand back the directories the caller fsyncs — THE file-record withdrawal rule
 * (published_files.ts withdrawRecordFiles, shared with the writers' own
 * removeRecords, RCZ-046): the consolidated set FIRST, only when the record had
 * a file. The next run re-renders the set without the record.
 */
function unlinkRecordFiles(filePath: string, type: string): string[] {
	const dir = filePath.slice(0, filePath.lastIndexOf('/'));
	const files = recordFilesToWithdraw(filePath, type);
	if (files.length > 0) {
		withdrawRecordFiles(dir, type, files);
		return directoriesOf([`${dir}/`, ...files]);
	}
	// Nothing left to unlink: an earlier attempt may have unlinked and failed its fsync
	// (P3-28) — its directories are fsynced again before the answer says 'unpublished'.
	return [dir, legacyFlatDir(type, dir)].filter(
		(path) => path !== null && existsSync(path),
	) as string[];
}

/**
 * What a completed rebuild REPORTS. Not a wire body: `msg` and `markers` are
 * top-level extension keys the media_control panel reads by name
 * (render_media_control.js :543-545), and the caller is the one that puts them
 * on an `ok(...)` envelope. A rebuild that did NOT complete THROWS.
 */
export interface RebuildMediaIndexReport {
	/** Operator sentence the panel prints. */
	msg: string;
	/** Non-fatal per-target findings the store reported. */
	errors: string[];
	markers: number;
	targets: number;
}

type MediaIndexTarget = { database_name: string; table_name: string; section_tipo: string };

/** The store's rebuild; a throw is `media.operation_failed`, its cause in the log only. */
async function runNativeRebuild(
	ops: NativeMediaIndexOps,
	targets: MediaIndexTarget[],
): ReturnType<NativeMediaIndexOps['rebuild']> {
	try {
		return await ops.rebuild(targets);
	} catch (error) {
		// the store's own typed refusal (the media volume is not there) names the cause: keep it
		if (isDedaloError(error) && error.spec.category === 'unavailable') throw error;
		throw new DedaloError('media.operation_failed', {
			cause: error,
			coordinates: { operation: 'rebuild_media_index', targets: targets.length },
		});
	}
}

/**
 * RDA-523: a rebuild from an unknown domain has no targets, so it would clear every marker,
 * answer OK, and stamp the store as the publication databases' truth — which the copy round
 * then follows onto every publication host. Refused while the store holds markers; an
 * installation that never configured diffusion rebuilds its empty store.
 */
async function refuseUnknownDomainRebuild(): Promise<void> {
	const state = await diffusionDomainState();
	if (state === 'resolved') return;
	if (await markerStoreHoldsPublications()) throw unknownDomainError(state);
}

/**
 * PHP dd_diffusion_api::rebuild_media_index — resolve EVERY sql/socrata
 * publication target of the diffusion map and regenerate the
 * .publication/pub marker store from them through the NATIVE store (S2-31; a
 * full resync; idempotent — markers derive from the published rows). The
 * global-admin gate lives in the dispatch caller (PHP checks it in the API
 * method; TS keeps permission checks at the dispatch boundary).
 *
 * FAILURE IS A THROW (envelope v2): `media.operation_failed` carries the
 * operator sentence as its public message, and the original exception rides as
 * `cause` — a raw exception string never reaches a wire field again.
 */
export async function rebuildMediaIndex(): Promise<RebuildMediaIndexReport> {
	const { getAllMediaIndexTargets } = await import('./diffusion_map.ts');
	await refuseUnknownDomainRebuild();
	let targets: MediaIndexTarget[];
	try {
		targets = await getAllMediaIndexTargets();
	} catch (error) {
		throw new DedaloError('media.operation_failed', {
			cause: error,
			coordinates: { operation: 'rebuild_media_index.resolve_targets' },
		});
	}

	if (nativeMediaIndexOps === null) {
		// DEC-19: sql targets exist but the native marker store is not
		// registered — the published surface can rot silently. Loud, and a
		// refusal: an "empty engine response" reported as success is how the
		// marker store rots unnoticed.
		if (targets.length > 0) {
			console.error(
				`[media_index] DEC-19: ${targets.length} sql publication target(s) exist but no native media-index is registered — the .publication/ marker store is NOT being maintained. Fix the boot registration (src/server.ts).`,
			);
		}
		throw new DedaloError('media.operation_failed', {
			publicMessage: 'Error. Empty engine response',
			coordinates: { operation: 'rebuild_media_index', targets: targets.length },
		});
	}

	const native = await runNativeRebuild(nativeMediaIndexOps, targets);
	const errors = native.errors ?? [];
	if (native.ok !== true) {
		// The store's own sentence is engine-authored (never caller data), so it
		// is the one worth showing the operator; the per-target findings go to
		// the log, which is the only place that keeps them all.
		if (errors.length > 0) {
			console.error('[media_index] rebuild reported errors:', errors);
		}
		throw new DedaloError('media.operation_failed', {
			publicMessage: native.message,
			coordinates: { operation: 'rebuild_media_index', targets: targets.length },
		});
	}
	return { msg: native.message, errors, markers: native.markers, targets: targets.length };
}

export const __test = { ADDRESSLESS_ROW_REASON, DIRECTORY_FSYNC_FAILED, LINK_LEADS_OUT };
