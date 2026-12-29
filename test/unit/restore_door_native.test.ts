/**
 * restore_door_native — A RESTORE IS A PROCEDURE THE ENGINE OWNS (audit
 * 2026-08-26 S-7; the P0-13 residual).
 *
 * THE DEFECT THIS GATE EXISTS FOR. The only restore recipe was prose:
 * `pg_restore --clean`, no full read of the artifact, no stop-the-engine step,
 * no `--single-transaction`, no `--exit-on-error`, no exit-status check.
 * `pg_restore` continues past errors by default, so a run whose COPY of one
 * table failed left that table's OLD rows beside restored neighbours, and
 * nothing an operator could see distinguished it from a successful restore.
 * The audit said the recipe "cannot be gated as written" — true of prose, not
 * of a door. `src/core/area_maintenance/restore_door.ts` is the door; this
 * gate drives it against a REAL Postgres with REAL archive bytes.
 *
 * ── WHAT IS ASSERTED, on a scratch target `dedalo_rdoor<pid>` ─────────────
 *
 *  1. A TRUNCATED artifact (the real suite-database archive cut to 60% — a
 *     prefix, never an invention; `--list` passes it, only a full read fails
 *     it) is REFUSED `recovery.artifact_unusable` BEFORE ANY WRITE: no sidecar
 *     database was ever created, the target's content fingerprint is unchanged,
 *     the reconcile seam did not run, no journal was written.
 *  2. A FOREIGN BACKEND on the target (a psql holding `pg_sleep`) is REFUSED
 *     `recovery.writers_active` naming its pid — same four "nothing happened"
 *     assertions.
 *  3. A MID-RESTORE FAILURE (pg_restore is a wrapper that swaps the artifact
 *     for the truncated one after the verification passed, so the real binary
 *     fails inside the data blocks) leaves the target fingerprint-equal, leaves
 *     NO `_restoring_` database behind, does not run the seam, and reports
 *     `recovery.restore_failed`.
 *  4. A CLEAN artifact RESTORES: the target now holds the archive's rows (the
 *     suite database's own counts), the previous content survives under
 *     `<db>_pre_restore_<stamp>` with its OLD fingerprint, the seam ran exactly
 *     ONCE and AFTER the swap (it recorded the target's fingerprint at the
 *     moment it ran), maintenance mode was stamped in the (scratch) ts_state,
 *     and the journal names artifact, target, previous, reconcile verdicts.
 *  5. `dropPrevious` removes the parked database — only after the journal is
 *     written — and the (rewritten) journal says so.
 *  6. A SWAP FAILURE (the parked name `<db>_pre_restore_<stamp>` already
 *     exists, so the first RENAME fails with a real Postgres error) drops the
 *     sidecar, leaves the target fingerprint-equal, does not run the seam, and
 *     reports `recovery.restore_failed` saying the sidecar was dropped.
 *  7. THE DEFAULT PLAN RUNS in `restore` mode (no seam injected): the report's
 *     steps are POST_RESTORE_PLAN name for name with its apply flags, every
 *     step carries a registry report or an error CODE, and the registry's own
 *     run records show each name ran AFTER the door started — the production
 *     default (`runPostRestore`) is what the door wires, not a seam.
 *  8. A REHEARSAL (target != the configured database — the production
 *     `--database other` path) restores the rows but runs NO plan (an
 *     injected seam is never called, the registry's run records are
 *     byte-identical before and after) and NEVER stamps maintenance mode. This
 *     is the "live engine + wrong database" class: the plan runs through the
 *     pool, bound to the CONFIGURED database, and its apply steps would
 *     write to production while the stamp flipped the serving engine into
 *     maintenance mode.
 *  9. POST_RESTORE_PLAN is TOTAL over `REGISTERED_NAMES` and its apply set is
 *     exactly {counters_media, media_index, media_copy} — a new reconcile has to decide
 *     what a restore does with it, and widening the apply set is deliberate.
 * 10. `runPostRestore` RECORDS A THROWN STEP BY CODE AND CONTINUES: a plan
 *     step the registry does not know throws the registry's own
 *     `resource.not_found`; it lands in `failed` with its code, every later
 *     step still ran, and `held` is exactly the dry steps that reported drift.
 * 13. A FAILURE AFTER THE SWAP (the journal directory is unwritable) is
 *     `recovery.restored_report_incomplete` (CLI exit 3, never the
 *     "untouched" exit 1): the message says the target NOW holds the restored
 *     dump, names the parked previous copy — kept although `dropPrevious` was
 *     asked — and the maintenance stamp (RCY-322).
 * 14. THE SWAP HALF-WAY (OWNER 2026-12-13): the `adminStatement` seam fails
 *     the promoting RENAME and the rename BACK — the window no cluster state
 *     triggers deterministically. (a) `recovery.swap_incomplete`, CLI exit 4,
 *     the message names BOTH kept databases and never says "untouched"; the
 *     cluster agrees: no database holds the target name. (b) control: the
 *     rename back works → `recovery.restore_failed`, exit 1, the target back
 *     fingerprint-equal, the complete restore left in the sidecar.
 * 11. The plan's publication_apis step (phase 4) dials paired agents: the file arms a
 *     declared scratch publication-hosts store for its whole run (never the
 *     installation's registry/secrets), asserted here.
 *
 * ── HONEST LIMITS ───────────────────────────────────────────────────────────
 *
 *  - THE PRODUCTION WIRING IS SIMULATED. The registry's definitions run through
 *    the shared pool, bound to the SUITE database for the life of this process,
 *    while the door restores into a scratch database. Legs 3-7 therefore tell
 *    the door the scratch target IS the configured database
 *    (`configuredDatabase`), which is exactly the production case (the CLI
 *    restores `config.db.database`); the plan in leg 7 then runs against the
 *    suite database — the same content the archive holds — and what is proved
 *    is that the door wires the real plan and when. The plan's per-step
 *    behaviour (raise-only counters, pub/ derivation) is
 *    `reconcile_registry_native`'s and the owners' gates', not this file's.
 *  - "TARGET UNTOUCHED" is asserted as a CONTENT FINGERPRINT (every table's row
 *    count plus an md5 over dd_ontology's tipo/model pairs) and by the set of
 *    databases in the cluster — not a byte comparison of the data directory.
 *  - Nothing here stops a service: the door's contract is "zero foreign
 *    backends or refuse", and that is what leg 2 proves.
 *  - Needs a reachable Postgres with CREATEDB on the suite role, pg_dump and
 *    pg_restore. Without them the whole describe SKIPS at collection time
 *    (`describe.if`, loudly) — never an early `return` inside a test body.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failureExitStatus } from '../../scripts/lib/restore_report.ts';
import { config } from '../../src/config/config.ts';
import { privateDir } from '../../src/config/env.ts';
import {
	resolvePgDump,
	resolvePgRestore,
	verifyBackupArtifact,
} from '../../src/core/area_maintenance/backup.ts';
import {
	MAINTENANCE_STAYS_ON,
	type RestoreDoorReport,
	restoreDatabaseNames,
	restoredButIncomplete,
	runRestoreDoor,
} from '../../src/core/area_maintenance/restore_door.ts';
import {
	type DatabaseIdentity,
	freshSidecarFoldingProblem,
	readDatabaseIdentity,
} from '../../src/core/area_maintenance/restore_sidecar_identity.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { ACCENTED_CASE_FOLDS_SQL } from '../../src/core/install/database_encoding.ts';
import { provisionMediaTreeOrRefuse } from '../../src/core/install/media_tree.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	connArgs,
	type DbConnDescriptor,
	pgClientEnv,
	runPsql,
} from '../../src/core/install/pg_exec.ts';
import { publicationHostsBase } from '../../src/core/publication_host/registry.ts';
import {
	POST_RESTORE_PLAN,
	type PostRestoreReport,
	runPostRestore,
} from '../../src/core/reconcile/post_restore.ts';
import { lastReconcileRun, REGISTERED_NAMES } from '../../src/core/reconcile/registry.ts';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import { useScratchMediaCopyStores } from '../helpers/media_copy_mock_agent.ts';
import { escapeLikePattern } from '../helpers/regex_escape.ts';
import { pidIsAlive, sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

const SCRATCH_PREFIX = 'dedalo_rdoor';
const TARGET = `${SCRATCH_PREFIX}${process.pid}`;
/** A leg restores for real, up to 63 s on the GitHub runner; bare `bun test <file>` defaults to 5 s. */
const RESTORE_TIMEOUT_MS = 300_000;
/** The registry's run records, one string — "the plan did not run" is this being equal. */
function registryRecords(): string {
	return JSON.stringify(REGISTERED_NAMES.map((name) => lastReconcileRun(name)));
}
/** What may follow the pid: the door's two derived names. */
// The door's stamp is HHMMSS (6 digits); this gate's own nextStamp() minted 5 until
// 2026-11-30, and the sweep never matched those — two 25 GB orphan sidecars sat on the
// disk for two months. Both tails are swept; nextStamp() now mints the door's shape.
const DERIVED = /^_(?:restoring|pre_restore)_[0-9]{8}_[0-9]{5,6}$/;

const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};
const target: DbConnDescriptor = { ...admin, database: TARGET };
/** The planted 5-digit-stamp orphan and how many of it the sweep left (0 = swept). */
let plantedOrphan = '';
let plantedOrphanLeft = -1;

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_restore_door_'));
const CLEAN = join(scratch, 'clean.custom.backup');
const TRUNCATED = join(scratch, 'truncated.custom.backup');
const SMALL = join(scratch, 'small.custom.backup');
const JOURNAL_DIR = join(scratch, 'restores');

/** Tables over this size keep their definition and lose their rows in SMALL. */
const SMALL_TABLE_BYTES = 16 * 1024 * 1024;
/** Their names, filled by buildArchive. dd_ontology always keeps its rows: legs count them. */
let emptiedInSmall: string[] = [];

/** One client command on the suite database; its stdout, or a thrown reason. */
function client(command: string[]): string {
	const run = Bun.spawnSync([...command, config.db.database], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: pgClientEnv(admin),
	});
	const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
	if (run.exitCode !== 0) throw new Error(`${command[0]} failed: ${text(run.stderr)}`);
	return text(run.stdout).trim();
}

/**
 * Two real custom-format archives of the suite database (a read). CLEAN is the WHOLE
 * database: legs 1 to 4 read, cut and restore it. SMALL has every object and leaves out the
 * rows of the big tables: the later legs judge what the door does around a restore (the
 * swap, the journal, the plan), and each full one costs about 30 s on a GitHub runner.
 */
function buildArchive(): string {
	try {
		const dump = [resolvePgDump(), ...connArgs(admin), '-F', 'c', '-b', '-f'];
		client([...dump, CLEAN]);
		emptiedInSmall = client([
			resolvePgBinary('psql'),
			...connArgs(admin),
			'-tAc',
			`SELECT relname FROM pg_stat_user_tables WHERE schemaname = 'public' AND relname <> 'dd_ontology' AND pg_total_relation_size(relid) > ${SMALL_TABLE_BYTES} ORDER BY relname`,
		])
			.split('\n')
			.filter((name) => name !== '');
		client([
			...dump,
			SMALL,
			...emptiedInSmall.map((name) => `--exclude-table-data=public.${name}`),
		]);
	} catch (error) {
		return String(error);
	}
	const bytes = readFileSync(CLEAN);
	if (bytes.length < 256 * 1024)
		return `archive is only ${bytes.length} bytes (bun run test:db:setup)`;
	writeFileSync(TRUNCATED, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
	return '';
}

const pgRestoreBin = resolvePgRestore();
const archiveNote = pgRestoreBin === null ? 'no pg_restore on this host' : buildArchive();
const READY = archiveNote === '';
if (!READY) console.warn(`[restore_door] SKIPPED (not passed): ${archiveNote}`);

/**
 * Every row count plus an ontology digest — "the target is untouched" in one string.
 * EXACT counts (count(*) per table): n_live_tup is a statistics ESTIMATE that
 * autovacuum/ANALYZE rewrites at will on a freshly restored database, so an
 * untouched target could read as touched (and a touched one as untouched).
 */
async function fingerprint(database: string): Promise<string> {
	const run = await runPsql(
		admin,
		[
			'-tAc',
			`SELECT string_agg(relname || ':' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, relname), false, true, '')))[1]::text, ',' ORDER BY relname) FROM pg_stat_user_tables`,
			'-tAc',
			"SELECT coalesce(md5(string_agg(tipo || '/' || coalesce(model, ''), ',' ORDER BY tipo)), 'no-ontology') FROM dd_ontology",
			'-v',
			'ON_ERROR_STOP=1',
		],
		{ database },
	);
	// A missing dd_ontology (the sentinel-only target) is a fingerprint too.
	return run.exitCode === 0 ? run.stdout : `tables-only:${await tableList(database)}`;
}

async function tableList(database: string): Promise<string> {
	const run = await runPsql(
		admin,
		['-tAc', "SELECT string_agg(relname, ',' ORDER BY relname) FROM pg_stat_user_tables"],
		{ database },
	);
	return run.stdout;
}

async function scalar(database: string, query: string): Promise<string> {
	const run = await runPsql(admin, ['-tAc', query, '-v', 'ON_ERROR_STOP=1'], { database });
	if (run.exitCode !== 0) throw new Error(`${query}: ${run.stderr}`);
	return run.stdout.trim();
}

async function databasesLike(prefix: string): Promise<string[]> {
	const out = await scalar(
		'postgres',
		`SELECT coalesce(string_agg(datname, ',' ORDER BY datname), '') FROM pg_database WHERE datname LIKE '${escapeLikePattern(prefix)}%'`,
	);
	return out === '' ? [] : out.split(',');
}

/** The seam recorder: how often, and what the target looked like when it ran. */
function recorder(): { calls: string[]; run: () => Promise<PostRestoreReport> } {
	const calls: string[] = [];
	return {
		calls,
		run: async () => {
			calls.push(await fingerprint(TARGET));
			return { steps: [], held: [], failed: [], deferred: [] };
		},
	};
}

async function refusal(promise: Promise<unknown>): Promise<DedaloError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof DedaloError) return error;
		throw error;
	}
	throw new Error('the door did not refuse');
}

let stampCounter = 0;
/** Distinct, identifier-safe stamps per run (a real run uses the clock). */
function nextStamp(): string {
	stampCounter += 1;
	return `20260903_${String(1000000 + stampCounter).slice(1)}`;
}

// The whole plan runs publication_apis (phase 4, dry) and media_copy (phase 5, APPLY),
// whose rounds read the publication-host registry + secrets + runtime (and the media-copy
// sha cache) and ask every paired agent its status: armed for the WHOLE file so they
// read declared scratch stores, never `<private>`'s (the agent door also refuses an
// unarmed test process — door tripwire rule 7).
let pubhostBase: ReturnType<typeof useScratchMediaCopyStores> | null = null;

/** The target's database-level identity before any restore (RCX-067/068). */
let targetIdentity: DatabaseIdentity | null = null;
const identityCtx = { conn: admin, maintenanceDatabase: 'postgres' };

/** The identity minus what legitimately differs between two databases (owner entries). */
function comparable(identity: DatabaseIdentity | null) {
	if (identity === null) return null;
	const { owner: _owner, acl, ...rest } = identity;
	return { ...rest, acl: acl.filter((entry) => !entry.is_owner) };
}

beforeAll(async () => {
	pubhostBase = useScratchMediaCopyStores();
	if (!READY) return;
	// Leg 10 runs the REAL post-restore plan, whose public-tier reconcile opens a pool
	// per diffusion target the ontology declares: acquire the lane's suite MariaDB first
	// (PUB-05) so every such pool is proved to land there, never on an installation's.
	await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
	// Legs 7/10 judge `held` over the REAL counters_media step, which reads the media
	// tree: an INSTALLED root (the type folders the installer provisions), built here
	// through the installer's own door — never inherited from a file that ran first. A
	// root with no type folder is EMPTY (unjudgeable, held), a different situation.
	// ASSERTED, not assumed (provisionMediaTreeOrRefuse): provisionMediaTree reports per-directory failures
	// instead of throwing, and a half-built root would surface later as an
	// unrelated `held` mismatch (counters_media EMPTY) instead of its cause.
	// Named, never ambient (media_tree_provision_native: every test call names its
	// root): the SUITE root, which exists only while the test-media seam is armed.
	const suiteMediaRoot = config.media.testRoot;
	if (suiteMediaRoot === null)
		throw new Error('restore_door_native: the test-media seam is not armed');
	provisionMediaTreeOrRefuse({ root: suiteMediaRoot }, 'restore_door_native');
	// The orphan shape that once escaped the sweep (a 5-digit stamp, a dead pid):
	// planted, then the sweep must drop it (red on the old {6}-only grammar).
	let deadPid = 99_000;
	while (pidIsAlive(deadPid)) deadPid += 1;
	plantedOrphan = `${SCRATCH_PREFIX}${deadPid}_restoring_20260903_12345`;
	await runPsql(admin, ['-c', `CREATE DATABASE "${plantedOrphan}"`]);
	await sweepOrphanScratchDatabases(admin, SCRATCH_PREFIX, { derivedSuffix: DERIVED });
	plantedOrphanLeft = (await databasesLike(plantedOrphan)).length;
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${plantedOrphan}" WITH (FORCE)`]);
	for (const name of await databasesLike(TARGET)) {
		await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
	}
	// The OLD contents: a database that is NOT the archive, so "untouched" and
	// "the previous copy survives" are both distinguishable from the restore.
	// RCX-067/068: a target the cluster's defaults would NOT reproduce — the C locale
	// (template0 here is en_US.UTF-8), PUBLIC revoked as the installer does, one extra
	// grant with its grant option — so a sidecar built from defaults is a visible diff.
	const created = await runPsql(admin, [
		'-v',
		'ON_ERROR_STOP=1',
		'-c',
		`CREATE DATABASE "${TARGET}" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
		'-c',
		`REVOKE CONNECT, TEMPORARY ON DATABASE "${TARGET}" FROM PUBLIC`,
		'-c',
		`GRANT CONNECT ON DATABASE "${TARGET}" TO pg_monitor WITH GRANT OPTION`,
	]);
	expect(created.exitCode).toBe(0);
	targetIdentity = await readDatabaseIdentity(identityCtx, TARGET);
	const seeded = await runPsql(target, [
		'-c',
		"CREATE TABLE restore_door_sentinel (v text); INSERT INTO restore_door_sentinel VALUES ('old contents')",
		'-v',
		'ON_ERROR_STOP=1',
	]);
	expect(seeded.stderr).toBe('');
	setServerState({ maintenance_mode: false });
}, 120_000); // a cold suite MariaDB lane installs and starts a server

afterAll(async () => {
	pubhostBase?.dispose();
	for (const name of await databasesLike(TARGET).catch(() => [] as string[])) {
		await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
	}
	setServerState({ maintenance_mode: false });
	rmSync(scratch, { recursive: true, force: true });
});

describe.if(READY)('restore door — the artifact, the writers, the failure, the restore', () => {
	test('the situation is real: a verified archive, a truncated prefix --list cannot see, an old target', async () => {
		expect((await verifyBackupArtifact(CLEAN, { pgRestoreBin })).reason).toBe('verified_deep');
		// The small archive differs from the clean one in rows only: same objects, less data.
		const toc = (archive: string, kind: RegExp) =>
			new TextDecoder()
				.decode(Bun.spawnSync([pgRestoreBin as string, '--list', archive]).stdout)
				.split('\n')
				.filter((line) => line !== '' && !line.startsWith(';'))
				.map((line) => line.replace(/^\d+; \d+ \d+ /, ''))
				.filter((line) => kind.test(line))
				.sort();
		expect(toc(SMALL, /^(?!TABLE DATA )/)).toEqual(toc(CLEAN, /^(?!TABLE DATA )/));
		expect(toc(CLEAN, /^TABLE DATA /).length - toc(SMALL, /^TABLE DATA /).length).toBe(
			emptiedInSmall.length,
		);
		expect(emptiedInSmall.length).toBeGreaterThan(0);
		// The cheap pass cannot see the cut (raw `pg_restore --list` exits 0 on it)…
		const list = Bun.spawnSync([pgRestoreBin as string, '--list', TRUNCATED], {
			stdout: 'ignore',
			stderr: 'ignore',
		});
		expect(list.exitCode).toBe(0);
		// …the engine's one verdict, the full read, does.
		expect((await verifyBackupArtifact(TRUNCATED, { pgRestoreBin })).reason).toBe('truncated');
		expect(await scalar(TARGET, 'SELECT v FROM restore_door_sentinel')).toBe('old contents');
		expect(await databasesLike(TARGET)).toEqual([TARGET]);
		// The rehearsal leg relies on the scratch target NOT being the configured one.
		expect(config.db.database).not.toBe(TARGET);
	});

	test("0. the orphan sweep drops a dead pid's 5-digit-stamp sidecar (the shape that leaked 25 GB)", () => {
		expect(plantedOrphan).toContain('_restoring_20260903_12345');
		expect(plantedOrphanLeft).toBe(0);
	});

	test('1. a truncated artifact is refused before any write', async () => {
		// The verdict sidecar the situation leg just wrote would answer for the
		// door's own read: remove it, so what is measured is the door ASKING for a
		// full read, not a cached answer to someone else's question.
		rmSync(`${TRUNCATED}.verified`, { force: true });
		const before = await fingerprint(TARGET);
		const seam = recorder();
		const stamp = nextStamp();
		const error = await refusal(
			runRestoreDoor({
				artifact: TRUNCATED,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seam.run,
				journalDir: JOURNAL_DIR,
				stamp,
			}),
		);
		expect(error.code).toBe('recovery.artifact_unusable');
		expect(error.message).toContain('truncated');
		expect(await databasesLike(TARGET)).toEqual([TARGET]);
		expect(await fingerprint(TARGET)).toBe(before);
		expect(seam.calls).toEqual([]);
		expect(existsSync(join(JOURNAL_DIR, `${stamp}.json`))).toBe(false);
		// Refused in phase 1: not even maintenance mode was stamped.
		expect(getServerState().maintenance_mode).toBe(false);
	});

	test('2. a foreign backend on the target is refused, named by pid', async () => {
		const holder = Bun.spawn(
			[
				resolvePgBinary('psql'),
				`--dbname=${TARGET}`,
				...connArgs(target),
				'-tAc',
				'SELECT pg_backend_pid(); SELECT pg_sleep(30)',
			],
			{
				stdout: 'pipe',
				stderr: 'ignore',
				env: pgClientEnv(target),
			},
		);
		try {
			// Wait until the backend is visible to pg_stat_activity.
			let backendPid = '';
			for (let i = 0; i < 100 && backendPid === ''; i++) {
				backendPid = await scalar(
					'postgres',
					`SELECT coalesce(string_agg(pid::text, ','), '') FROM pg_stat_activity WHERE datname = '${TARGET}' AND backend_type = 'client backend'`,
				);
				if (backendPid === '') await Bun.sleep(50);
			}
			expect(backendPid).not.toBe('');
			const before = await fingerprint(TARGET);
			const seam = recorder();
			const stamp = nextStamp();
			const error = await refusal(
				runRestoreDoor({
					artifact: CLEAN,
					connection: target,
					configuredDatabase: TARGET,
					pgRestoreBin: pgRestoreBin as string,
					reconcile: seam.run,
					journalDir: JOURNAL_DIR,
					stamp,
				}),
			);
			expect(error.code).toBe('recovery.writers_active');
			expect(error.message).toContain(`pid ${backendPid}`);
			expect(await databasesLike(TARGET)).toEqual([TARGET]);
			expect(await fingerprint(TARGET)).toBe(before);
			expect(seam.calls).toEqual([]);
			expect(existsSync(join(JOURNAL_DIR, `${stamp}.json`))).toBe(false);
			expect(getServerState().maintenance_mode).toBe(false);
		} finally {
			holder.kill();
			await holder.exited;
			// Killing the client leaves the backend inside pg_sleep until it next
			// touches the socket: end it server-side, then wait for it to be gone.
			await scalar(
				'postgres',
				`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '${TARGET}'`,
			);
		}
		// The backend is gone before the next leg asks for zero connections.
		for (let i = 0; i < 100; i++) {
			const left = await scalar(
				'postgres',
				`SELECT count(*) FROM pg_stat_activity WHERE datname = '${TARGET}' AND backend_type = 'client backend'`,
			);
			if (left === '0') break;
			await Bun.sleep(50);
		}
	});

	test(
		'3. a mid-restore failure leaves the target untouched and no sidecar behind',
		async () => {
			// The wrapper answers the VERIFICATION runs (`--list`, `-f /dev/null`) with
			// the real binary on the real arguments, so phase 1 passes on the clean
			// archive — and swaps the artifact for the truncated prefix on the one call
			// that carries `--dbname`, so the real pg_restore fails INSIDE THE DATA
			// BLOCKS of a single transaction. A genuine mid-restore failure, not a
			// simulated exit code.
			const wrapper = join(scratch, 'pg_restore_midfail.sh');
			const tlsSeen = join(scratch, 'pg_restore_sslmode');
			// An ambient PGSSLMODE that is not the engine's: the child must get DB_SSLMODE (RDA-872).
			const ambientTls = process.env.PGSSLMODE;
			process.env.PGSSLMODE = config.db.sslMode === 'allow' ? 'prefer' : 'allow';
			writeFileSync(
				wrapper,
				[
					'#!/bin/sh',
					'case " $* " in',
					`  *" --dbname "*) printf %s "$PGSSLMODE" > '${tlsSeen}'; set -- "$@"; args=""; for a in "$@"; do if [ "$a" = '${CLEAN}' ]; then a='${TRUNCATED}'; fi; args="$args \\"$a\\""; done; eval exec '${pgRestoreBin}' $args ;;`,
					`  *) exec '${pgRestoreBin}' "$@" ;;`,
					'esac',
				].join('\n'),
			);
			chmodSync(wrapper, 0o755);
			const before = await fingerprint(TARGET);
			const seam = recorder();
			const stamp = nextStamp();
			const error = await refusal(
				runRestoreDoor({
					artifact: CLEAN,
					connection: target,
					configuredDatabase: TARGET,
					pgRestoreBin: wrapper,
					reconcile: seam.run,
					journalDir: JOURNAL_DIR,
					stamp,
				}),
			).finally(() => {
				if (ambientTls === undefined) delete process.env.PGSSLMODE;
				else process.env.PGSSLMODE = ambientTls;
			});
			expect(readFileSync(tlsSeen, 'utf8')).toBe(config.db.sslMode);
			expect(error.code).toBe('recovery.restore_failed');
			expect(error.message).toContain('sidecar dropped');
			expect(error.message).toContain('end of file');
			// RCX-213: a refusal after the quiesce phase says the stamp stays on
			expect(error.message).toContain(MAINTENANCE_STAYS_ON);
			expect(error.coordinates?.maintenance_mode).toBe('on');
			expect(await databasesLike(TARGET)).toEqual([TARGET]);
			expect(await fingerprint(TARGET)).toBe(before);
			expect(await scalar(TARGET, 'SELECT v FROM restore_door_sentinel')).toBe('old contents');
			expect(seam.calls).toEqual([]);
			expect(existsSync(join(JOURNAL_DIR, `${stamp}.json`))).toBe(false);
			// Phase 2 passed, so the stamp was set — and stays set: an operator whose
			// restore failed still wants a restarted engine to refuse ordinary logins.
			expect(getServerState().maintenance_mode).toBe(true);
			setServerState({ maintenance_mode: false });
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'3b. a REHEARSAL refused after the quiesce phase does NOT claim maintenance mode is on (W8 review2 #5)',
		async () => {
			// Same genuine mid-restore failure as leg 3 (its wrapper), but no
			// configuredDatabase: the door compares against the suite config, so this is
			// `--database other` — nothing was stamped, and the refusal must not say so.
			setServerState({ maintenance_mode: false });
			const wrapper = join(scratch, 'pg_restore_midfail.sh');
			expect(existsSync(wrapper)).toBe(true);
			const seam = recorder();
			const error = await refusal(
				runRestoreDoor({
					artifact: CLEAN,
					connection: target,
					pgRestoreBin: wrapper,
					reconcile: seam.run,
					journalDir: JOURNAL_DIR,
					stamp: nextStamp(),
				}),
			);
			expect(error.code).toBe('recovery.restore_failed');
			expect(error.message).toContain('end of file');
			expect(error.message).not.toContain(MAINTENANCE_STAYS_ON);
			expect(error.coordinates?.maintenance_mode).toBeUndefined();
			expect(getServerState().maintenance_mode).toBe(false);
			expect(await databasesLike(TARGET)).toEqual([TARGET]);
			expect(seam.calls).toEqual([]);
		},
		RESTORE_TIMEOUT_MS,
	);

	let restored: RestoreDoorReport;
	test(
		'4. a clean artifact restores atomically, keeps the previous copy, reconciles after the swap, journals',
		async () => {
			const oldFingerprint = await fingerprint(TARGET);
			const suiteOntologyRows = await scalar(
				config.db.database,
				'SELECT count(*) FROM dd_ontology',
			);
			const seam = recorder();
			const stamp = nextStamp();
			const names = restoreDatabaseNames(TARGET, stamp);
			restored = await runRestoreDoor({
				artifact: CLEAN,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seam.run,
				journalDir: JOURNAL_DIR,
				stamp,
			});
			// The target IS the archive now.
			expect(await scalar(TARGET, 'SELECT count(*) FROM dd_ontology')).toBe(suiteOntologyRows);
			// …and still the SAME DATABASE to the cluster (RCX-067/068): UTF8, the target's
			// locale, its ACL — PUBLIC still cannot connect, pg_monitor's grant survives.
			expect(targetIdentity?.collate).toBe('C');
			expect(comparable(await readDatabaseIdentity(identityCtx, TARGET))).toEqual(
				comparable(targetIdentity),
			);
			expect(
				await scalar('postgres', `SELECT has_database_privilege('public', '${TARGET}', 'CONNECT')`),
			).toBe('f');
			expect(await scalar(TARGET, "SELECT to_regclass('public.restore_door_sentinel')::text")).toBe(
				'',
			);
			// The previous copy survives, intact, under the parked name; no sidecar remains.
			expect(await databasesLike(TARGET)).toEqual([TARGET, names.previous].sort());
			expect(await fingerprint(names.previous)).toBe(oldFingerprint);
			expect(await scalar(names.previous, 'SELECT v FROM restore_door_sentinel')).toBe(
				'old contents',
			);
			// The seam ran ONCE, AFTER the swap: what it saw was the restored target.
			expect(seam.calls.length).toBe(1);
			expect(seam.calls[0]).toBe(await fingerprint(TARGET));
			expect(seam.calls[0]).not.toBe(oldFingerprint);
			// Maintenance mode stamped for the engine's next boot.
			expect(getServerState().maintenance_mode).toBe(true);
			// The report and the journal agree and name everything an operator needs.
			expect(restored.mode).toBe('restore');
			expect(restored.configured_database).toBe(TARGET);
			expect(restored.maintenance_mode_stamped).toBe(true);
			expect(restored.previous).toBe(names.previous);
			expect(restored.previous_dropped).toBe(false);
			expect(restored.sidecar).toBe(names.sidecar);
			expect(restored.artifact.reason).toBe('verified_deep');
			expect(restored.pg_restore.args).toContain('--single-transaction');
			expect(restored.pg_restore.args).toContain('--exit-on-error');
			expect(restored.pg_restore.args).toContain('--no-owner');
			expect(restored.reconcile).toEqual({ steps: [], held: [], failed: [], deferred: [] });
			const journal = JSON.parse(readFileSync(join(JOURNAL_DIR, `${stamp}.json`), 'utf8'));
			expect(journal).toEqual(JSON.parse(JSON.stringify(restored)));
			expect(journal.target).toBe(TARGET);
			expect(journal.artifact.filePath).toBe(CLEAN);
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'5. --drop-previous removes the parked copy and the journal says so',
		async () => {
			const seam = recorder();
			const stamp = nextStamp();
			const names = restoreDatabaseNames(TARGET, stamp);
			const report = await runRestoreDoor({
				artifact: SMALL,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seam.run,
				journalDir: JOURNAL_DIR,
				stamp,
				dropPrevious: true,
			});
			expect(report.previous).toBeNull();
			expect(report.previous_dropped).toBe(true);
			// The drop ran AFTER the journal was written, and the journal was rewritten to say so (RCY-322).
			const journal = JSON.parse(readFileSync(join(JOURNAL_DIR, `${stamp}.json`), 'utf8'));
			expect(journal).toEqual(JSON.parse(JSON.stringify(report)));
			// Only the target and leg 4's kept copy remain — no `_restoring_`, no new `_pre_restore_`.
			expect(await databasesLike(TARGET)).toEqual([TARGET, restored.previous as string].sort());
			expect(await databasesLike(names.previous)).toEqual([]);
			expect(seam.calls.length).toBe(1);
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'6. a swap failure drops the sidecar, leaves the target as it was, names the failure',
		async () => {
			const seam = recorder();
			const stamp = nextStamp();
			const names = restoreDatabaseNames(TARGET, stamp);
			// The parked name already exists, so the first RENAME fails for real.
			const taken = await runPsql(admin, ['-c', `CREATE DATABASE "${names.previous}"`]);
			expect(taken.stderr).toBe('');
			const before = await fingerprint(TARGET);
			const clusterBefore = await databasesLike(TARGET);
			try {
				const error = await refusal(
					runRestoreDoor({
						artifact: SMALL,
						connection: target,
						configuredDatabase: TARGET,
						pgRestoreBin: pgRestoreBin as string,
						reconcile: seam.run,
						journalDir: JOURNAL_DIR,
						stamp,
					}),
				);
				expect(error.code).toBe('recovery.restore_failed');
				expect(error.coordinates?.phase).toBe('swap');
				expect(error.message).toContain('sidecar dropped, target untouched');
				expect(error.message).toContain(names.previous);
				// No `_restoring_` database survives; the target is what it was.
				expect(await databasesLike(TARGET)).toEqual(clusterBefore);
				expect(await fingerprint(TARGET)).toBe(before);
				expect(seam.calls).toEqual([]);
				expect(existsSync(join(JOURNAL_DIR, `${stamp}.json`))).toBe(false);
			} finally {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.previous}" WITH (FORCE)`]);
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'7. restore mode runs the DEFAULT plan (no seam): every plan step, through the registry, after the door started',
		async () => {
			const stamp = nextStamp();
			const startedAt = Date.now();
			const report = await runRestoreDoor({
				artifact: SMALL,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				journalDir: JOURNAL_DIR,
				stamp,
				dropPrevious: true,
			});
			expect(report.mode).toBe('restore');
			expect(report.reconcile).not.toBeNull();
			const reconcile = report.reconcile as PostRestoreReport;
			// Name for name, flag for flag: the plan, not a subset of it.
			expect(reconcile.steps.map((s) => s.name)).toEqual(POST_RESTORE_PLAN.map((s) => s.name));
			expect(reconcile.steps.map((s) => s.apply)).toEqual(POST_RESTORE_PLAN.map((s) => s.apply));
			for (const step of reconcile.steps) {
				// A registry report, or the thrown step's code — never neither, never both.
				expect((step.report === null) !== (step.error === null)).toBe(true);
				if (step.report !== null) expect(Number.isFinite(step.report.drift)).toBe(true);
			}
			// The registry remembers each run — and each ran after the door started.
			for (const step of POST_RESTORE_PLAN) {
				const record = lastReconcileRun(step.name);
				expect(record, `${step.name} never ran through the registry`).not.toBeNull();
				expect(Date.parse((record as { ranAt: string }).ranAt)).toBeGreaterThanOrEqual(
					startedAt - 1000,
				);
				expect((record as { apply: boolean }).apply).toBe(step.apply);
			}
			expect(reconcile.held).toEqual(reconcile.steps.filter(leftOwed).map((s) => s.name));
			const journal = JSON.parse(readFileSync(join(JOURNAL_DIR, `${stamp}.json`), 'utf8'));
			expect(journal.reconcile.steps.map((s: { name: string }) => s.name)).toEqual(
				POST_RESTORE_PLAN.map((s) => s.name),
			);
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'8. a REHEARSAL (target != configured database) restores the rows, runs NO plan, stamps NO maintenance mode',
		async () => {
			setServerState({ maintenance_mode: false });
			const seam = recorder();
			const stamp = nextStamp();
			const recordsBefore = registryRecords();
			const suiteOntologyRows = await scalar(
				config.db.database,
				'SELECT count(*) FROM dd_ontology',
			);
			// No `configuredDatabase`: the door compares against the real config,
			// which is the suite database, so this IS the CLI's `--database other`.
			const report = await runRestoreDoor({
				artifact: SMALL,
				connection: target,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seam.run,
				journalDir: JOURNAL_DIR,
				stamp,
				dropPrevious: true,
			});
			expect(report.mode).toBe('rehearsal');
			expect(report.configured_database).toBe(config.db.database);
			// Restored for real...
			expect(await scalar(TARGET, 'SELECT count(*) FROM dd_ontology')).toBe(suiteOntologyRows);
			expect(report.previous_dropped).toBe(true);
			// ...but nothing that belongs to the configured database happened.
			expect(report.reconcile).toBeNull();
			expect(seam.calls).toEqual([]);
			expect(registryRecords()).toBe(recordsBefore);
			expect(report.maintenance_mode_stamped).toBe(false);
			expect(getServerState().maintenance_mode).toBe(false);
			const journal = JSON.parse(readFileSync(join(JOURNAL_DIR, `${stamp}.json`), 'utf8'));
			expect(journal.mode).toBe('rehearsal');
			expect(journal.reconcile).toBeNull();
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'12. no target yet: the restored database gets the installer isolation (PUBLIC cannot connect), UTF8 and folding letters',
		async () => {
			for (const name of await databasesLike(TARGET)) {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
			}
			const report = await runRestoreDoor({
				artifact: SMALL,
				connection: target,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: recorder().run,
				journalDir: JOURNAL_DIR,
				stamp: nextStamp(),
			});
			expect(report.previous).toBeNull();
			const fresh = await readDatabaseIdentity(identityCtx, TARGET);
			expect(fresh?.encoding).toBe('UTF8');
			// …and the letters of a new database, whatever the cluster's own locale (RDA-1733)
			expect({ provider: fresh?.provider, locale: fresh?.providerLocale }).toEqual({
				provider: 'b',
				locale: 'C.UTF-8',
			});
			expect(await scalar(TARGET, ACCENTED_CASE_FOLDS_SQL)).toBe('t');
			expect(fresh?.acl.filter((entry) => !entry.is_owner)).toEqual([]);
			expect(
				await scalar('postgres', `SELECT has_database_privilege('public', '${TARGET}', 'CONNECT')`),
			).toBe('f');
			expect(
				await scalar(
					'postgres',
					`SELECT has_database_privilege('public', '${TARGET}', 'TEMPORARY')`,
				),
			).toBe('f');
			// The read-back sees a plain-C sidecar, which only the statement above prevents.
			const plainC = restoreDatabaseNames(TARGET, nextStamp()).sidecar;
			const made = await runPsql(admin, [
				'-c',
				`CREATE DATABASE "${plainC}" TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`,
			]);
			expect(made.stderr).toBe('');
			try {
				expect(await freshSidecarFoldingProblem(identityCtx, plainC)).toContain('capital');
				expect(await freshSidecarFoldingProblem(identityCtx, TARGET)).toBeNull();
			} finally {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${plainC}" WITH (FORCE)`]);
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'13. a failure AFTER the swap is "RESTORED, report incomplete" (exit-3 mapping), the previous copy kept despite --drop-previous, maintenance named (RCY-322)',
		async () => {
			const stamp = nextStamp();
			const names = restoreDatabaseNames(TARGET, stamp);
			const before = await fingerprint(TARGET);
			// The journal directory is a FILE: writeJournal's mkdir throws a plain ENOTDIR/EEXIST
			// Error — the untyped throw a full or read-only backup volume gives.
			const notADirectory = join(scratch, 'journal-is-a-file');
			writeFileSync(notADirectory, 'x');
			setServerState({ maintenance_mode: false });
			try {
				const error = await refusal(
					runRestoreDoor({
						artifact: SMALL,
						connection: target,
						configuredDatabase: TARGET,
						pgRestoreBin: pgRestoreBin as string,
						reconcile: recorder().run,
						journalDir: notADirectory,
						stamp,
						dropPrevious: true,
					}),
				);
				expect(error.code).toBe('recovery.restored_report_incomplete');
				expect(error.coordinates).toMatchObject({
					phase: 'post_swap',
					restored: 'yes',
					target: TARGET,
					previous: names.previous,
					maintenance_mode: 'on',
				});
				expect(error.message).toContain(`RESTORED, REPORT INCOMPLETE: '${TARGET}' NOW HOLDS`);
				expect(error.message).toContain(`KEPT as '${names.previous}'`);
				expect(error.message).toContain(MAINTENANCE_STAYS_ON);
				expect(restoredButIncomplete(error)).toBe(true);
				expect(failureExitStatus(error)).toBe(3);
				// The swap DID happen: the previous content sits parked, NOT dropped.
				expect(await databasesLike(names.previous)).toEqual([names.previous]);
				expect(await fingerprint(names.previous)).toBe(before);
				expect(getServerState().maintenance_mode).toBe(true);
				// …while a refusal before the swap keeps exit 1 ("untouched").
				const preSwap = new DedaloError('recovery.restore_failed', {
					coordinates: { phase: 'swap' },
				});
				expect(failureExitStatus(preSwap)).toBe(1);
				expect(failureExitStatus(new Error('boom'))).toBe(1);
			} finally {
				rmSync(notADirectory, { force: true });
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.previous}" WITH (FORCE)`]);
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	/**
	 * Leg 14 — the swap's one window with no clean exit (OWNER 2026-12-13). The
	 * `adminStatement` seam fails the promoting RENAME (sidecar → target) and, in
	 * (a), the rename BACK (previous → target) too; every other statement reaches
	 * the real cluster, so the target really was parked. No cluster state makes
	 * this deterministic (TRIPWIRES.md said the fallback was uncovered).
	 */
	async function forcedSwap(failRenameBack: boolean) {
		const stamp = nextStamp();
		const names = restoreDatabaseNames(TARGET, stamp);
		const before = await fingerprint(TARGET);
		const promote = `ALTER DATABASE "${names.sidecar}" RENAME TO "${TARGET}"`;
		const renameBack = `ALTER DATABASE "${names.previous}" RENAME TO "${TARGET}"`;
		const attempted: string[] = [];
		const seed = recorder();
		setServerState({ maintenance_mode: false });
		const error = await refusal(
			runRestoreDoor({
				artifact: SMALL,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seed.run,
				journalDir: join(scratch, 'journal-swap'),
				stamp,
				adminStatement: async (statement, run) => {
					attempted.push(statement);
					if (statement === promote || (failRenameBack && statement === renameBack))
						return { ok: false, stderr: 'forced by restore_door_native leg 14' };
					return run(statement);
				},
			}),
		);
		return { error, names, before, attempted, promote, renameBack, seed };
	}

	test(
		'14a. BOTH swap renames fail → recovery.swap_incomplete, exit 4, never "untouched": no database holds the target, both kept',
		async () => {
			const { error, names, before, attempted, promote, renameBack, seed } = await forcedSwap(true);
			try {
				expect(attempted).toContain(promote);
				expect(attempted).toContain(renameBack);
				expect(error.code).toBe('recovery.swap_incomplete');
				expect(error.coordinates).toMatchObject({
					phase: 'swap',
					sidecar: names.sidecar,
					previous: names.previous,
					previous_renamed_back: 'no',
					maintenance_mode: 'on',
				});
				expect(error.message).toContain(`NO database holds '${TARGET}' now`);
				expect(error.message).toContain(`previous as '${names.previous}'`);
				expect(error.message).toContain(`restored as '${names.sidecar}'`);
				expect(error.message).toContain(MAINTENANCE_STAYS_ON);
				expect(error.message.toLowerCase()).not.toContain('untouched');
				expect(error.message.toLowerCase()).not.toContain('nothing was written');
				expect(failureExitStatus(error)).toBe(4);
				expect(restoredButIncomplete(error)).toBe(false);
				// What the message says IS the cluster: the name is empty, both databases kept.
				expect(await databasesLike(TARGET)).toEqual([names.previous, names.sidecar].sort());
				expect(await fingerprint(names.previous)).toBe(before);
				expect(seed.calls).toEqual([]);
				expect(getServerState().maintenance_mode).toBe(true);
			} finally {
				// Put the target back for the legs after this one; drop the sidecar.
				await runPsql(admin, ['-c', `ALTER DATABASE "${names.previous}" RENAME TO "${TARGET}"`]);
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.sidecar}" WITH (FORCE)`]);
				setServerState({ maintenance_mode: false });
			}
			expect(await fingerprint(TARGET)).toBe(before);
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'14b. control: the promote fails but the rename BACK works → restore_failed, exit 1, the target back, the restore kept in the sidecar',
		async () => {
			const { error, names, before, attempted, renameBack, seed } = await forcedSwap(false);
			try {
				expect(attempted).toContain(renameBack);
				expect(error.code).toBe('recovery.restore_failed');
				expect(error.coordinates).toMatchObject({ phase: 'swap', previous_renamed_back: 'yes' });
				expect(error.message).toContain(`The previous database is back under '${TARGET}'`);
				expect(failureExitStatus(error)).toBe(1);
				expect(await databasesLike(TARGET)).toEqual([TARGET, names.sidecar].sort());
				expect(await fingerprint(TARGET)).toBe(before);
				expect(seed.calls).toEqual([]);
			} finally {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.sidecar}" WITH (FORCE)`]);
				setServerState({ maintenance_mode: false });
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	/**
	 * Leg 15 (RCZ-134) — the PARK rename fails (a connection appeared after the
	 * quiesce check): the door drops the sidecar and must report the drop's REAL
	 * result. (a) the DROP fails too → `sidecar_dropped: 'no'`, the message names the
	 * sidecar left on the volume, and the cluster agrees; (b) control: the DROP works
	 * → 'yes', the sidecar is gone. The `adminStatement` seam fails exactly those
	 * statements; everything else reaches the real cluster.
	 */
	async function forcedPark(failDrop: boolean) {
		const stamp = nextStamp();
		const names = restoreDatabaseNames(TARGET, stamp);
		const before = await fingerprint(TARGET);
		const park = `ALTER DATABASE "${TARGET}" RENAME TO "${names.previous}"`;
		const drop = `DROP DATABASE IF EXISTS "${names.sidecar}" WITH (FORCE)`;
		const seed = recorder();
		setServerState({ maintenance_mode: false });
		const error = await refusal(
			runRestoreDoor({
				artifact: SMALL,
				connection: target,
				configuredDatabase: TARGET,
				pgRestoreBin: pgRestoreBin as string,
				reconcile: seed.run,
				journalDir: join(scratch, 'journal-park'),
				stamp,
				adminStatement: async (statement, run) => {
					if (statement === park || (failDrop && statement === drop))
						return { ok: false, stderr: 'forced by restore_door_native leg 15' };
					return run(statement);
				},
			}),
		);
		return { error, names, before };
	}

	test(
		'15a. the park fails AND the sidecar drop fails → sidecar_dropped "no", the sidecar named — never "sidecar dropped"',
		async () => {
			const { error, names, before } = await forcedPark(true);
			try {
				expect(error.code).toBe('recovery.restore_failed');
				expect(error.coordinates).toMatchObject({
					phase: 'swap',
					sidecar: names.sidecar,
					sidecar_dropped: 'no',
				});
				expect(error.message).toContain(`sidecar '${names.sidecar}' NOT dropped`);
				expect(error.message).not.toContain('sidecar dropped,');
				// What the message says IS the cluster: the full restored copy is still there.
				expect(await databasesLike(TARGET)).toEqual([TARGET, names.sidecar].sort());
				expect(await fingerprint(TARGET)).toBe(before);
			} finally {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.sidecar}" WITH (FORCE)`]);
				setServerState({ maintenance_mode: false });
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'15b. control: the park fails, the drop works → sidecar_dropped "yes", the sidecar gone, the target untouched',
		async () => {
			const { error, names, before } = await forcedPark(false);
			try {
				expect(error.code).toBe('recovery.restore_failed');
				expect(error.coordinates).toMatchObject({ phase: 'swap', sidecar_dropped: 'yes' });
				expect(error.message).toContain('sidecar dropped, target untouched');
				expect(await databasesLike(TARGET)).toEqual([TARGET]);
				expect(await fingerprint(TARGET)).toBe(before);
			} finally {
				await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${names.sidecar}" WITH (FORCE)`]);
				setServerState({ maintenance_mode: false });
			}
		},
		RESTORE_TIMEOUT_MS,
	);

	test(
		'10. runPostRestore records a thrown step by its code and runs the rest; held = dry steps with drift',
		async () => {
			const unknown = {
				name: 'zz_restore_door_unregistered',
				apply: false,
				why: 'a name the registry does not know: its own resource.not_found is the real throw this leg needs',
			};
			const report = await runPostRestore({ plan: [unknown, ...POST_RESTORE_PLAN] });
			expect(report.steps.length).toBe(POST_RESTORE_PLAN.length + 1);
			expect(report.steps[0]?.name).toBe(unknown.name);
			expect(report.steps[0]?.error).toBe('resource.not_found');
			expect(report.steps[0]?.report).toBeNull();
			expect(report.failed).toContain(unknown.name);
			// Every later step still ran: a report or a code, in plan order.
			expect(report.steps.slice(1).map((s) => s.name)).toEqual(
				POST_RESTORE_PLAN.map((s) => s.name),
			);
			for (const step of report.steps.slice(1)) {
				expect((step.report === null) !== (step.error === null)).toBe(true);
			}
			expect(report.held).toEqual(report.steps.filter(leftOwed).map((s) => s.name));
			expect(report.failed).toEqual(
				report.steps.filter((s) => s.error !== null).map((s) => s.name),
			);
		},
		RESTORE_TIMEOUT_MS,
	);
});

/** What the plan leaves to the operator: drift found by a dry step, or something not judged. */
function leftOwed({ apply, report }: PostRestoreReport['steps'][number]): boolean {
	if (report === null) return false;
	return (!apply && report.drift > 0) || Object.keys(report.unjudged).length > 0;
}

describe('the post-restore plan is total over the registry', () => {
	test('9. every REGISTERED_NAMES entry has exactly one plan step with a reason; apply = {counters_media, media_index, media_copy}', () => {
		expect(REGISTERED_NAMES.length).toBeGreaterThanOrEqual(7);
		expect(POST_RESTORE_PLAN.map((s) => s.name)).toEqual([...REGISTERED_NAMES]);
		for (const step of POST_RESTORE_PLAN) {
			expect(step.why.length, `${step.name} needs a substantive reason`).toBeGreaterThan(60);
		}
		expect(POST_RESTORE_PLAN.filter((s) => s.apply).map((s) => s.name)).toEqual([
			'counters_media',
			'media_index',
			'media_copy',
		]);
	});

	test("11. the whole plan's publication_apis and media_copy steps read a scratch publication-hosts store, never <private>'s", () => {
		expect(POST_RESTORE_PLAN.map((s) => s.name)).toContain('publication_apis');
		expect(POST_RESTORE_PLAN.map((s) => s.name)).toContain('media_copy');
		expect(pubhostBase).not.toBeNull();
		expect(publicationHostsBase()).toBe(pubhostBase?.base as string);
		expect(publicationHostsBase()).not.toBe(privateDir);
	});

	test('the door refuses a database name it cannot interpolate safely, before anything', () => {
		expect(() => restoreDatabaseNames('dedalo; DROP DATABASE x', '20260903_000000')).toThrow(
			DedaloError,
		);
		expect(() => restoreDatabaseNames('a'.repeat(60), '20260903_000000')).toThrow(DedaloError);
		expect(restoreDatabaseNames('dedalo', '20260903_000000')).toEqual({
			target: 'dedalo',
			sidecar: 'dedalo_restoring_20260903_000000',
			previous: 'dedalo_pre_restore_20260903_000000',
		});
	});
});

describe('the CLI (`bun run dedalo:restore`) refuses a malformed invocation before it opens anything', () => {
	// The argument grammar is the only part of the script reachable without a
	// cluster: `usage()` exits before connFromConfig() is read and before the
	// door is entered — so a wrong invocation can never reach pg_restore.
	const CLI = join(import.meta.dir, '../../scripts/restore.ts');
	const run = (args: string[]) => {
		const child = Bun.spawnSync(['bun', CLI, ...args], {
			cwd: join(import.meta.dir, '..', '..'),
			// EXPLICIT: a bare spawn inherits the LAUNCH env, not the preload's pins (the
			// MariaDB tier launches with DB_NAME stripped, and config throws at import).
			env: { ...process.env },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		return { status: child.exitCode, stderr: child.stderr.toString() };
	};

	test('no artifact: exit 1 with the usage line, no restore attempted', () => {
		const { status, stderr } = run([]);
		expect(status).toBe(1);
		expect(stderr).toContain('usage: bun scripts/restore.ts <artifact>');
		expect(stderr).toContain('exactly one artifact path is required');
	});

	test('a value flag without its value, and an unknown flag, are refused by name', () => {
		const missing = run(['--database']);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain('--database needs a value');
		const unknown = run(['--force', '/nonexistent.backup']);
		expect(unknown.status).toBe(1);
		expect(unknown.stderr).toContain('unknown flag --force');
	});
});
