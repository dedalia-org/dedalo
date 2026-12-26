/**
 * DIFFUSION RUNNER — the publication job entrypoint, EXECUTED (GATE-41).
 *
 * `src/diffusion/runner.ts` is the process the scheduler spawns per claimed job
 * and the code that runs the destructive half of publication (removeRecords).
 * Until this gate it was loaded by NO test: `diffusion_actions.test.ts` spawns
 * it through the scheduler in `stub_run` mode (runStubJob — no plan, no
 * writes), and `diffusion_compile_degrade_native` reads the file and makes
 * five `toContain` string assertions on call expressions. A mutation that gate
 * cannot see, by construction: pass the FULL record list to `removeRecords`
 * and every string still matches — this gate is what turns that red.
 *
 * WHAT IT DRIVES. The exported `runJob(jobId, epoch)` IN-PROCESS on the suite
 * database, through the real queue: enqueue → claim (the scheduler's own
 * transition) → runJob → read the job row + the published output back. The
 * situation is the zzdif generic domain (test/helpers/zzdif_diffusion_domain.ts)
 * — its markdown FILE element `zzdif80` for every branch (plan → resolve →
 * writeRows → removeRecords → dd1758 log → progress → checkpoint → close / fail /
 * cancel), and its SQL element `zzdif42` for the one thing only a table can show.
 * `runJob` cannot be handed a plan: it compiles its own from
 * `DEDALO_DIFFUSION_DOMAIN`, which this gate points at the fixture's domain for the
 * duration of the run (readEnv is live, virtual_tree resolves by term).
 *
 * THE SQL LEG (PUB-05, audit 2026-09-26). Until the suite owned a MariaDB target this
 * leg could not exist, and the header said so. It does now: `beforeAll` acquires the
 * zzdif situation's databases on the lane's suite server (`requireSuiteMariadb` — a
 * throw, never a skip), and `runJob` publishes zzdif42 into the plan's OWN database
 * `zzdif_publication_db` through the real mariadb_sql writer session. The destructive
 * half is observed on a real table: a planted row for the dd64/no record is DELETED by
 * the run's removeRecords, and the publishable rows are exactly what it wrote. Every
 * table the run names in its result is dropped in afterAll.
 *
 * LEGS (each mutation-verified against runner.ts — see the row in
 * engineering/TRIPWIRES.md):
 *   completed — state, ok:true result, tables, checkpoint {cursor,
 *               run_started_at, processed}, totals.counter, one dd1758
 *               'published' row per PUBLISHABLE primary, one `.md` per
 *               publishable id, and a PLANTED stale file for the dd64/no record
 *               is UNLINKED by removeRecords (the destructive half, observed);
 *   failed    — the broken element (unknown parser fn) → 'failed', ok:false,
 *               the typed compile code, the msg prefix;
 *   cancelled — cancel requested before the run → 'cancelled' + the pinned msg;
 *   no-op     — a queued (unclaimed) job and an unknown id are left untouched;
 *   W7 review 2 #1 — (sql) a runner-decided unpublish row whose record is then
 *               PUBLISHED AGAIN by the element is superseded in the run's own
 *               unit; the retry queue never removes the republished record.
 *   RCX-065   — (sql) an unpublish whose media markers the store refuses to
 *               withdraw: the rows leave the table, but the run names the debt in
 *               its errors and ledgers ONE dd1758 unpublish_pending row — the
 *               runner's call site of removeOrLedgerDebt, gated by its outcome;
 *   RCY-244   — (sql) a unit that fails AFTER its removal: at its tail (the
 *               checkpoint) it still COMMITS the removal's dd1758 row (pending
 *               debt / 'unpublished') under the lock, written once; at its own
 *               ledger write the fenced replay writes it; the run fails;
 *               and an aborted unit (savepoint undo lost) never COMMITs: it throws
 *               and the replay writes the debt;
 *   TARGET LEDGER — (sql) a tail failing after writeRows still commits the
 *               'published' rows + the supersede; a later delete removes the record;
 *   RCX-057   — a stored stub_run driven with testProcess=false fails
 *               internal.invariant (the runner's assertRunnableStub call site);
 *   DIFF-Q6   — a job queued (and claimed) BEFORE its element was added to
 *               tool_diffusion EXCLUDE_DIFFUSION_ELEMENTS is refused at
 *               execution: 'failed' + diffusion.element_excluded (a malformed
 *               list: tool.config_invalid), and NOTHING written — no
 *               checkpoint, run ledger, dd1758 row or file, and the planted
 *               stale file survives (removeRecords never ran). A list naming
 *               another element still completes; the stub branch is guarded
 *               too; a resumed attempt (sweeper requeue → reclaim) is checked
 *               again.
 *
 *   SEC7-051  — the owner is judged AT EXECUTION (RDA-922): an admin demoted, deactivated
 *               or without the section's grant since the enqueue → 'failed' +
 *               perm.denied, nothing published; a live admin's bypass job completes.
 *
 * WRITES: job rows in the per-run scratch jobs table, dd1758 rows in the
 * scratch activity table (both preload seams), files under a MARKED scratch
 * media root, the sql run's tables on the suite MariaDB — all swept in afterAll;
 * the situation's residue is asserted 0.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as postgres from '../../src/core/db/postgres.ts';
import { runDetachedFromTransaction, sql } from '../../src/core/db/postgres.ts';
import * as bridge from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import {
	activityTable,
	DECIDED_BY_RUNNER,
	DIFFUSION_ACTION,
	latestDiffusionActivityRowId,
	logDiffusionActivity,
	REPUBLISHED_REASON,
	registerNativeDiffusionSqlDelete,
	resetNativeDiffusionSqlDeleteForTests,
	type SettleProbes,
	settlePendingRowForTests,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import { getSectionDiffusionTargets } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import { MD_ZIP_NAME } from '../../src/core/diffusion_bridge/published_files.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { EXCLUSION_KEY, EXCLUSION_TOOL } from '../../src/diffusion/api/excluded_elements.ts';
import * as pendingRetry from '../../src/diffusion/jobs/pending_retry.ts';
import * as queue from '../../src/diffusion/jobs/queue.ts';
import {
	checkpointJob,
	claimNextQueuedJob,
	type DiffusionJobRow,
	deleteJobsForTests,
	enqueueDiffusionJob,
	getJobById,
	listActiveJobs,
	requestCancel,
	requeueTerminalJob,
	sweepStaleJobs,
} from '../../src/diffusion/jobs/queue.ts';
import { readRunLedger } from '../../src/diffusion/jobs/run_ledger.ts';
import { persistedErrorLines } from '../../src/diffusion/jobs/run_report.ts';
import {
	pauseScheduler,
	resumeScheduler,
	schedulerTick,
} from '../../src/diffusion/jobs/scheduler.ts';
import { bumpOntologyRevision, getCompiledPlan } from '../../src/diffusion/plan/cache.ts';
import { planFingerprint } from '../../src/diffusion/plan/fingerprint.ts';
import * as selection from '../../src/diffusion/resolve/selection.ts';
import { replayTargetLedgers, runJob } from '../../src/diffusion/runner.ts';
import * as targetDb from '../../src/diffusion/targets/mariadb/db.ts';
import { closeAllTargetPools, getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { executeSqlDeleteTargets } from '../../src/diffusion/targets/mariadb/delete_record.ts';
import * as mediaIndex from '../../src/diffusion/targets/mediastore/media_index.ts';
import * as writerFiles from '../../src/diffusion/writers/files.ts';
import * as writerRegistry from '../../src/diffusion/writers/registry.ts';
import {
	ACL_ADMIN_PROFILE_ID,
	ACL_ADMIN_USER_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { ensureDiffusionScratchTables } from '../helpers/diffusion_scratch_tables.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';
import { databasesOf, requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { withScratchToolConfig } from '../helpers/tool_config_fixture.ts';
import {
	dropZzdifDomain,
	ensureZzdifDomain,
	ZZDIF_BROKEN_ELEMENT,
	ZZDIF_DOMAIN_NAME,
	ZZDIF_ELEMENT,
	ZZDIF_EXTRA_PUBLISHABLE_IDS,
	ZZDIF_FILE_ELEMENT,
	ZZDIF_FILE_FORMAT,
	ZZDIF_FILE_SERVICE_NAME,
	ZZDIF_FILE_TABLE_NAME,
	ZZDIF_PUBLISHABLE_ID,
	ZZDIF_SECTION,
	ZZDIF_SITUATION,
	ZZDIF_UNPUBLISHABLE_ID,
} from '../helpers/zzdif_diffusion_domain.ts';

/** The sql element's own database (its `database` node) and primary table. */
const SQL_DATABASE = 'zzdif_publication_db';
const SQL_PRIMARY_TABLE = 'zzdif_primary';
/** Every table an sql run named in its result — dropped in teardown. */
const sqlTablesCreated = new Set<string>();

/** Records per batch, read at each run's start. */
const BATCH_KEY = 'DEDALO_DIFFUSION_BATCH_RECORDS';

/** The superuser: unscoped selection, and a real owner for the dd1758 actor. */
const OWNER = -1;
/** The runner's cancellation line (runner.ts CANCELLED_MSG — the client renders it). */
const CANCELLED_MSG = 'Process cancelled by user';

const PUBLISHABLE_IDS = [ZZDIF_PUBLISHABLE_ID, ...ZZDIF_EXTRA_PUBLISHABLE_IDS].sort();

let filesRoot: string;
const savedEnv: Record<string, string | undefined> = {};
const createdJobIds: string[] = [];

function setEnv(key: string, value: string): void {
	savedEnv[key] = process.env[key];
	process.env[key] = value;
}
function restoreEnv(): void {
	for (const [key, value] of Object.entries(savedEnv)) {
		// assigning undefined would leave the string 'undefined' in process.env
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/** The run directory: `<root>/<format>/<service_name>/` (writers/files.ts). */
function outputDir(): string {
	return join(filesRoot, ZZDIF_FILE_FORMAT, ZZDIF_FILE_SERVICE_NAME);
}

/** Per-record file — the delete-side grammar `<section_tipo>_<section_id>.md`. */
function recordFile(sectionId: number): string {
	return join(outputDir(), `${ZZDIF_SECTION}_${sectionId}.md`);
}

/** section_ids that currently have a published `.md` in the run directory. */
function publishedIds(): number[] {
	if (!existsSync(outputDir())) return [];
	const pattern = new RegExp(`^${ZZDIF_SECTION}_(\\d+)\\.md$`);
	return readdirSync(outputDir())
		.map((name) => pattern.exec(name)?.[1])
		.filter((id): id is string => id !== undefined)
		.map(Number)
		.sort();
}

/** dd1758 'published' (action 1) rows for the primary section, by target id. */
async function publishedActivityIds(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT (relation->'dd1763'->0->>'section_id')::int AS id
		 FROM "${activityTable()}"
		 WHERE section_tipo = 'dd1758'
		   AND relation->'dd1763'->0->>'section_tipo' = $1
		   AND relation->'dd1767'->0->>'diffusion_action' = '1'`,
		[ZZDIF_SECTION],
	)) as { id: number }[];
	return rows.map((row) => row.id).sort();
}

/** Enqueue one job for `elementTipo` and CLAIM it the way the scheduler does. */
async function enqueueAndClaim(
	elementTipo: string,
	options: Record<string, unknown> = {},
	type: string = ZZDIF_FILE_FORMAT,
	ownerUserId: number = OWNER,
): Promise<DiffusionJobRow> {
	const { job, attached } = await enqueueDiffusionJob({
		ownerUserId,
		clientProcessId: `process_diffusion_${ownerUserId}_${elementTipo}_${ZZDIF_SECTION}`,
		spec: {
			diffusion_element_tipo: elementTipo,
			section_tipo: ZZDIF_SECTION,
			type,
			sqo: { section_tipo: ZZDIF_SECTION },
			estimated_total: PUBLISHABLE_IDS.length + 1,
			options,
		},
	});
	createdJobIds.push(job.job_id);
	if (attached) throw new Error(`attached to a pre-existing active run for ${elementTipo}`);
	const claimed = await claimNextQueuedJob('diffusion_runner_native');
	if (claimed === null || claimed.job_id !== job.job_id) {
		throw new Error(
			`claimed ${claimed?.job_id ?? 'nothing'} instead of the job just enqueued (${job.job_id}) — a stale queued row survived the purge`,
		);
	}
	expect(claimed.state).toBe('running');
	return claimed;
}

/**
 * The file-level teardown, TOTAL: every step runs even when an earlier one
 * throws, and the failures are rethrown together at the end. Before
 * 2026-09-24 the raw activity DELETE ran first and unguarded; when it threw
 * (42P01 — the scratch table not yet built) the scheduler stayed paused, the
 * two env keys stayed repointed and the zzdif domain stayed in dd_ontology
 * for the rest of the process — diffusion_seed_compiles_native then judged
 * zzdif's elements as SHIPPED ontology and went red, blaming the wrong thing.
 * Safe on a PARTIAL setup: bun runs afterAll even when the file's beforeAll
 * threw (measured on bun 1.4.2), so every step below tolerates the state it
 * undoes never having been set up.
 */
async function teardown(): Promise<void> {
	const failures: unknown[] = [];
	const step = async (run: () => unknown | Promise<unknown>): Promise<void> => {
		try {
			await run();
		} catch (error) {
			failures.push(error);
		}
	};
	await step(() => deleteJobsForTests(createdJobIds));
	await step(async () => {
		const pool = getTargetPool(SQL_DATABASE);
		for (const table of sqlTablesCreated)
			await pool.unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
	});
	await step(() => closeAllTargetPools());
	await step(() =>
		sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		),
	);
	await step(() => restoreEnv());
	await step(() => bumpOntologyRevision());
	await step(() => resumeScheduler());
	await step(() => {
		if (filesRoot !== undefined) rmSync(filesRoot, { recursive: true, force: true });
	});
	await step(async () => {
		const residue = await dropZzdifDomain();
		if (residue !== 0) throw new Error(`zzdif situation residue after drop: ${residue} rows`);
	});
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) {
		throw new AggregateError(
			failures,
			`diffusion_runner_native teardown: ${failures.length} steps failed`,
		);
	}
}

beforeAll(async () => {
	// The sql leg publishes into the zzdif situation's own database on THIS lane's
	// suite MariaDB — acquired first, or the file throws (never a skip).
	await requireSuiteMariadb(import.meta.path, databasesOf(ZZDIF_SITUATION));
	// The raw activity SQL below needs the scratch tables to EXIST — build them
	// here, never inherit them from an earlier file's engine call.
	await ensureDiffusionScratchTables();
	// No scheduler tick may claim our queued job between enqueue and claim.
	pauseScheduler();
	await ensureZzdifDomain();
	filesRoot = scratchMediaRoot('dedalo_diffusion_runner_');
	setEnv('DEDALO_DIFFUSION_FILES_ROOT', filesRoot);
	// runJob compiles its plan from the CONFIGURED domain; point it at the fixture.
	setEnv('DEDALO_DIFFUSION_DOMAIN', ZZDIF_DOMAIN_NAME);
	bumpOntologyRevision(); // a plan cached under another domain must not serve
	// A queued row left behind by an earlier file would be claimed before ours.
	const stale = (await listActiveJobs()).filter((row) => row.state === 'queued');
	await deleteJobsForTests(stale.map((row) => row.job_id));
	await sql.unsafe(
		`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
		   AND relation->'dd1763'->0->>'section_tipo' = $1`,
		[ZZDIF_SECTION],
	);
}, 120_000); // a cold suite MariaDB lane installs and starts a server

// A beforeAll that throws midway still reaches this (see teardown's note).
afterAll(teardown);

describe('runJob — the real publication pipeline on the file element', () => {
	let job: DiffusionJobRow;
	let finished: DiffusionJobRow;

	beforeAll(async () => {
		// A STALE publication of the record that is dd64/no today — what a real
		// site holds after an editor withdraws a record. The run must unlink it.
		mkdirSync(outputDir(), { recursive: true });
		writeFileSync(
			recordFile(ZZDIF_UNPUBLISHABLE_ID),
			`# stale publication of ${ZZDIF_UNPUBLISHABLE_ID} — must be removed by the run\n`,
		);
		job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		await runJob(job.job_id, job.attempt);
		const row = await getJobById(job.job_id);
		if (row === null) throw new Error('job row vanished during the run');
		finished = row;
	}, 120_000);

	test('the job finishes completed with a success record naming the published table', () => {
		expect(finished.state).toBe('completed');
		expect(finished.result?.ok).toBe(true);
		expect(finished.result?.msg).toBe('OK. Request done');
		const tables = finished.result?.tables as { table_name: string; records_affected: number }[];
		const table = tables.find((entry) => entry.table_name === ZZDIF_FILE_TABLE_NAME);
		// 4 files written + 1 stale file unlinked (markdown counters)
		expect(table?.records_affected).toBe(PUBLISHABLE_IDS.length + 1);
		expect(finished.result?.errors).toEqual([]);
	});

	test('the output holds EXACTLY the publishable primaries — the stale dd64/no file is UNLINKED', () => {
		// The destructive half, observed. A runner that passed the whole batch to
		// removeRecords (the mutation the string gate could not see) unlinks every
		// file it just wrote; one that skipped removeRecords leaves the planted
		// stale file on the "site".
		expect(publishedIds()).toEqual(PUBLISHABLE_IDS);
		expect(existsSync(recordFile(ZZDIF_UNPUBLISHABLE_ID))).toBe(false);
	});

	test('progress + checkpoint are the resume contract: cursor, run_started_at, processed', () => {
		// processed counts PRIMARY records seen (publish AND unpublish): 5.
		const seen = PUBLISHABLE_IDS.length + 1;
		expect(finished.totals.counter).toBe(seen);
		expect(finished.checkpoint.processed).toBe(seen);
		// no portal hop on this element → the run never leaves the selection phase
		expect(finished.totals.phase).toBe('selection');
		expect(finished.totals.linked_counter).toBe(0);
		// keyset cursor = the last primary id of the (single) batch
		expect(Number(finished.checkpoint.cursor)).toBe(Math.max(...PUBLISHABLE_IDS));
		const runStartedAt = Number(finished.checkpoint.run_started_at);
		expect(runStartedAt).toBeGreaterThan(1_700_000_000);
		expect(runStartedAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
	});

	test('one dd1758 published row per PUBLISHABLE primary — none for the unpublishable one', async () => {
		expect(await publishedActivityIds()).toEqual(PUBLISHABLE_IDS);
	});
});

describe('runJob — the sql element publishes into its OWN table on the suite MariaDB', () => {
	/** DISTINCT section_ids currently in the primary table. */
	async function tableIds(): Promise<number[]> {
		const rows = (await getTargetPool(SQL_DATABASE).unsafe(
			`SELECT DISTINCT section_id FROM \`${SQL_PRIMARY_TABLE}\` ORDER BY section_id`,
			[],
		)) as { section_id: number | string }[];
		return rows.map((row) => Number(row.section_id)).sort();
	}
	async function runSql(): Promise<DiffusionJobRow> {
		const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
		await runJob(job.job_id, job.attempt);
		const finished = await getJobById(job.job_id);
		if (finished === null) throw new Error('job row vanished during the run');
		for (const table of (finished.result?.tables ?? []) as { table_name: string }[])
			sqlTablesCreated.add(table.table_name);
		return finished;
	}

	test('a run writes EXACTLY the publishable primaries, and a planted row for the dd64/no record is DELETED by the next run', async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await pool.unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
		// The file leg's dd1758 rows are not this leg's: count only what the sql runs log.
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);

		const first = await runSql();
		expect(first.state).toBe('completed');
		expect(first.result?.ok).toBe(true);
		expect(first.result?.errors).toEqual([]);
		const tables = first.result?.tables as { table_name: string; records_affected: number }[];
		expect(tables.map((entry) => entry.table_name)).toContain(SQL_PRIMARY_TABLE);
		expect(await tableIds()).toEqual(PUBLISHABLE_IDS);

		// What a live site holds after an editor withdraws a record: its row is still
		// in the public table. The run must remove it — and only it.
		const [lang] = (await pool.unsafe(
			`SELECT lang FROM \`${SQL_PRIMARY_TABLE}\` WHERE section_id = ? LIMIT 1`,
			[ZZDIF_PUBLISHABLE_ID],
		)) as { lang: string }[];
		await pool.unsafe(`INSERT INTO \`${SQL_PRIMARY_TABLE}\` (section_id, lang) VALUES (?, ?)`, [
			ZZDIF_UNPUBLISHABLE_ID,
			lang?.lang ?? 'lg-spa',
		]);
		expect(await tableIds()).toEqual([...PUBLISHABLE_IDS, ZZDIF_UNPUBLISHABLE_ID].sort());

		const second = await runSql();
		expect(second.state).toBe('completed');
		expect(second.result?.errors).toEqual([]);
		expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
		expect(await publishedActivityIds()).toEqual([...PUBLISHABLE_IDS, ...PUBLISHABLE_IDS].sort());
	}, 120_000);

	test('SEC7-062: records the archive no longer answers for under the lock are not published, and are not recorded as published', async () => {
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await getTargetPool(SQL_DATABASE).unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
		await sweepZzdifLedger();
		// what archivedSectionIds answers for a section that names no table (its own gate:
		// diffusion_int4_row_ids_native)
		const none = spyOn(selection, 'archivedSectionIds').mockImplementation(async () => new Set());
		try {
			expect((await runSql()).state).toBe('completed');
			expect(none).toHaveBeenCalled();
		} finally {
			none.mockRestore();
		}
		const refused = { ledger: await publishedActivityIds(), table: await tableIds() };
		// the control: the same run with the archive's own answer publishes them
		expect((await runSql()).state).toBe('completed');
		const published = { ledger: await publishedActivityIds(), table: await tableIds() };
		expect([refused, published]).toEqual([
			{ ledger: [], table: [] },
			{ ledger: PUBLISHABLE_IDS, table: PUBLISHABLE_IDS },
		]);
	}, 120_000);

	/**
	 * One sql run, batches of ONE record, to its end with every marker write refused;
	 * answers the `errors` of the job row. 'cancelled' and 'failed' end AFTER a committed batch.
	 */
	async function runWithRefusedMarkers(
		refusal: Error,
		ending: 'completed' | 'cancelled' | 'failed',
		crowd: string[] = [],
	): Promise<string[]> {
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await getTargetPool(SQL_DATABASE).unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
		const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
		const originalCheckpoint = queue.checkpointJob;
		const batchSize = process.env[BATCH_KEY];
		process.env[BATCH_KEY] = '1';
		let committed = 0;
		const spies = [
			spyOn(mediaIndex, 'applyTableState').mockImplementation(async () => {
				throw refusal;
			}),
			spyOn(queue, 'checkpointJob').mockImplementation(async (...args) => {
				if (ending === 'failed' && committed === 1) throw new Error('injected: the unit dies');
				await originalCheckpoint(...args);
				committed++;
				if (ending === 'cancelled') await requestCancel(job.client_process_id, OWNER);
			}),
			// lines the run reports before any batch: enough of them to fill the job row
			spyOn(pendingRetry, 'retryPendingUnpublishOpportunistically').mockImplementation(
				async () => ({ log: [], errors: crowd }) as never,
			),
		];
		try {
			await runJob(job.job_id, job.attempt);
		} finally {
			for (const spy of spies) spy.mockRestore();
			if (batchSize === undefined) Reflect.deleteProperty(process.env, BATCH_KEY);
			else process.env[BATCH_KEY] = batchSize;
		}
		const run = (await getJobById(job.job_id)) as DiffusionJobRow;
		expect(run.state).toBe(ending);
		expect(Number(run.checkpoint.batch_seq)).toBeGreaterThan(0); // FLOOR: a batch committed
		const published = await tableIds(); // what the line says: the records ARE published
		if (ending === 'completed') expect(published).toEqual(PUBLISHABLE_IDS);
		else expect(published.length).toBeGreaterThan(0);
		expect(run.result?.errors).toBeArray();
		return run.result?.errors as string[];
	}
	const markersOf = (errors: string[]): string[] =>
		errors.filter((line) => line.includes('media markers could not be written'));

	for (const ending of ['completed', 'cancelled', 'failed'] as const) {
		test(`a publication whose media markers were NOT written says so when the run ends ${ending}, however many other errors it has`, async () => {
			const crowd = Array.from({ length: 60 }, (_, n) => `injected run error ${n}`);
			const errors = await runWithRefusedMarkers(
				new Error('injected: marker store refused'),
				ending,
				crowd,
			);
			expect(errors).toHaveLength(50); // the cap of a job row …
			expect(markersOf(errors).length).toBeGreaterThan(0); // … and the debt is inside it
			expect(markersOf(errors)[0]).toContain('Rebuild media index');
		}, 120_000);
	}

	test('a marker store that was only BUSY is no run error: dbs/ was written, the next reconcile opens the media', async () => {
		expect(
			markersOf(await runWithRefusedMarkers(new DedaloError('diffusion.target_busy'), 'completed'))
				.length,
		).toBe(0);
		// control: the same run with a refusal nothing heals does report
		expect(
			markersOf(await runWithRefusedMarkers(new Error('injected: EIO'), 'completed')).length,
		).toBe(2); // one line per table: the element's own and the linked one
	}, 120_000);

	test('run report: a resumed run that never opens its writer still tells what its committed batches reported', async () => {
		const REPORTED = ['zz run line', 'zz_table: media markers could not be written'];
		// the target cannot be opened; the publication guard refuses the element
		for (const excluded of [[], [ZZDIF_ELEMENT]]) {
			const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
			await checkpointJob(
				{ job_id: job.job_id, attempt: job.attempt },
				{
					v: 2,
					cursor: 0,
					run_started_at: 1,
					batch_seq: 1,
					plan: await planFingerprint(await getCompiledPlan(ZZDIF_ELEMENT)),
					errors: REPORTED.slice(0, 1),
					writer: { tables: [], errors: REPORTED.slice(1) },
				},
			);
			const unreachable = spyOn(targetDb, 'probeTargetDatabase').mockImplementation(async () => {
				throw new Error('injected: target unreachable');
			});
			try {
				await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: excluded }, () =>
					runJob(job.job_id, job.attempt),
				);
			} finally {
				unreachable.mockRestore();
			}
			const run = (await getJobById(job.job_id)) as DiffusionJobRow;
			expect(run.state).toBe('failed');
			expect((run.result?.error as { code: string }).code === 'diffusion.element_excluded').toBe(
				excluded.length > 0,
			);
			expect(run.result?.errors).toEqual(REPORTED);
		}
	}, 120_000);

	test('run report: a FIRST run whose writer does not open tells the debt the retry reported', async () => {
		const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
		const spies = [
			spyOn(pendingRetry, 'retryPendingUnpublishOpportunistically').mockImplementation(
				async () => ({ log: [], errors: ['zz still owed'] }) as never,
			),
			spyOn(targetDb, 'probeTargetDatabase').mockImplementation(async () => {
				throw new Error('injected: target unreachable');
			}),
		];
		try {
			await runJob(job.job_id, job.attempt);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		const run = (await getJobById(job.job_id)) as DiffusionJobRow;
		expect(run.state).toBe('failed');
		expect(run.result?.errors).toContain('zz still owed');
	}, 120_000);

	test('run report: a RESTARTED run that cannot reopen its writer tells nothing of the batches it was to repeat', async () => {
		const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
		await checkpointJob(
			{ job_id: job.job_id, attempt: job.attempt },
			{ v: 2, cursor: 0, run_started_at: 1, batch_seq: 1, errors: ['zz stale line'] },
		);
		let opens = 0;
		const writer = spyOn(writerRegistry, 'getDiffusionWriter').mockImplementation(
			() =>
				({
					open: async () => {
						opens++;
						if (opens > 1) throw new Error('injected: the reopen fails');
						return { continuity: 'restart_required', abort: async () => undefined };
					},
				}) as never,
		);
		try {
			await runJob(job.job_id, job.attempt);
		} finally {
			writer.mockRestore();
		}
		const run = (await getJobById(job.job_id)) as DiffusionJobRow;
		expect(opens).toBe(2); // FLOOR: the restart was taken
		expect(run.state).toBe('failed');
		expect(run.result?.errors).toBeArray();
		expect(run.result?.errors).not.toContain('zz stale line');
	}, 120_000);

	test('run report: a re-queued run whose runner cannot be STARTED tells what its committed batches reported', async () => {
		const job = await enqueueAndClaim(ZZDIF_ELEMENT, {}, 'sql');
		const lease = { job_id: job.job_id, attempt: job.attempt };
		await checkpointJob(lease, { v: 2, batch_seq: 1, errors: ['zz run line'] });
		await queue.finishJob(
			lease,
			'failed',
			queue.failedJobResult(new Error('injected'), 'injected'),
		);
		expect(await requeueTerminalJob(job.job_id)).not.toBeNull();
		const spawn = spyOn(Bun, 'spawn').mockImplementation((() => {
			throw new Error('injected: no interpreter');
		}) as never);
		let run = (await getJobById(job.job_id)) as DiffusionJobRow;
		resumeScheduler();
		try {
			await schedulerTick();
			for (let n = 0; n < 200 && run.state !== 'failed'; n++) {
				await Bun.sleep(25); // the failure is recorded un-awaited by the tick
				run = (await getJobById(job.job_id)) as DiffusionJobRow;
			}
		} finally {
			pauseScheduler();
			spawn.mockRestore();
		}
		expect(run.state).toBe('failed');
		expect((run.result?.error as { code: string }).code).toBe('diffusion.runner_spawn_failed');
		expect(run.result?.errors).toEqual(['zz run line']);
	}, 120_000);

	test('run report: the run and its writer share the cap, neither can crowd the other out', () => {
		const many = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name} ${i}`);
		const shares = (run: number, writer: number): [number, number] => {
			const kept = persistedErrorLines(many('run', run), many('writer', writer));
			return [
				kept.filter((line) => line.startsWith('run ')).length,
				kept.filter((line) => line.startsWith('writer ')).length,
			];
		};
		expect(shares(60, 60)).toEqual([25, 25]);
		expect(shares(0, 60)).toEqual([0, 50]);
		expect(shares(10, 60)).toEqual([10, 40]);
		expect(shares(60, 2)).toEqual([48, 2]);
		expect(persistedErrorLines(['a'], ['a', 'b'])).toEqual(['a', 'b']);
	});

	test('RCX-065: an unpublish whose media markers are NOT withdrawn → the RUN reports it AND ledgers durable pending debt', async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);
		expect((await runSql()).state).toBe('completed');
		await pool.unsafe(`INSERT INTO \`${SQL_PRIMARY_TABLE}\` (section_id, lang) VALUES (?, ?)`, [
			ZZDIF_UNPUBLISHABLE_ID,
			'lg-spa',
		]);
		// The fault: the marker store refuses the WITHDRAWAL only (publishing still marks).
		const original = mediaIndex.applyTableState;
		const refuse = spyOn(mediaIndex, 'applyTableState').mockImplementation(
			async (database, table, sectionTipo, published, unpublished) => {
				if (unpublished.length > 0) throw new Error('injected: marker store refused');
				return original(database, table, sectionTipo, published, unpublished);
			},
		);
		let run: DiffusionJobRow;
		try {
			run = await runSql();
		} finally {
			refuse.mockRestore();
		}
		// the rows left the table (the DELETE ran) …
		expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
		// … but the run does not call it done: an error line names the debt …
		const errors = (run.result?.errors ?? []) as string[];
		expect(errors.some((line) => String(line).includes('ledgered pending'))).toBe(true);
		// … and exactly one dd1758 unpublish_pending row is owed for the record.
		const owed = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${activityTable()}"
			 WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1
			   AND (relation->'dd1763'->0->>'section_id')::int = $2
			   AND (relation->'dd1767'->0->>'diffusion_action')::int = $3`,
			[ZZDIF_SECTION, ZZDIF_UNPUBLISHABLE_ID, DIFFUSION_ACTION.unpublishPending],
		)) as { n: number }[];
		expect(owed[0]?.n).toBe(1);
	}, 120_000);

	/**
	 * RCY-244 residue: the removal's dd1758 rows are written INSIDE the fenced
	 * unit, the removal itself commits on the target apart from it. A unit that
	 * throws AFTER the removal rolled the rows back while the removal stood, and
	 * the run ended 'failed' (terminal, never resumed) with no row left: the debt
	 * (and the 'unpublished' fact) vanished. Now:
	 * - a TAIL failure (here: the checkpoint) rolls back to a savepoint and the
	 *   unit COMMITS the removal's rows under the target lock — written ONCE, by
	 *   the unit, no replay (a replay after the lock is released can be ordered
	 *   after a republish of the record);
	 * - a unit that cannot commit its rows (here: the ledger write itself fails)
	 *   gets them written by the fenced REPLAY.
	 */
	for (const leg of [
		{ name: 'the PENDING debt (markers refused)', refuseMarkers: true, at: 'tail' },
		{ name: "the CONFIRMED removal's 'unpublished' row", refuseMarkers: false, at: 'tail' },
		{ name: 'the PENDING debt, by the REPLAY', refuseMarkers: true, at: 'ledger' },
	] as const) {
		test(`RCY-244: a unit that fails at its ${leg.at} after its removal still leaves ${leg.name}`, async () => {
			const pool = getTargetPool(SQL_DATABASE);
			sqlTablesCreated.add(SQL_PRIMARY_TABLE);
			await sql.unsafe(
				`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
				   AND relation->'dd1763'->0->>'section_tipo' = $1`,
				[ZZDIF_SECTION],
			);
			expect((await runSql()).state).toBe('completed');
			await pool.unsafe(`INSERT INTO \`${SQL_PRIMARY_TABLE}\` (section_id, lang) VALUES (?, ?)`, [
				ZZDIF_UNPUBLISHABLE_ID,
				'lg-spa',
			]);
			// 'unpublished' is recorded only for a record this element had published.
			await logDiffusionActivity({
				sectionTipo: ZZDIF_SECTION,
				sectionId: ZZDIF_UNPUBLISHABLE_ID,
				elementTipo: ZZDIF_ELEMENT,
				action: DIFFUSION_ACTION.published,
				userId: OWNER,
			});
			const originalCheckpoint = queue.checkpointJob;
			const originalLedger = bridge.ledgerConfirmedWithdrawals;
			const original = mediaIndex.applyTableState;
			const refuse = spyOn(mediaIndex, 'applyTableState').mockImplementation(
				async (database, table, sectionTipo, published, unpublished) => {
					if (leg.refuseMarkers && unpublished.length > 0)
						throw new Error('injected: marker store refused');
					return original(database, table, sectionTipo, published, unpublished);
				},
			);
			// The fault AFTER the removal: the unit's checkpoint (its tail) throws, or
			// the unit's own ledger write does (only the replay's goes through).
			const checkpoint = spyOn(queue, 'checkpointJob').mockImplementation(async (...args) => {
				if (leg.at === 'tail') throw new Error('injected: the unit dies after the removal');
				return originalCheckpoint(...args);
			});
			let ledgerWrites = 0;
			const ledger = spyOn(bridge, 'ledgerConfirmedWithdrawals').mockImplementation(
				async (entry) => {
					ledgerWrites++;
					if (leg.at === 'ledger' && ledgerWrites === 1)
						throw new Error('injected: the unit cannot write its removal ledger');
					return originalLedger(entry);
				},
			);
			let run: DiffusionJobRow;
			try {
				run = await runSql();
			} finally {
				refuse.mockRestore();
				checkpoint.mockRestore();
				ledger.mockRestore();
			}
			expect(run.state).toBe('failed');
			// the debt of a batch the target took is reported though its unit failed
			if (leg.refuseMarkers) expect(String(run.result?.errors)).toContain('ledgered pending');
			// tail: the unit itself committed the rows (no replay); ledger: the replay wrote them.
			expect(ledgerWrites).toBe(leg.at === 'tail' ? 1 : 2);
			// The removal stood (the DELETE committed on the target) …
			expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
			// … and so does the row that records it.
			const action = leg.refuseMarkers
				? DIFFUSION_ACTION.unpublishPending
				: DIFFUSION_ACTION.unpublished;
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${activityTable()}"
				 WHERE section_tipo = 'dd1758'
				   AND relation->'dd1763'->0->>'section_tipo' = $1
				   AND (relation->'dd1763'->0->>'section_id')::int = $2
				   AND (relation->'dd1767'->0->>'diffusion_action')::int = $3`,
				[ZZDIF_SECTION, ZZDIF_UNPUBLISHABLE_ID, action],
			)) as { n: number }[];
			expect(rows[0]?.n).toBe(1);
		}, 120_000);
	}

	test('RCY-244, review: a savepoint undo that silently failed leaves an ABORTED unit — it must not COMMIT (a silent ROLLBACK losing the debt): the unit throws and the replay writes the debt', async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);
		expect((await runSql()).state).toBe('completed');
		await pool.unsafe(`INSERT INTO \`${SQL_PRIMARY_TABLE}\` (section_id, lang) VALUES (?, ?)`, [
			ZZDIF_UNPUBLISHABLE_ID,
			'lg-spa',
		]);
		const original = mediaIndex.applyTableState;
		const refuse = spyOn(mediaIndex, 'applyTableState').mockImplementation(
			async (database, table, sectionTipo, published, unpublished) => {
				if (unpublished.length > 0) throw new Error('injected: marker store refused');
				return original(database, table, sectionTipo, published, unpublished);
			},
		);
		// The tail fails IN SQL (the transaction is now aborted) …
		const checkpoint = spyOn(queue, 'checkpointJob').mockImplementation(async () => {
			await sql.unsafe('SELECT 1 / 0', []);
		});
		// … and the tail's savepoint undo is lost (emulated: no SAVEPOINT, no undo).
		const realSavepoint = postgres.withSavepoint;
		let savepoints = 0;
		const savepoint = spyOn(postgres, 'withSavepoint').mockImplementation((async (
			work: () => Promise<unknown>,
		) => (++savepoints === 1 ? work() : realSavepoint(work))) as never);
		let run: DiffusionJobRow;
		try {
			run = await runSql();
		} finally {
			refuse.mockRestore();
			checkpoint.mockRestore();
			savepoint.mockRestore();
		}
		expect(run.state).toBe('failed');
		expect(savepoints).toBeGreaterThan(1); // the health probe ran
		const owed = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${activityTable()}"
			 WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1
			   AND (relation->'dd1763'->0->>'section_id')::int = $2
			   AND (relation->'dd1767'->0->>'diffusion_action')::int = $3`,
			[ZZDIF_SECTION, ZZDIF_UNPUBLISHABLE_ID, DIFFUSION_ACTION.unpublishPending],
		)) as { n: number }[];
		expect(owed[0]?.n).toBe(1);
	}, 120_000);

	// W7 review 2 #1: a republish settles the runner debt it outran.
	/** Every ZZDIF dd1758 row out (W7 review 3 #5): a leg starts from its own rows only. */
	async function sweepZzdifLedger(): Promise<void> {
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);
	}

	/** One ledger row as the settle door reads it (ZZDIF_ELEMENT's dd1766 halves). */
	function pendingOf(rowId: number, decidedBy: string | null) {
		return {
			section_id: rowId,
			target_section: ZZDIF_SECTION,
			target_id: String(ZZDIF_PUBLISHABLE_ID),
			element_section: ZZDIF_ELEMENT.replace(/[0-9]+$/, '0'),
			element_id: ZZDIF_ELEMENT.replace(/^[a-z]+/, ''),
			decided_by: decidedBy,
		};
	}

	/** The hostile verdict: the record reads deleted ('absent') at every probe. */
	const ABSENT: SettleProbes['verdicts'] = async (_sectionTipo, ids) =>
		new Map(ids.map((id) => [id, 'absent' as const]));

	async function owedRow(
		rowId: number,
	): Promise<{ action: number; stamp: Record<string, unknown> }> {
		const rows = (await sql.unsafe(
			`SELECT (relation->'dd1767'->0->>'diffusion_action')::int AS action,
			        COALESCE(misc->'dd1758_retry', '{}'::jsonb) AS stamp
			 FROM "${activityTable()}" WHERE section_tipo = 'dd1758' AND section_id = $1`,
			[rowId],
		)) as { action: number; stamp: Record<string, unknown> }[];
		if (rows[0] === undefined) throw new Error(`dd1758 row ${rowId} vanished`);
		return rows[0];
	}

	test('W7 review 2 #1: runner row → republish → retry: the record stays public, the row is superseded', async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		const tableHas = async (id: number): Promise<boolean> =>
			(
				(await pool.unsafe(`SELECT 1 FROM \`${SQL_PRIMARY_TABLE}\` WHERE section_id = ? LIMIT 1`, [
					id,
				])) as unknown[]
			).length > 0;
		await sweepZzdifLedger();
		// The debt a run decided for this record (a plan override / failed gate);
		// the record is publishable again and the next run of the element writes it.
		const rowId = await logDiffusionActivity({
			sectionTipo: ZZDIF_SECTION,
			sectionId: ZZDIF_PUBLISHABLE_ID,
			elementTipo: ZZDIF_ELEMENT,
			action: DIFFUSION_ACTION.unpublishPending,
			userId: OWNER,
			decidedBy: DECIDED_BY_RUNNER,
		});
		// A record-level row (no element) is NOT this run's to settle.
		const recordLevel = await logDiffusionActivity({
			sectionTipo: ZZDIF_SECTION,
			sectionId: ZZDIF_PUBLISHABLE_ID,
			elementTipo: null,
			action: DIFFUSION_ACTION.unpublishPending,
			userId: OWNER,
			decidedBy: DECIDED_BY_RUNNER,
		});
		try {
			expect((await runSql()).state).toBe('completed');
			expect(await tableHas(ZZDIF_PUBLISHABLE_ID)).toBe(true);
			const settled = await owedRow(rowId);
			expect(settled.action).toBe(DIFFUSION_ACTION.unpublishPending);
			expect(settled.stamp.superseded).toBe(REPUBLISHED_REASON);
			expect((await owedRow(recordLevel)).stamp.superseded).toBeUndefined();
			// The record-level row is not the subject here: out of the queue first.
			await sql.unsafe(
				`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758' AND section_id = $1`,
				[recordLevel],
			);

			// The settle door on THIS row only (W7 review 3 #5 — never the whole queue), with
			// the most hostile verdict: the locked re-check reads the row superseded and
			// removes nothing.
			registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);
			expect(
				await settlePendingRowForTests(pendingOf(rowId, DECIDED_BY_RUNNER), {
					verdicts: ABSENT,
					targets: getSectionDiffusionTargets,
				}),
			).toBe(true);
			expect(await tableHas(ZZDIF_PUBLISHABLE_ID), 'the retry removed a republished record').toBe(
				true,
			);
			expect((await owedRow(rowId)).stamp.superseded).toBe(REPUBLISHED_REASON);
		} finally {
			resetNativeDiffusionSqlDeleteForTests();
			await sql.unsafe(
				`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758' AND section_id IN ($1, $2)`,
				[rowId, recordLevel],
			);
		}
	}, 120_000);

	test("W7 review 3 #1: a delete intent committed WHILE the unit writes is not the run's to settle — it stays owed and its settle removes the record", async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		const tableHas = async (id: number): Promise<boolean> =>
			(
				(await pool.unsafe(`SELECT 1 FROM \`${SQL_PRIMARY_TABLE}\` WHERE section_id = ? LIMIT 1`, [
					id,
				])) as unknown[]
			).length > 0;
		await sweepZzdifLedger();
		// The race: the unit has found the record present (archivedSectionIds) and is
		// writing it; a user deletes the record and the delete door's transaction
		// commits its intent row on its OWN connection — before the unit's tail.
		let intent: number | null = null;
		const original = mediaIndex.applyTableState;
		const deleteMidUnit = spyOn(mediaIndex, 'applyTableState').mockImplementation(
			async (database, table, sectionTipo, published, unpublished) => {
				if (intent === null && published.map(String).includes(String(ZZDIF_PUBLISHABLE_ID))) {
					intent = await runDetachedFromTransaction(() =>
						logDiffusionActivity({
							sectionTipo: ZZDIF_SECTION,
							sectionId: ZZDIF_PUBLISHABLE_ID,
							elementTipo: ZZDIF_ELEMENT,
							action: DIFFUSION_ACTION.unpublishPending,
							userId: OWNER,
						}),
					);
				}
				return original(database, table, sectionTipo, published, unpublished);
			},
		);
		try {
			let run: DiffusionJobRow;
			try {
				run = await runSql();
			} finally {
				deleteMidUnit.mockRestore();
			}
			expect(run.state).toBe('completed');
			if (intent === null)
				throw new Error('the unit never published the record — no race was played');
			const intentRow: number = intent;
			expect(await tableHas(ZZDIF_PUBLISHABLE_ID)).toBe(true);
			// The run settles only its OWN debt: the intent is still owed …
			const owed = await owedRow(intentRow);
			expect(owed.action).toBe(DIFFUSION_ACTION.unpublishPending);
			expect(owed.stamp.superseded, 'the run superseded a delete it never decided').toBeUndefined();
			// … so its settle (the record reads deleted) removes the public row.
			registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);
			expect(
				await settlePendingRowForTests(pendingOf(intentRow, null), {
					verdicts: ABSENT,
					targets: getSectionDiffusionTargets,
				}),
			).toBe(true);
			expect(await tableHas(ZZDIF_PUBLISHABLE_ID), 'a deleted record stayed public').toBe(false);
			expect((await owedRow(intentRow)).action).toBe(DIFFUSION_ACTION.unpublished);
		} finally {
			resetNativeDiffusionSqlDeleteForTests();
			await sweepZzdifLedger();
			// The record is not really deleted (the verdict was played): publish it back.
			await runSql().catch(() => undefined);
			await sweepZzdifLedger();
		}
	}, 120_000);

	test("the TARGET LEDGER, review: a unit that cannot COMMIT after writeRows (its own supersede fails) replays its 'published' rows and the supersede in a fenced unit of their own", async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		await pool.unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
		await sweepZzdifLedger();
		const owedId = await logDiffusionActivity({
			sectionTipo: ZZDIF_SECTION,
			sectionId: ZZDIF_PUBLISHABLE_ID,
			elementTipo: ZZDIF_ELEMENT,
			action: DIFFUSION_ACTION.unpublishPending,
			userId: OWNER,
			decidedBy: DECIDED_BY_RUNNER,
		});
		const original = bridge.supersedeOwedUnpublishesOnPublish;
		let calls = 0;
		const supersede = spyOn(bridge, 'supersedeOwedUnpublishesOnPublish').mockImplementation(
			async (...args) => {
				calls++;
				if (calls === 1) throw new Error('injected: the unit cannot write its publication ledger');
				return original(...args);
			},
		);
		try {
			let run: DiffusionJobRow;
			try {
				run = await runSql();
			} finally {
				supersede.mockRestore();
			}
			expect(run.state).toBe('failed');
			expect(calls, 'the publication ledger was never replayed').toBeGreaterThan(1);
			expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
			expect(await publishedActivityIds()).toEqual(PUBLISHABLE_IDS);
			expect((await owedRow(owedId)).stamp.superseded).toBe(REPUBLISHED_REASON);
		} finally {
			await sweepZzdifLedger();
			await runSql().catch(() => undefined);
			await sweepZzdifLedger();
		}
	}, 120_000);

	test('the TARGET LEDGER, review: a replayed publication ledgers only the records still present (one deleted since was handled by its delete door)', async () => {
		await sweepZzdifLedger();
		const fence = async (work: () => Promise<void>) => {
			await work();
			return { acquired: true };
		};
		const ledger = {
			kind: 'publication' as const,
			sectionTipo: ZZDIF_SECTION,
			elementTipo: ZZDIF_ELEMENT,
			userId: OWNER,
			published: [...PUBLISHABLE_IDS],
			logged: true,
			supersede: true,
			debtUpTo: 0,
		};
		try {
			const [gone, ...kept] = PUBLISHABLE_IDS;
			await replayTargetLedgers([ledger], fence, async () => new Set(kept.map(String)));
			expect(await publishedActivityIds()).toEqual(kept);
			expect(gone).toBeDefined();
		} finally {
			await sweepZzdifLedger();
		}
	}, 60_000);

	test('the TARGET LEDGER, review round 2 #2: a replay supersedes only the debt that existed when the unit wrote — never one ledgered in the gap before the replay', async () => {
		await sweepZzdifLedger();
		const owed = async () =>
			logDiffusionActivity({
				sectionTipo: ZZDIF_SECTION,
				sectionId: ZZDIF_PUBLISHABLE_ID,
				elementTipo: ZZDIF_ELEMENT,
				action: DIFFUSION_ACTION.unpublishPending,
				userId: OWNER,
				decidedBy: DECIDED_BY_RUNNER,
			});
		const fence = async (work: () => Promise<void>) => {
			await work();
			return { acquired: true };
		};
		try {
			const outran = await owed();
			const debtUpTo = await latestDiffusionActivityRowId();
			// Another job's unpublish of the same record, in the gap between the
			// failed unit's rollback and its replay.
			const fresh = await owed();
			await replayTargetLedgers(
				[
					{
						kind: 'publication',
						sectionTipo: ZZDIF_SECTION,
						elementTipo: ZZDIF_ELEMENT,
						userId: OWNER,
						published: [ZZDIF_PUBLISHABLE_ID],
						logged: true,
						debtUpTo,
						supersede: true,
					},
				],
				fence,
				async (_tipo, ids) => new Set(ids.map(String)),
			);
			expect((await owedRow(outran)).stamp.superseded).toBe(REPUBLISHED_REASON);
			expect(
				(await owedRow(fresh)).stamp.superseded,
				'the replay settled a debt written after its publication',
			).toBeUndefined();
		} finally {
			await sweepZzdifLedger();
		}
	}, 60_000);

	test("the TARGET LEDGER, review round 2 F5: a BOUNDED supersede settles the runner's debt only — a delete door's dead-generation row commits outside the target lock, so no row-id bound covers it", async () => {
		await sweepZzdifLedger();
		try {
			const dead = await logDiffusionActivity({
				sectionTipo: ZZDIF_SECTION,
				sectionId: ZZDIF_PUBLISHABLE_ID,
				elementTipo: ZZDIF_ELEMENT,
				action: DIFFUSION_ACTION.unpublishPending,
				userId: OWNER,
				epoch: 3,
			});
			const bound = await latestDiffusionActivityRowId();
			const settle = (upTo?: number) =>
				bridge.supersedeOwedUnpublishesOnPublish(
					ZZDIF_SECTION,
					[ZZDIF_PUBLISHABLE_ID],
					ZZDIF_ELEMENT,
					async () => 7,
					upTo,
				);
			expect(await settle(bound)).toBe(0);
			expect((await owedRow(dead)).stamp.superseded).toBeUndefined();
			// Control: the in-unit (unbounded) supersede does settle it.
			expect(await settle()).toBe(1);
			expect((await owedRow(dead)).stamp.superseded).toBe(REPUBLISHED_REASON);
		} finally {
			await sweepZzdifLedger();
		}
	}, 60_000);

	/**
	 * Review round 2 #3: a write that THROWS may stand in part — here the MariaDB
	 * COMMIT went through and its answer was lost. The ledger follows what the
	 * target HOLDS (WriterSession.holds), asked after the throw: committed → the
	 * 'published' rows are replayed; not committed → nothing. A held row NEVER settles
	 * debt (review round 2 F1): the target may hold an EARLIER run's row there (the
	 * 'stale' leg — published before, then the debt, then a write that never
	 * committed), and settling would keep that stale row public with nothing owed.
	 */
	for (const leg of [
		{ name: 'the COMMIT went through, its answer lost', commits: true, stale: false },
		{ name: 'the write failed before its COMMIT', commits: false, stale: false },
		{ name: 'the write failed before its COMMIT over a STALE row', commits: false, stale: true },
	]) {
		test(`the TARGET LEDGER, review round 2 #3: a write that throws (${leg.name}) ledgers exactly what the target holds`, async () => {
			const pool = getTargetPool(SQL_DATABASE);
			sqlTablesCreated.add(SQL_PRIMARY_TABLE);
			await pool.unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
			await sweepZzdifLedger();
			if (leg.stale) {
				expect((await runSql()).state).toBe('completed'); // an EARLIER run's rows
				await sweepZzdifLedger();
			}
			const owedId = await logDiffusionActivity({
				sectionTipo: ZZDIF_SECTION,
				sectionId: ZZDIF_PUBLISHABLE_ID,
				elementTipo: ZZDIF_ELEMENT,
				action: DIFFUSION_ACTION.unpublishPending,
				userId: OWNER,
				decidedBy: DECIDED_BY_RUNNER,
			});
			const original = targetDb.getTargetPool;
			const lossy = spyOn(targetDb, 'getTargetPool').mockImplementation((database) => {
				const real = original(database);
				return new Proxy(real, {
					get(target, key) {
						if (key === 'begin') {
							return async (work: (transaction: unknown) => Promise<unknown>) => {
								if (leg.commits) await target.begin(work as never);
								throw new Error('injected: the COMMIT answer was lost');
							};
						}
						const value = Reflect.get(target, key);
						return typeof value === 'function' ? value.bind(target) : value;
					},
				});
			});
			try {
				let run: DiffusionJobRow;
				try {
					run = await runSql();
				} finally {
					lossy.mockRestore();
				}
				expect(run.state).toBe('failed');
				// What the target holds is ledgered 'published' — and no debt is settled.
				const held = leg.commits || leg.stale;
				if (held) expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
				expect(await publishedActivityIds()).toEqual(held ? PUBLISHABLE_IDS : []);
				expect(
					(await owedRow(owedId)).stamp.superseded,
					'a debt was settled by a failed write (the target may hold an earlier run there)',
				).toBeUndefined();
			} finally {
				await sweepZzdifLedger();
				await runSql().catch(() => undefined);
				await sweepZzdifLedger();
			}
		}, 120_000);
	}

	test("the TARGET LEDGER follows the target (owner 2026-12-13): a unit whose tail fails AFTER writeRows still commits the 'published' rows and the supersede of what it published — and a later delete removes the record", async () => {
		const pool = getTargetPool(SQL_DATABASE);
		sqlTablesCreated.add(SQL_PRIMARY_TABLE);
		const tableHas = async (id: number): Promise<boolean> =>
			(
				(await pool.unsafe(`SELECT 1 FROM \`${SQL_PRIMARY_TABLE}\` WHERE section_id = ? LIMIT 1`, [
					id,
				])) as unknown[]
			).length > 0;
		await pool.unsafe(`DROP TABLE IF EXISTS \`${SQL_PRIMARY_TABLE}\``, []);
		await sweepZzdifLedger();
		// A debt an earlier run decided for the record, which this run publishes again.
		const owedId = await logDiffusionActivity({
			sectionTipo: ZZDIF_SECTION,
			sectionId: ZZDIF_PUBLISHABLE_ID,
			elementTipo: ZZDIF_ELEMENT,
			action: DIFFUSION_ACTION.unpublishPending,
			userId: OWNER,
			decidedBy: DECIDED_BY_RUNNER,
		});
		const checkpoint = spyOn(queue, 'checkpointJob').mockImplementation(async () => {
			throw new Error('injected: the unit dies after the publication');
		});
		let intent: number | null = null;
		try {
			let run: DiffusionJobRow;
			try {
				run = await runSql();
			} finally {
				checkpoint.mockRestore();
			}
			expect(run.state).toBe('failed');
			// The rows stand on the public table (writeRows committed on MariaDB) …
			expect(await tableIds()).toEqual(PUBLISHABLE_IDS);
			// … and so does their ledger: one 'published' row each …
			expect(await publishedActivityIds()).toEqual(PUBLISHABLE_IDS);
			// … and the debt the publication outran is settled.
			expect((await owedRow(owedId)).stamp.superseded).toBe(REPUBLISHED_REASON);

			// The record is deleted later: its intent's settle removes the public row
			// (targets come from the ontology map, not from 'published' rows — this half
			// pins that the failed run left nothing that blocks the withdrawal).
			intent = await logDiffusionActivity({
				sectionTipo: ZZDIF_SECTION,
				sectionId: ZZDIF_PUBLISHABLE_ID,
				elementTipo: ZZDIF_ELEMENT,
				action: DIFFUSION_ACTION.unpublishPending,
				userId: OWNER,
			});
			registerNativeDiffusionSqlDelete(executeSqlDeleteTargets);
			expect(
				await settlePendingRowForTests(pendingOf(intent, null), {
					verdicts: ABSENT,
					targets: getSectionDiffusionTargets,
				}),
			).toBe(true);
			expect(await tableHas(ZZDIF_PUBLISHABLE_ID), 'a deleted record stayed public').toBe(false);
			expect((await owedRow(intent)).action).toBe(DIFFUSION_ACTION.unpublished);
		} finally {
			resetNativeDiffusionSqlDeleteForTests();
			await sweepZzdifLedger();
			// The record is not really deleted (the verdict was played): publish it back.
			await runSql().catch(() => undefined);
			await sweepZzdifLedger();
		}
	}, 120_000);
});

describe('runJob — failure is a typed FAILURE RECORD on the job row', () => {
	test('the broken element (unknown parser fn) fails the job with the compile code and msg prefix', async () => {
		const job = await enqueueAndClaim(ZZDIF_BROKEN_ELEMENT);
		await runJob(job.job_id, job.attempt);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('failed');
		expect(finished?.result?.ok).toBe(false);
		const error = finished?.result?.error as { code: string };
		expect(error.code).toBe('diffusion.plan_compile_failed');
		expect(String(finished?.result?.msg)).toStartWith('Error. Diffusion run failed: ');
		expect(finished?.totals.msg).toBe(String(finished?.result?.msg));
	}, 120_000);
});

describe('runJob — cancellation and idempotent restarts', () => {
	test('a cancel requested before the first batch ends the run cancelled with the pinned msg', async () => {
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		const { cancelled } = await requestCancel(job.client_process_id, OWNER);
		expect(cancelled).toBe(true);
		await runJob(job.job_id, job.attempt);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('cancelled');
		expect(finished?.result?.ok).toBe(false);
		expect((finished?.result?.error as { code: string }).code).toBe('diffusion.cancelled');
		expect(finished?.result?.msg).toBe(CANCELLED_MSG);
		expect(finished?.result?.errors).toEqual([]); // present: there were none
	}, 120_000);

	test('a LEGACY checkpoint (no `v:2`) RESTARTS the run from zero: every publishable id, run_started_at kept (DIFF-1)', async () => {
		// The pre-ledger resume contract was the cursor alone: a checkpoint
		// {cursor, run_started_at, processed} resumed AFTER the cursor, and the
		// relation frontier + the run's artifact list — which lived only in the
		// dead runner's memory — were lost (DIFF-1, audit 2026-09-26). A checkpoint
		// without the run ledger (`v:2`) cannot say what the run already published,
		// so it is honoured as a TIMESTAMP only: the run restarts from zero, keeps
		// the first attempt's `run_started_at`, and republishes everything.
		rmSync(outputDir(), { recursive: true, force: true });
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		const firstAttemptStartedAt = 1_800_000_000; // a pinned past instant
		await checkpointJob(
			{ job_id: job.job_id, attempt: job.attempt },
			{
				cursor: ZZDIF_UNPUBLISHABLE_ID,
				run_started_at: firstAttemptStartedAt,
				processed: 2,
			},
		);
		await runJob(job.job_id, job.attempt);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('completed');
		expect(publishedIds()).toEqual(PUBLISHABLE_IDS);
		expect(await publishedActivityIds()).toEqual(PUBLISHABLE_IDS);
		// every primary seen by the restarted run (publish AND unpublish)
		expect(finished?.totals.counter).toBe(PUBLISHABLE_IDS.length + 1);
		expect(Number(finished?.checkpoint.run_started_at)).toBe(firstAttemptStartedAt);
	}, 120_000);

	test('a job that is not running (queued, never claimed) is left untouched', async () => {
		const { job } = await enqueueDiffusionJob({
			ownerUserId: OWNER,
			clientProcessId: `process_diffusion_${OWNER}_${ZZDIF_FILE_ELEMENT}_${ZZDIF_SECTION}`,
			spec: {
				diffusion_element_tipo: ZZDIF_FILE_ELEMENT,
				section_tipo: ZZDIF_SECTION,
				type: ZZDIF_FILE_FORMAT,
				sqo: { section_tipo: ZZDIF_SECTION },
				estimated_total: 0,
				options: {},
			},
		});
		createdJobIds.push(job.job_id);
		expect(job.state).toBe('queued');
		await runJob(job.job_id, job.attempt);
		const after = await getJobById(job.job_id);
		expect(after?.state).toBe('queued');
		expect(after?.result).toBeNull();
		await deleteJobsForTests([job.job_id]);
	});

	test('an unknown job id is a no-op, not a throw', async () => {
		await expect(runJob('00000000-0000-4000-8000-000000000000', 1)).resolves.toBeUndefined();
	});
});

describe('DIFF-Q6: a job queued before its element was excluded is refused at execution', () => {
	/** The guard's two refusals (excluded element / malformed list). */
	const EXCLUDED_CODE = 'diffusion.element_excluded';
	const CONFIG_FAULT = 'tool.config_invalid';

	/** Clean output + dd1758 rows, then plant a STALE file for the dd64/no record. */
	async function freshSite(): Promise<void> {
		rmSync(outputDir(), { recursive: true, force: true });
		await sql.unsafe(
			`DELETE FROM "${activityTable()}" WHERE section_tipo = 'dd1758'
			   AND relation->'dd1763'->0->>'section_tipo' = $1`,
			[ZZDIF_SECTION],
		);
		mkdirSync(outputDir(), { recursive: true });
		writeFileSync(
			recordFile(ZZDIF_UNPUBLISHABLE_ID),
			'# stale — a refused run must not touch it\n',
		);
	}

	async function ledgerEvents(jobId: string): Promise<number> {
		let count = 0;
		for await (const _event of readRunLedger(jobId)) count++;
		return count;
	}

	/** Refused, recorded lease-fenced, and NOTHING published or unpublished. */
	async function expectRefusedUntouched(claimed: DiffusionJobRow, code: string): Promise<void> {
		const finished = await getJobById(claimed.job_id);
		expect(finished?.state).toBe('failed');
		expect(finished?.finished_at).not.toBeNull();
		expect(finished?.result?.ok).toBe(false);
		expect((finished?.result?.error as { code: string }).code).toBe(code);
		// nothing written: no checkpoint, no run ledger, no dd1758, no files
		expect(finished?.checkpoint).toEqual(claimed.checkpoint);
		expect(finished?.totals.counter).toBe(claimed.totals.counter);
		expect(finished?.totals.phase).toBe(claimed.totals.phase);
		expect(await ledgerEvents(claimed.job_id)).toBe(0);
		expect(await publishedActivityIds()).toEqual([]);
		expect(publishedIds()).toEqual([ZZDIF_UNPUBLISHABLE_ID]);
		// nothing UNPUBLISHED either: removeRecords never ran
		expect(existsSync(recordFile(ZZDIF_UNPUBLISHABLE_ID))).toBe(true);
	}

	test('excluded after queueing → failed with diffusion.element_excluded, nothing written', async () => {
		await freshSite();
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: [ZZDIF_FILE_ELEMENT] }, () =>
			runJob(job.job_id, job.attempt),
		);
		await expectRefusedUntouched(job, EXCLUDED_CODE);
		const finished = await getJobById(job.job_id);
		expect(String(finished?.result?.msg)).toStartWith('Not run: ');
	}, 120_000);

	test('a MALFORMED list after queueing → failed with tool.config_invalid, nothing written', async () => {
		await freshSite();
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: ['oh 63'] }, () =>
			runJob(job.job_id, job.attempt),
		);
		await expectRefusedUntouched(job, CONFIG_FAULT);
		const finished = await getJobById(job.job_id);
		expect(String(finished?.result?.msg)).toContain('configuration is malformed');
	}, 120_000);

	test('a media volume gone before the close: failed, checkpoint and run ledger kept, and the requeued run consolidates', async () => {
		await freshSite();
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		// no stale record: a run that withdraws one takes the previous archive with it, rightly
		rmSync(recordFile(ZZDIF_UNPUBLISHABLE_ID));
		writeFileSync(join(outputDir(), MD_ZIP_NAME), 'previous');
		// the first step of every close is where the volume is asked for
		const gone = spyOn(writerFiles, 'sweepStaleTemps').mockImplementation(async () => {
			throw new DedaloError('media.not_configured');
		});
		try {
			await runJob(job.job_id, job.attempt);
		} finally {
			gone.mockRestore();
		}
		const failed = (await getJobById(job.job_id)) as DiffusionJobRow;
		expect(failed.state).toBe('failed');
		expect((failed.result?.error as { code: string }).code).toBe('media.not_configured');
		expect(failed.result?.errors).toEqual([]); // present and empty: nothing was reported
		expect(Number(failed.checkpoint.batch_seq)).toBeGreaterThan(0);
		expect(await ledgerEvents(job.job_id)).toBeGreaterThan(0);
		expect(readFileSync(join(outputDir(), MD_ZIP_NAME), 'latin1')).toBe('previous');
		expect(await requeueTerminalJob(job.job_id)).not.toBeNull();
		const again = (await claimNextQueuedJob('zz requeued')) as DiffusionJobRow;
		expect(again.job_id).toBe(job.job_id);
		await runJob(again.job_id, again.attempt);
		const finished = (await getJobById(job.job_id)) as DiffusionJobRow;
		expect(finished.state).toBe('completed');
		expect(readFileSync(join(outputDir(), MD_ZIP_NAME), 'latin1')).not.toBe('previous');
	}, 120_000);

	test('a list naming ANOTHER element does not refuse — the run completes (anti-over-refusal)', async () => {
		await freshSite();
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: [ZZDIF_ELEMENT] }, () =>
			runJob(job.job_id, job.attempt),
		);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('completed');
		expect(publishedIds()).toEqual(PUBLISHABLE_IDS);
		expect(existsSync(recordFile(ZZDIF_UNPUBLISHABLE_ID))).toBe(false);
	}, 120_000);

	test('the STUB branch is guarded too (stub_run) → refused, no stub progress or checkpoint', async () => {
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT, { stub_run: true });
		await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: [ZZDIF_FILE_ELEMENT] }, () =>
			runJob(job.job_id, job.attempt),
		);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('failed');
		expect((finished?.result?.error as { code: string }).code).toBe(EXCLUDED_CODE);
		expect(finished?.checkpoint).toEqual(job.checkpoint);
		expect(finished?.totals.counter).toBe(job.totals.counter);
	}, 120_000);

	test('RCX-057: a stored stub_run OUTSIDE a test process is refused BY THE RUNNER — failed, no stub progress', async () => {
		const job = await enqueueAndClaim(ZZDIF_FILE_ELEMENT, { stub_run: true });
		await runJob(job.job_id, job.attempt, false);
		const finished = await getJobById(job.job_id);
		expect(finished?.state).toBe('failed');
		expect((finished?.result?.error as { code: string }).code).toBe('internal.invariant');
		expect(finished?.checkpoint).toEqual(job.checkpoint);
		expect(finished?.totals.counter).toBe(job.totals.counter);
		// anti-over-refusal: the same stored spec in a test process runs the stub to completion
		const allowed = await enqueueAndClaim(ZZDIF_FILE_ELEMENT, { stub_run: true });
		await runJob(allowed.job_id, allowed.attempt, true);
		expect((await getJobById(allowed.job_id))?.state).toBe('completed');
	}, 120_000);

	test('a RESUMED attempt (sweeper requeue, reclaim) is checked again → refused at attempt 2', async () => {
		await freshSite();
		const first = await enqueueAndClaim(ZZDIF_FILE_ELEMENT);
		// The first attempt is lost (never ran); the sweeper re-queues it — no list yet.
		const swept = await sweepStaleJobs(0);
		expect(swept.requeued).toContain(first.job_id);
		const second = await claimNextQueuedJob('diffusion_runner_native');
		expect(second?.job_id).toBe(first.job_id);
		if (second === null) throw new Error('requeued job not reclaimed');
		expect(second.attempt).toBe(first.attempt + 1);
		await withScratchToolConfig(EXCLUSION_TOOL, { [EXCLUSION_KEY]: [ZZDIF_FILE_ELEMENT] }, () =>
			runJob(second.job_id, second.attempt),
		);
		await expectRefusedUntouched(second, EXCLUDED_CODE);
	}, 120_000);
});

describe('SEC7-051: the runner judges the job’s owner again when the job runs (RDA-922)', () => {
	/** The admin owner's one flag (a dd64 target: 1 = yes, 2 = no), as an editor would leave it. */
	async function setOwnerFlag(component: 'dd131' | 'dd244', target: 1 | 2): Promise<void> {
		await sql.unsafe(
			`UPDATE matrix_users
			 SET relation = jsonb_set(relation, ARRAY[$1::text, '0', 'section_id'], to_jsonb($2::int))
			 WHERE section_tipo = 'dd128' AND section_id = $3`,
			[component, target, ACL_ADMIN_USER_ID],
		);
		clearAclIdentityCaches();
	}
	/** The owner profile's level on the primary section. */
	async function setSectionGrant(value: 0 | 1): Promise<void> {
		const grant = [{ id: 90, tipo: ZZDIF_SECTION, section_tipo: ZZDIF_SECTION, value }];
		await sql.unsafe(
			`UPDATE matrix_profiles SET misc = jsonb_set(misc, '{dd774}', (
			   SELECT coalesce(jsonb_agg(entry), '[]'::jsonb) FROM jsonb_array_elements(misc->'dd774') entry
			   WHERE entry->>'section_tipo' <> $1) || $2::text::jsonb)
			 WHERE section_tipo = 'dd234' AND section_id = $3`,
			[ZZDIF_SECTION, JSON.stringify(grant), ACL_ADMIN_PROFILE_ID],
		);
		clearAclIdentityCaches();
	}
	const BYPASS = { skip_publication_state_check: true };
	/** Queue the admin's job, change the owner, run it. */
	async function runAfter(
		change: () => Promise<void>,
		options: Record<string, unknown>,
	): Promise<DiffusionJobRow | null> {
		rmSync(outputDir(), { recursive: true, force: true });
		const job = await enqueueAndClaim(
			ZZDIF_FILE_ELEMENT,
			options,
			ZZDIF_FILE_FORMAT,
			ACL_ADMIN_USER_ID,
		);
		await change();
		await runJob(job.job_id, job.attempt);
		return getJobById(job.job_id);
	}

	beforeAll(async () => {
		await installAclIdentityFixture();
		await setSectionGrant(1);
	});
	afterAll(removeAclIdentityFixture);

	test('CONTROL: a live global admin’s bypass job publishes the withheld record too', async () => {
		const finished = await runAfter(async () => {}, BYPASS);
		expect(finished?.state).toBe('completed');
		expect(publishedIds()).toEqual([...PUBLISHABLE_IDS, ZZDIF_UNPUBLISHABLE_ID].sort());
	}, 120_000);

	// ONE thing changes per leg, so each refusal is its own check's
	const LEGS: [string, Record<string, unknown>, (allowed: boolean) => Promise<void>][] = [
		['demoted, with the bypass,', BYPASS, (allowed) => setOwnerFlag('dd244', allowed ? 1 : 2)],
		['without the section’s grant', {}, (allowed) => setSectionGrant(allowed ? 1 : 0)],
		['deactivated', {}, (allowed) => setOwnerFlag('dd131', allowed ? 1 : 2)],
	];
	test.each(LEGS)(
		'an owner %s since the enqueue → failed perm.denied, nothing published',
		async (_name, options, setAllowed) => {
			try {
				const finished = await runAfter(() => setAllowed(false), options);
				expect(finished?.state).toBe('failed');
				expect((finished?.result?.error as { code: string }).code).toBe('perm.denied');
				expect(publishedIds()).toEqual([]);
			} finally {
				await setAllowed(true);
			}
		},
		120_000,
	);

	test('a demoted owner’s ORDINARY job still runs, and publishes only what is publishable', async () => {
		try {
			const finished = await runAfter(() => setOwnerFlag('dd244', 2), {});
			expect(finished?.state).toBe('completed');
			expect(publishedIds()).not.toContain(ZZDIF_UNPUBLISHABLE_ID);
		} finally {
			await setOwnerFlag('dd244', 1);
		}
	}, 120_000);
});
