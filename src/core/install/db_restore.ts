/**
 * install_db_from_default_file (PHP installer_database_manager). Restores the
 * vendored seed dump into an EMPTY database: schema (30+ tables), extensions,
 * functions, indexes, the CORE ontologies (`CORE_ONTOLOGY_TLDS` — nothing else:
 * the seed is core-only, compiled from repo sources by seed_build.ts), the languages
 * thesaurus terms, root user (empty pw), and the default project/profiles. Then,
 * on the default connection, it completes the install's base: the derived search
 * stores (the seed ships them empty) and the core hierarchies.
 *
 * NO TEST FIXTURES. An installation receives no `test` TLD and no test3
 * playground: those belong to the SUITE database, which `bun run test:db:setup`
 * builds through this same door and then adds its fixtures to. Domain
 * ontologies (oh, tch…) are the installer's next step (ontology_install.ts),
 * never part of the restore.
 *
 * Gate: the target DB must be empty (no `matrix_users` table) — a populated DB
 * is never clobbered. The dump is plain-format SQL, gunzipped in-process and fed
 * to psql with ON_ERROR_STOP=1 AND `--single-transaction` (2026-10-11): the seed
 * holds no CONCURRENTLY, VACUUM or top-level BEGIN/COMMIT, so the whole restore
 * is ONE transaction — a failed or killed restore leaves the database exactly as
 * empty as it found it, and the terminal installer resumes by simply running it
 * again. PGPASSWORD + -h/-p make it remote-safe.
 *
 * THE TERMINAL INSTALLER'S DATABASE DOORS live here too (executor.ts):
 * inspectTargetDatabase (the preflight — a fresh terminal install only goes into
 * a database with ZERO user objects), seedComplete (the seed step's verify),
 * installDbFromSeedForInstall (the executor's seed step), resetDatabaseToEmpty
 * (`--abort` only) and holdInstallLock (the session advisory lock that makes one
 * install per database the SERVER's rule, not a file's).
 *
 * THE INSTALL STAMP binds a database to ONE terminal install: the seed's single
 * transaction also sets the database's comment to `dedalo_install_id:<install
 * id>` (installStampSql), so the stamp exists exactly when this install's seed
 * committed. The executor's seed step completes ONLY a database carrying its own
 * stamp and otherwise restores only into an EMPTY one; `--abort` resets ONLY a
 * database carrying its own stamp (an unstamped empty one has nothing to
 * reset). A database restored, or installed, by anything else between two runs
 * is therefore never adopted and never wiped.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { pgLiteral, pgLiteralList } from '../db/pg_quote.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { isReportIssue, reportEntryText } from '../errors/report_issue.ts';
import { CORE_ONTOLOGY_TLDS } from '../ontology/core_tlds.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../update/version.ts';
import { ACCENTED_CASE_FOLDS_SQL } from './database_encoding.ts';
import { SEED_DUMP_PATH } from './paths.ts';
import { resolvePgBinary } from './pg_bin.ts';
import {
	connArgs,
	connFromConfig,
	type DbConnDescriptor,
	failedSqlState,
	installSessionEnv,
	runPsql,
	runPsqlScript,
} from './pg_exec.ts';
import { refuseInstall, refuseInstallOnFailure } from './refuse.ts';

/** The seed restore's application_name — what a resume looks for on the server. */
export const SEED_APP_NAME = 'dedalo_install_seed';

/**
 * The application_name of a TERMINAL INSTALL's seed restore: SEED_APP_NAME +
 * `:<install id>` (56 characters, under the server's 63) — so the server
 * itself says WHICH install a running restore belongs to (campaign 3e F5): an
 * install may end its own orphaned restore, never another's.
 */
export function seedAppName(installId?: string): string {
	if (installId === undefined) return SEED_APP_NAME;
	assertInstallId(installId);
	return `${SEED_APP_NAME}:${installId}`;
}

/**
 * The application_name of an existing project's restore or backup
 * (project_database.ts), named for its install as the seed's is (59 characters).
 */
const PROJECT_APP_NAME = 'dedalo_install_project';

export function projectAppName(installId: string): string {
	assertInstallId(installId);
	return `${PROJECT_APP_NAME}:${installId}`;
}

/** The sessions that restore (or back up) a database: a resume looks for them, and ends its own. */
const RESTORE_APP_NAMES: readonly string[] = [SEED_APP_NAME, PROJECT_APP_NAME];

/** Every installer psql session's application_name starts with this. */
export const INSTALL_APP_PREFIX = 'dedalo_install';

/** The database comment a terminal install's seed writes (see the header). */
export const INSTALL_STAMP_PREFIX = 'dedalo_install_id:';

/** An install id the stamp may carry (a UUID — never anything SQL could misread). */
const INSTALL_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Refuse anything but an install id (it is spliced into SQL). */
export function assertInstallId(installId: string): void {
	if (!INSTALL_ID_SHAPE.test(installId)) {
		refuseInstall('install.invalid_input', `not an install id: '${installId}'`);
	}
}

/** The SQL that stamps the current database with `installId` (appended to the seed's transaction). */
function installStampSql(installId: string): string {
	assertInstallId(installId);
	return `\n${databaseCommentSql(`${INSTALL_STAMP_PREFIX}${installId}`)}\n`;
}

/** The SQL that writes `comment` on the current database. */
export function databaseCommentSql(comment: string): string {
	return `DO $stamp$ BEGIN EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), ${pgLiteral(comment)}); END $stamp$;`;
}

/** The step's answer on the ONLY path that returns: restored (every refusal throws). */
export interface DbRestoreResult {
	ok: true;
	msg: string;
}

/** Is the target DB empty (no matrix_users table)? */
async function targetIsEmpty(conn: DbConnDescriptor): Promise<boolean> {
	const probe = await runPsqlScript(conn, "SELECT to_regclass('public.matrix_users')", {
		flags: ['-tA'],
	});
	if (probe.exitCode !== 0) {
		// Cannot even query → treat as "not safely empty"; the caller reports it.
		return false;
	}
	// to_regclass returns the relation name when it exists, empty/NULL otherwise.
	return probe.stdout.trim() === '';
}

/** One returned (never thrown) store error as text. */
function errorText(error: unknown): string {
	if (typeof error === 'string') return error;
	if (isReportIssue(error)) return reportEntryText(error);
	return error instanceof Error ? error.message : JSON.stringify(error);
}

/**
 * The default-config half of the restore — everything that writes through the ENGINE'S
 * pool, which is guaranteed to point at the restored database only when no explicit
 * connection was given. Answers the step's sentence.
 *
 * ORDER IS LOAD-BEARING. The seed ships the derived search stores EMPTY
 * (seed_build.ts SEED_EMPTY_STORES), and the relation-index
 * reader THROWS `search.index_unavailable` on an empty store while relation data
 * exists (search_store.ts requireRelationIndex) — so the stores are filled
 * FIRST, through the engine's own door (the one a booting server runs), before
 * any engine write or read can touch them.
 */
export async function completeFreshInstall(): Promise<string> {
	const stamped = await buildAndStampSearchStores();
	// CORE HIERARCHIES (A7): Languages is ACTIVATED against the terms the seed
	// already ships in matrix_langs — never imported (hierarchy_activate.ts
	// header carries the measurement). Here, in the restore, so every surface
	// that restores the seed (the installer, install.sh, the suite builder) gets
	// it with no step of its own; a failure fails the restore — an install
	// without its languages thesaurus is not an install that worked (the door
	// itself refuses `install.step_failed`, naming each failed tld).
	const { activateCoreHierarchies } = await import('./hierarchy_activate.ts');
	const core = await activateCoreHierarchies(-1);
	return `Database installed from seed (core ontologies: ${CORE_ONTOLOGY_TLDS.join(', ')}) + derived search stores (stamped: ${stamped.join(', ')}) + core hierarchies activated (${core.activated.join(', ')}) — OK`;
}

/**
 * DERIVED SEARCH STORES — per-(store, table) refill of everything the seed
 * restored (db_assets.ts ensureSearchStores), then the DERIVATION STAMP over
 * what it filled (T1-25 / D05): every pair ensure just refilled is fresh, so
 * nothing is refilled twice, and the first update re-derives nothing. A resumed
 * install (ensure healthy, stamps absent) re-derives the seed-sized stores once
 * and converges. Ensure's errors are RETURNED (a booting server logs and
 * serves); an install whose search stores did not build — or could not be
 * stamped — is not an install that worked, so here they refuse. Unbounded
 * statements: a refill is bulk work, not a request (ancillary.ts, same reason).
 */
export async function buildAndStampSearchStores(): Promise<string[]> {
	const { ensureSearchStores, reconcileSearchStoreDerivation } = await import('../db/db_assets.ts');
	const { withUnboundedStatements } = await import('../db/postgres.ts');
	return withUnboundedStatements(async () => {
		const stores = await ensureSearchStores();
		if (stores.errors.length > 0) {
			refuseInstall(
				'install.step_failed',
				`Derived search stores could not be built: ${stores.errors.map(errorText).join(' | ')}`,
			);
		}
		const derivation = await reconcileSearchStoreDerivation(stores.backfilledTables);
		if (derivation.errors > 0) {
			refuseInstall(
				'install.step_failed',
				`Derived search stores could not be stamped: ${derivation.errors} re-derive error(s), see the log`,
			);
		}
		return derivation.decisions
			.filter(({ action }) => action !== 'absent')
			.map(({ store }) => store);
	});
}

/**
 * Restore the seed dump — ONE transaction (`--single-transaction`), named
 * SEED_APP_NAME on the server. No emptiness check here: the caller owns that
 * gate (installDbFromSeed's matrix_users check, or the terminal installer's
 * zero-object preflight). A failure throws `install.step_failed` with the
 * database rolled back to what it was.
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): a ONE-SHOT install procedure that
 * MUTATES THE MACHINE (a database restore). Gated by outcome in
 * test/unit/install_db_restore.test.ts and the install e2e.
 */
export async function restoreSeed(
	connection: DbConnDescriptor,
	seedPath: string = SEED_DUMP_PATH,
	/** The terminal installer's install id: stamped INSIDE the restore's one transaction. */
	stampInstallId?: string,
): Promise<void> {
	// Decompress the seed to a temp .sql and restore with `psql -f` — far more
	// robust than streaming ~14 MB through stdin (backpressure/EPIPE).
	//
	// psql EXECUTES this file as the install's role, so it lives where nobody
	// else can reach it (cross-ops:r0, 2026-10-21): a fresh mkdtemp directory
	// (0700, unguessable name), the file created EXCLUSIVELY in it ('wx' — never
	// following or truncating an entry that is already there). It used to be
	// `<tmpdir>/dedalo_seed_<pid>_<ms>.sql`, opened O_CREAT|O_TRUNC: a local user
	// who planted that name got the seed written THROUGH their file or symlink,
	// and could append SQL before psql ran it. The directory is always removed.
	// Gate: test/unit/seed_restore_temp_confinement_native.test.ts.
	const stamp = stampInstallId === undefined ? '' : installStampSql(stampInstallId);
	let scratch: string | null = null;
	try {
		let tmpSql: string;
		try {
			scratch = mkdtempSync(join(tmpdir(), 'dedalo_seed_'));
			tmpSql = join(scratch, 'seed.sql');
			writeFileSync(
				tmpSql,
				Buffer.concat([gunzipSync(readFileSync(seedPath)), Buffer.from(stamp, 'utf8')]),
				{ mode: 0o600, flag: 'wx' },
			);
		} catch (error) {
			refuseInstallOnFailure('install.step_failed', 'Cannot read/decompress seed', error);
		}
		const restore = await runPsql(
			connection,
			['-v', 'ON_ERROR_STOP=1', '--single-transaction', '--quiet', '-f', tmpSql],
			{ appName: seedAppName(stampInstallId) },
		);
		if (restore.exitCode !== 0) {
			refuseInstall(
				'install.step_failed',
				`Restore failed (rolled back — the database is unchanged): ${restore.stderr || 'psql nonzero exit'}`,
			);
		}
	} finally {
		if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
	}
}

/** Restore the seed dump into an empty database. `conn` defaults to config.db. */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): a ONE-SHOT install procedure that
 * MUTATES THE MACHINE — config files, a database restore, root credentials, a
 * 126 MB hierarchy import, or a process restart. Blocked by DANGER, not by
 * fixture: the hermetic logic in the same subsystem (deriveLangConfig,
 * pgBinaryCandidates, the hierarchy_meta readers) IS gated
 * (test/unit/tier1_install_native.test.ts).
 */
export async function installDbFromSeed(
	conn?: DbConnDescriptor,
	/** The dump to restore — the vendored seed; a freshly BUILT one in its gate (seed_build_native). */
	seedPath: string = SEED_DUMP_PATH,
): Promise<DbRestoreResult> {
	const connection = conn ?? connFromConfig();

	// Empty-DB gate: never restore over an existing install.
	const reachable = await runPsqlScript(connection, 'SELECT 1', { flags: ['-tA'] });
	if (reachable.exitCode !== 0) {
		refuseInstall('install.step_failed', `Database not reachable: ${reachable.stderr}`);
	}
	if (!(await targetIsEmpty(connection))) {
		refuseInstall(
			'install.state_conflict',
			'Database is not empty (matrix_users already exists) — restore refused',
		);
	}
	await restoreSeed(connection, seedPath);
	// Default-config path only: the search stores and the core
	// hierarchies go through the pool, which is guaranteed to point
	// at this DB only when no explicit conn was given.
	if (conn === undefined) return { ok: true, msg: await completeFreshInstall() };
	return {
		ok: true,
		msg: 'Database installed from seed — OK (explicit connection: derived search stores and core hierarchies are not completed here)',
	};
}

// ── the terminal installer's database doors ──────────────────────────────────

/** One scalar (trimmed stdout) from `conn`, or null when psql failed. */
export async function scalar(
	conn: DbConnDescriptor,
	query: string,
	database?: string,
): Promise<string | null> {
	const run = await runPsqlScript(conn, query, { flags: ['-tA'], database });
	return run.exitCode === 0 ? run.stdout.trim() : null;
}

/**
 * Which column of public.matrix_updates holds the version — `data` (v7) or `datos`
 * (v6, RCY-079 class) — read from the catalog, never by provoking a 42703; null when
 * the table is absent or has neither. The engine's own reader applies the same rule
 * (area_maintenance/backup.ts versionColumnOf).
 */
async function updatesVersionColumn(conn: DbConnDescriptor): Promise<'data' | 'datos' | null> {
	const columns = await scalar(
		conn,
		"SELECT string_agg(attname::text, ',' ORDER BY attname) FROM pg_attribute WHERE attrelid = to_regclass('public.matrix_updates') AND attnum > 0 AND NOT attisdropped AND attname IN ('data', 'datos')",
	);
	const present = (columns ?? '').split(',');
	if (present.includes('data')) return 'data';
	return present.includes('datos') ? 'datos' : null;
}

/** The engine version a committed seed stamped (matrix_updates), or null. */
export async function seededVersion(conn: DbConnDescriptor): Promise<string | null> {
	const column = await updatesVersionColumn(conn);
	if (column === null) return null;
	// `column` is one of two literals, never caller text; `::jsonb`: a v6 `datos` may be text.
	const version = await scalar(
		conn,
		`SELECT ${column}::jsonb->>'dedalo_version' FROM public.matrix_updates WHERE ${column}::jsonb ? 'dedalo_version' ORDER BY string_to_array(${column}::jsonb->>'dedalo_version', '.')::int[] DESC LIMIT 1`,
	);
	return version === null || version === '' ? null : version;
}

/** What the terminal installer's preflight learns about its target database. */
export interface TargetDatabaseState {
	/** psql reached the server (the target, or the maintenance database). */
	reachable: boolean;
	exists: boolean;
	/**
	 * ZERO relations, routines, types and extra schemas outside the system
	 * schemas, extension members excluded. Stricter than "no matrix_users" — it is
	 * what makes `--abort`'s reset safe: every object present afterwards is the
	 * install's own.
	 */
	emptyForInstall: boolean;
	/** How many such objects. */
	userObjectCount: number;
	/** Up to 20 of their names. */
	userObjects: string[];
	extensions: string[];
	/** The backend pid of a seed restore running on it, or null. */
	seedRestoreRunning: number | null;
	/** The terminal install that restore belongs to (its application_name), null when unnamed. */
	seedRestoreInstallId: string | null;
	/** Backend pids of OTHER installer sessions (any `dedalo_install*` application name). */
	installSessions: number[];
	/** The terminal install id the database is stamped with (see the header), or null. */
	installStamp: string | null;
	/** The connecting role may stamp it (owns the database, or is a superuser). */
	canStamp: boolean;
	/**
	 * Its encoding, as pg_encoding_to_char spells it (`UTF8`, `SQL_ASCII`,
	 * `LATIN1`…); null when there is no database to read (or the read failed).
	 * Judged by database_encoding.ts — the one policy every door applies (RCY-122).
	 */
	encoding: string | null;
	/** `lower('É') = 'é'` there; null when unread (database_encoding.ts — RDA-187). */
	foldsAccentedCase: boolean | null;
}

/** Not a system schema (the catalog's own, toast, temp). */
const USER_NAMESPACE = `n.nspname NOT IN ('pg_catalog', 'information_schema')
	AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp\\_%'`;

/** `<alias>` is not a member of an extension (pg_depend deptype 'e'). */
function notExtensionMember(catalog: string, oid: string): string {
	return `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = ${pgLiteral(catalog)}::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
}

/** Every user object of the database, `kind:name`, one per row. */
const USER_OBJECTS_SQL = `
	SELECT 'relation', format('%I.%I', n.nspname, c.relname) FROM pg_class c
	  JOIN pg_namespace n ON n.oid = c.relnamespace
	 WHERE ${USER_NAMESPACE} AND ${notExtensionMember('pg_class', 'c.oid')}
	UNION ALL
	SELECT 'routine', format('%I.%I', n.nspname, p.proname) FROM pg_proc p
	  JOIN pg_namespace n ON n.oid = p.pronamespace
	 WHERE ${USER_NAMESPACE} AND ${notExtensionMember('pg_proc', 'p.oid')}
	UNION ALL
	SELECT 'type', format('%I.%I', n.nspname, t.typname) FROM pg_type t
	  JOIN pg_namespace n ON n.oid = t.typnamespace
	 WHERE ${USER_NAMESPACE} AND t.typrelid = 0 AND NOT (t.typcategory = 'A' AND t.typelem <> 0)
	   AND ${notExtensionMember('pg_type', 't.oid')}
	UNION ALL
	SELECT 'schema', format('%I', n.nspname) FROM pg_namespace n
	 WHERE ${USER_NAMESPACE} AND n.nspname <> 'public' AND ${notExtensionMember('pg_namespace', 'n.oid')}`;

/** Parse `count\tname,name,…`. */
function objectSummary(line: string | null): { count: number; names: string[] } {
	if (line === null) return { count: -1, names: [] };
	const [count = '0', names = ''] = line.split('\t');
	return { count: Number(count), names: names === '' ? [] : names.split(',') };
}

/** The installer sessions on the target other than this process's own. */
async function installerSessions(
	conn: DbConnDescriptor,
	ownAppName: string | undefined,
): Promise<{ seed: number | null; seedInstallId: string | null; others: number[] }> {
	const own = ownAppName === undefined ? '' : ` AND application_name <> ${pgLiteral(ownAppName)}`;
	const rows = await scalar(
		conn,
		`SELECT coalesce(string_agg(pid || ':' || application_name, ','), '') FROM pg_stat_activity
		  WHERE datname = current_database() AND pid <> pg_backend_pid()
		    AND application_name LIKE '${INSTALL_APP_PREFIX}%'${own}`,
	);
	const sessions = (rows ?? '')
		.split(',')
		.filter((row) => row !== '')
		.map((row) => ({
			pid: Number(row.slice(0, row.indexOf(':'))),
			app: row.slice(row.indexOf(':') + 1),
		}));
	const seed = sessions.find((session) =>
		RESTORE_APP_NAMES.includes(session.app.split(':', 1)[0] as string),
	);
	const owner = seed?.app.split(':')[1] ?? '';
	return {
		seed: seed?.pid ?? null,
		seedInstallId: INSTALL_ID_SHAPE.test(owner) ? owner : null,
		others: sessions.map((session) => session.pid),
	};
}

/**
 * The terminal installer's DATABASE PREFLIGHT: does the target exist, is it
 * empty for an install (zero user objects), which extensions predate the
 * install, is any other installer session (a seed restore above all) still
 * running on it, its encoding and whether its letters fold (fresh_target.ts refuses
 * anything but a UTF8 database that folds accented capitals — RCY-122, RDA-187). Never writes. `ownAppName` = this process's PGAPPNAME, so its
 * own pool and psql sessions are not counted.
 */
export async function inspectTargetDatabase(
	conn: DbConnDescriptor,
	ownAppName?: string,
): Promise<TargetDatabaseState> {
	const absent: TargetDatabaseState = {
		reachable: false,
		exists: false,
		emptyForInstall: false,
		userObjectCount: 0,
		userObjects: [],
		extensions: [],
		seedRestoreRunning: null,
		seedRestoreInstallId: null,
		installSessions: [],
		installStamp: null,
		canStamp: false,
		encoding: null,
		foldsAccentedCase: null,
	};
	if ((await scalar(conn, 'SELECT 1')) === null) {
		const maintenance = await scalar(
			conn,
			`SELECT count(*) FROM pg_database WHERE datname = ${pgLiteral(conn.database)}`,
			'postgres',
		);
		return { ...absent, reachable: maintenance !== null, exists: maintenance === '1' };
	}
	const objects = objectSummary(
		await scalar(
			conn,
			`SELECT count(*) || E'\\t' || coalesce(string_agg(name, ',') FILTER (WHERE rn <= 20), '')
			   FROM (SELECT name, row_number() OVER (ORDER BY name) AS rn
			           FROM (${USER_OBJECTS_SQL}) AS objects(kind, name)) AS ranked`,
		),
	);
	const extensions = await scalar(
		conn,
		"SELECT coalesce(string_agg(extname, ',' ORDER BY extname), '') FROM pg_extension",
	);
	const sessions = await installerSessions(conn, ownAppName);
	const canStamp = await scalar(
		conn,
		`SELECT pg_has_role(current_user, d.datdba, 'USAGE')
		        OR coalesce((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)
		   FROM pg_database d WHERE d.datname = current_database()`,
	);
	return {
		reachable: true,
		exists: true,
		emptyForInstall: objects.count === 0,
		userObjectCount: objects.count,
		userObjects: objects.names,
		extensions: (extensions ?? '').split(',').filter((name) => name !== ''),
		seedRestoreRunning: sessions.seed,
		seedRestoreInstallId: sessions.seedInstallId,
		installSessions: sessions.others,
		installStamp: await installStampOf(conn),
		canStamp: canStamp === 't',
		encoding: await databaseEncodingOf(conn),
		foldsAccentedCase: await foldsAccentedCase(conn),
	};
}

/** `lower('É') = 'é'` on the connected database, or null when unread. */
async function foldsAccentedCase(conn: DbConnDescriptor): Promise<boolean | null> {
	const answer = await scalar(conn, ACCENTED_CASE_FOLDS_SQL);
	return answer === null || answer === '' ? null : answer === 't';
}

/** The connected database's encoding (pg_encoding_to_char spelling), or null when unread. */
async function databaseEncodingOf(conn: DbConnDescriptor): Promise<string | null> {
	const encoding = await scalar(
		conn,
		'SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname = current_database()',
	);
	return encoding === null || encoding === '' ? null : encoding;
}

/**
 * END THIS INSTALL'S SEED RESTORE on the server (campaign 3e F5): terminate
 * every backend named `seedAppName(installId)` (or `projectAppName`: an existing
 * project's restore or backup) on the target database and wait
 * (up to 5 s each) for it to be gone. The restore is ONE transaction, so the
 * server rolls it back and the database is as empty as the restore found it.
 * Called by the engine's own Ctrl-C path (its psql may die without its close
 * reaching the server) and by a resume/abort that HOLDS the install lock — no
 * live installer can then own that restore. Answers the pids it ended; never
 * touches a restore named for another install, or an unnamed one. Gated by
 * outcome in test/unit/install_resume_drill.test.ts (scenario F).
 */
export async function endSeedRestore(conn: DbConnDescriptor, installId: string): Promise<number[]> {
	const names = [seedAppName(installId), projectAppName(installId)];
	// The terminate call sits in the SELECT list of the filtered rows — never in a
	// WHERE the planner could evaluate before the name filter.
	const ended = await scalar(
		conn,
		`SELECT coalesce(string_agg(pid::text, ',' ORDER BY pid) FILTER (WHERE ended), '')
		   FROM (SELECT pid, pg_terminate_backend(pid, 5000) AS ended
		           FROM (SELECT pid FROM pg_stat_activity
		                  WHERE datname = current_database() AND pid <> pg_backend_pid()
		                    AND application_name IN (${names.map(pgLiteral).join(', ')}) OFFSET 0) AS mine) AS done`,
	);
	return (ended ?? '')
		.split(',')
		.filter((pid) => pid !== '')
		.map(Number);
}

/** The install id the database's comment carries, or null (none, or not an install stamp). */
export async function installStampOf(conn: DbConnDescriptor): Promise<string | null> {
	const comment = await scalar(
		conn,
		"SELECT coalesce(shobj_description(d.oid, 'pg_database'), '') FROM pg_database d WHERE d.datname = current_database()",
	);
	if (comment === null || !comment.startsWith(INSTALL_STAMP_PREFIX)) return null;
	return comment.slice(INSTALL_STAMP_PREFIX.length);
}

/** How many user objects the database holds (-1 when it cannot be asked). */
async function userObjectCount(conn: DbConnDescriptor): Promise<number> {
	const count = await scalar(conn, `SELECT count(*) FROM (${USER_OBJECTS_SQL}) AS objects`);
	return count === null ? -1 : Number(count);
}

/**
 * The seed step's VERIFY: THIS install's committed seed (the database carries
 * its stamp — another install's stamp is a CONFLICT) of THIS engine whose engine
 * half (completeFreshInstall) also finished — matrix_users present,
 * matrix_updates stamped with DEDALO_VERSION, the derived relation index
 * filled, and every core
 * hierarchy USABLE (hierarchy_state.ts inspectHierarchy: active, active in the
 * thesaurus, ontology, targets, both roots — not a single registry field, which
 * activation writes first and in its own commit).
 */
export async function seedComplete(
	conn: DbConnDescriptor,
	installId: string,
): Promise<SeedVerdict> {
	const problem =
		(await stampProblem(conn, installId)) ??
		(await seedTablesProblem(conn)) ??
		(await engineHalfProblem(conn));
	return (
		problem ?? {
			ok: true,
			detail: `seed ${formatVersion(DEDALO_DATA_VERSION)} restored and completed`,
		}
	);
}

/** The seed verify's answer (a conflict: the database is another install's). */
export interface SeedVerdict {
	ok: boolean;
	detail: string;
	conflict?: boolean;
}

/** Not this install's stamp: absent (not ok), or another install's (a CONFLICT). */
async function stampProblem(
	conn: DbConnDescriptor,
	installId: string,
): Promise<SeedVerdict | null> {
	const stamp = await installStampOf(conn);
	if (stamp === installId) return null;
	return stamp === null
		? { ok: false, detail: "the database does not carry this install's stamp" }
		: {
				ok: false,
				conflict: true,
				detail: `the database is stamped by another install (${stamp})`,
			};
}

/** The seed's own tables: matrix_users present, matrix_updates stamped with this engine. */
async function seedTablesProblem(conn: DbConnDescriptor): Promise<SeedVerdict | null> {
	if ((await scalar(conn, "SELECT to_regclass('public.matrix_users') IS NOT NULL")) !== 't') {
		return { ok: false, detail: 'matrix_users is missing (no seed restored)' };
	}
	const version = await seededVersion(conn);
	return version === formatVersion(DEDALO_DATA_VERSION)
		? null
		: {
				ok: false,
				detail: `the seed is stamped ${version ?? 'nothing'}, this engine is ${formatVersion(DEDALO_DATA_VERSION)}`,
			};
}

/** completeFreshInstall's work: the relation index, the store stamps, every core hierarchy usable. */
async function engineHalfProblem(conn: DbConnDescriptor): Promise<SeedVerdict | null> {
	if ((await scalar(conn, 'SELECT EXISTS (SELECT 1 FROM matrix_relation_index)')) !== 't') {
		return { ok: false, detail: 'the derived relation index is empty' };
	}
	// Before anything reads the engine pool: the stamps are read over `conn`.
	const { searchStoreStampProblem } = await import('../db/db_assets.ts');
	const stamps = searchStoreStampProblem(await searchStoreStampsOf(conn));
	if (stamps !== null) return { ok: false, detail: stamps };
	const { coreHierarchiesProblem } = await import('./hierarchy_activate.ts');
	const hierarchies = await coreHierarchiesProblem();
	return hierarchies === null ? null : { ok: false, detail: hierarchies };
}

/**
 * The comment on every declared derived search store, read over `conn` (the
 * installer's own connection, not the engine pool): store → comment, null when
 * it carries none; a store that does not exist is absent from the map. A psql
 * failure reads as no store at all (the verify then names every one).
 */
export async function searchStoreStampsOf(
	conn: DbConnDescriptor,
): Promise<Map<string, string | null>> {
	const { SEARCH_STORE_BACKFILLS } = await import('../db/db_assets.ts');
	const names = SEARCH_STORE_BACKFILLS.map(({ store }) => {
		if (!/^[a-z_]+$/.test(store)) {
			throw new DedaloError('internal.invariant', {
				message: `db_restore: search store name '${store}' is outside [a-z_]`,
			});
		}
		return pgLiteral(store);
	});
	const json = await scalar(
		conn,
		`SELECT coalesce(json_object_agg(relname, obj_description(oid, 'pg_class')), '{}') FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relname IN (${names.join(', ')})`,
	);
	if (json === null || json === '') return new Map();
	return new Map(Object.entries(JSON.parse(json) as Record<string, string | null>));
}

/**
 * The terminal installer's seed step, decided by the database itself (its
 * stamp), never by what an earlier run recorded:
 *  - stamped by THIS install: the seed committed in an earlier run (its single
 *    transaction made it whole) — completeFreshInstall converges, so it is
 *    simply run again;
 *  - stamped by another install: refused;
 *  - unstamped and EMPTY (zero user objects): the restore, stamped;
 *  - unstamped and not empty: refused — whatever is there is not this
 *    install's (a backup restored, an earlier install, another tool).
 * Re-checked on EVERY run of the step, fresh or resumed. Without an install id
 * (installDbFromSeed: the suite builder, the seed compiler) a seeded database is
 * refused.
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): mutates the machine (database restore).
 */
export async function installDbFromSeedForInstall(installId: string): Promise<DbRestoreResult> {
	const connection = connFromConfig();
	const db = connection.database;
	const stamp = await installStampOf(connection);
	if (stamp === installId) {
		const version = await seededVersion(connection);
		if (version !== formatVersion(DEDALO_DATA_VERSION)) {
			refuseInstall(
				'install.state_conflict',
				`database '${db}' carries this install's seed stamped ${version ?? 'nothing'}; this engine is ${formatVersion(DEDALO_DATA_VERSION)}`,
			);
		}
		return {
			ok: true,
			msg: `${await completeFreshInstall()} (seed committed by an earlier run — completed)`,
		};
	}
	if (stamp !== null) {
		refuseInstall(
			'install.state_conflict',
			`database '${db}' was seeded by another install (${stamp}) — refusing to touch it`,
		);
	}
	const objects = await userObjectCount(connection);
	if (objects !== 0) {
		refuseInstall(
			'install.state_conflict',
			objects < 0
				? `database '${db}' cannot be inspected — refusing to restore into it`
				: `database '${db}' is not empty (${objects} objects) and was not seeded by this install — refusing to restore into it`,
		);
	}
	await restoreSeed(connection, SEED_DUMP_PATH, installId);
	return { ok: true, msg: await completeFreshInstall() };
}

/** The install lock's key (holdInstallLock): ONE install per database. */
const INSTALL_LOCK_KEY_SQL = "hashtext('dedalo_install')";

/** How many times resetDatabaseToEmpty runs its transaction when it is rolled back as retryable. */
export const RESET_ATTEMPTS = 4;

/**
 * SQLSTATEs after which the reset's transaction ROLLED BACK and may simply run
 * again: deadlock_detected (the server chose it as the victim) and
 * lock_not_available (its lock_timeout elapsed behind another session).
 */
const RETRYABLE_RESET_SQLSTATES: readonly string[] = ['40P01', '55P03'];

/** How long one attempt waits for any single lock before it is a lock timeout (55P03), ms. */
const RESET_LOCK_TIMEOUT_MS = 30000;

/** How long the ended sessions may take to be gone, all together (ms) — loud past it. */
const SESSIONS_GONE_TIMEOUT_MS = 15000;

/**
 * Who may this role signal (mirrors the server's own rule, signalfuncs.c):
 * a backend with a role — never a superuser's unless this role is one — when
 * this role has that role's privileges or pg_signal_backend's; a backend
 * WITHOUT a role (autovacuum and other workers) only as a superuser, or as an
 * autovacuum worker with pg_signal_autovacuum_worker (Postgres 18+; the role is
 * looked up, so an older server answers no). A backend it may not signal is
 * left alone and named — never an error mid-sweep.
 */
const MAY_SIGNAL_SQL = `CASE WHEN a.usesysid IS NULL THEN
      me.rolsuper OR (a.backend_type = 'autovacuum worker'
        AND coalesce(pg_has_role(current_user, to_regrole('pg_signal_autovacuum_worker'), 'USAGE'), false))
    ELSE (me.rolsuper OR NOT coalesce((SELECT r.rolsuper FROM pg_roles r WHERE r.oid = a.usesysid), false))
      AND (pg_has_role(current_user, a.usesysid, 'USAGE') OR pg_has_role(current_user, 'pg_signal_backend', 'USAGE'))
  END`;

/** What endOtherSessions did: the backends it ended, and those it may not signal (named). */
interface SessionSweep {
	ended: number[];
	kept: string[];
}

/**
 * END EVERY OTHER SESSION ON THE TARGET DATABASE before the reset (GATE-1,
 * 2026-10-24: a backend still on the database deadlocked the reset's `DROP
 * EXTENSION pg_trgm CASCADE`; one idle in a transaction makes it wait
 * forever). Only backends whose `datname` IS the target — never another
 * database's — and never this backend, nor the one holding the INSTALL LOCK:
 * every caller holds it (the executor locks before any --abort), so that
 * session is the caller's own and ending it would free the lock mid-reset.
 * Each is signalled with pg_terminate_backend (a backend it may not signal is
 * kept and named — MAY_SIGNAL_SQL), then this waits, bounded, until every
 * ended pid is gone from pg_stat_activity, and refuses loudly if one is not.
 * Whatever such a session was doing rolls back: the database is about to be
 * emptied anyway, and it is this install's (its stamp — checked first).
 */
async function endOtherSessions(conn: DbConnDescriptor): Promise<SessionSweep> {
	// pg_terminate_backend sits in a CASE of the filtered rows' SELECT list (OFFSET 0
	// fences the filter) — never where the planner could call it for a row it may not signal.
	// ONE JSON object, never delimited text: an empty first field must survive the
	// whitespace trims on the way back (runPsql trims stdout — a leading tab separator
	// was eaten, and a kept-only sweep parsed as ended=[NaN]). backend_type is NULL to a
	// role without pg_read_all_stats for another role's backend: named as hidden, never a null entry.
	const run = await runPsqlScript(
		conn,
		`SELECT json_build_object(
		          'ended', coalesce(json_agg(pid ORDER BY pid) FILTER (WHERE signalled IS NOT NULL), '[]'::json),
		          'kept', coalesce(json_agg(pid || ' (' || coalesce(backend_type, 'backend type hidden') || coalesce(', role ' || usename, '') || ')' ORDER BY pid) FILTER (WHERE NOT may_end), '[]'::json))
		   FROM (SELECT pid, backend_type, usename, may_end,
		                CASE WHEN may_end THEN pg_terminate_backend(pid) END AS signalled
		           FROM (SELECT a.pid, a.backend_type, a.usename::text AS usename, coalesce(${MAY_SIGNAL_SQL}, false) AS may_end
		                   FROM pg_stat_activity a CROSS JOIN (SELECT coalesce(bool_or(rolsuper), false) AS rolsuper
		                                                        FROM pg_roles WHERE rolname = current_user) me
		                  WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
		                    AND NOT EXISTS (SELECT 1 FROM pg_locks l
		                                     WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.granted
		                                       AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
		                                       AND l.objsubid = 1
		                                       AND ((l.classid::bigint << 32) | l.objid::bigint) = ${INSTALL_LOCK_KEY_SQL}::bigint)
		                 OFFSET 0) AS others
		         OFFSET 0) AS swept`,
		{ flags: ['-tA'] },
	);
	if (run.exitCode !== 0) {
		refuseInstall(
			'install.step_failed',
			`Cannot end the other sessions on '${conn.database}' before the reset: ${run.stderr}`,
		);
	}
	const sweep = parseSessionSweep(run.stdout, conn.database);
	await waitSessionsGone(conn, sweep.ended);
	return sweep;
}

/**
 * The sweep's JSON answer, checked: every ended pid a positive integer (it is
 * interpolated into SQL by waitSessionsGone), every kept entry a string —
 * anything else refuses loudly, never a guessed parse.
 */
export function parseSessionSweep(stdout: string, database: string): SessionSweep {
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		// refused below
	}
	const { ended, kept } = (parsed ?? {}) as { ended?: unknown; kept?: unknown };
	const pidsOk =
		Array.isArray(ended) && ended.every((pid) => Number.isInteger(pid) && (pid as number) > 0);
	const keptOk = Array.isArray(kept) && kept.every((entry) => typeof entry === 'string');
	if (!pidsOk || !keptOk) {
		refuseInstall(
			'install.step_failed',
			`Cannot read which sessions were ended on '${database}' before the reset (answer: ${JSON.stringify(stdout)}) — nothing was reset`,
		);
	}
	return { ended: ended as number[], kept: kept as string[] };
}

/** Wait (bounded by SESSIONS_GONE_TIMEOUT_MS) until none of `pids` is a backend any more; refuse loudly past it. */
async function waitSessionsGone(conn: DbConnDescriptor, pids: readonly number[]): Promise<void> {
	if (pids.length === 0) return;
	const deadline = Date.now() + SESSIONS_GONE_TIMEOUT_MS;
	let left: string | null = '';
	do {
		left = await scalar(
			conn,
			`SELECT coalesce(string_agg(pid::text, ', ' ORDER BY pid), '') FROM pg_stat_activity WHERE pid IN (${pids.join(',')})`,
		);
		if (left === '') return;
		await Bun.sleep(100);
	} while (Date.now() < deadline);
	refuseInstall(
		'install.step_failed',
		`the session(s) ended on '${conn.database}' before the reset did not go within ${SESSIONS_GONE_TIMEOUT_MS / 1000} s (still there: ${left ?? 'cannot be asked'}) — nothing was reset`,
	);
}

/** Options of resetDatabaseToEmpty. */
export interface ResetDatabaseOptions {
	/**
	 * GATE SEAM (install_db_reset_sessions_native.test.ts): the script one attempt
	 * (1-based) runs, given the reset's own — so a gate can have the SERVER raise
	 * a retryable error inside the real transaction. Absent: the script as is.
	 */
	scriptForAttempt?: (script: string, attempt: number) => string;
	/**
	 * GATE SEAM: how long one attempt waits for any single lock before it is a
	 * lock timeout (55P03), ms — a positive integer. Absent: RESET_LOCK_TIMEOUT_MS.
	 */
	lockTimeoutMs?: number;
}

/**
 * Run the reset's ONE transaction: end the other sessions on the target, run
 * it; a rolled-back retryable failure (RETRYABLE_RESET_SQLSTATES) is run again
 * — sessions ended again first — up to RESET_ATTEMPTS times with a growing
 * pause; anything else, or the last attempt, refuses loudly. Answers every pid
 * it ended and every session it could not.
 */
async function runResetTransaction(
	conn: DbConnDescriptor,
	script: string,
	options: ResetDatabaseOptions,
): Promise<SessionSweep> {
	const total: SessionSweep = { ended: [], kept: [] };
	const scriptFor = options.scriptForAttempt ?? ((as: string) => as);
	for (let attempt = 1; ; attempt++) {
		const sweep = await endOtherSessions(conn);
		total.ended.push(...sweep.ended);
		total.kept = sweep.kept;
		const run = await runPsqlScript(conn, scriptFor(script, attempt), {
			flags: ['--quiet', '-v', 'VERBOSITY=verbose'],
		});
		if (run.exitCode === 0) return total;
		refuseUnlessRetryable(run.stderr, attempt, total.kept);
		await Bun.sleep(250 * 2 ** (attempt - 1));
	}
}

/** The reset attempt failed: refuse loudly unless it is retryable and attempts remain. */
function refuseUnlessRetryable(stderr: string, attempt: number, kept: readonly string[]): void {
	const state = failedSqlState(stderr);
	if (RETRYABLE_RESET_SQLSTATES.includes(state) && attempt < RESET_ATTEMPTS) return;
	const unended = kept.length === 0 ? '' : ` (sessions it may not end: ${kept.join(', ')})`;
	refuseInstall(
		'install.step_failed',
		`Database reset failed (rolled back; SQLSTATE ${state || 'unknown'}, ${attempt} attempts)${unended}: ${stderr}`,
	);
}

/** The reset's per-lock wait (ms): the gate seam's when given — a positive integer, refused otherwise. */
function resetLockTimeoutMs(options: ResetDatabaseOptions): number {
	const ms = options.lockTimeoutMs ?? RESET_LOCK_TIMEOUT_MS;
	if (!Number.isInteger(ms) || ms <= 0) {
		refuseInstall(
			'install.step_failed',
			`reset lock timeout must be a positive integer of ms, got ${ms}`,
		);
	}
	return ms;
}

/** The completed reset's report: the extensions kept, the sessions it ended, those it may not end (named). */
function resetOutcome(
	database: string,
	preexistingExtensions: readonly string[],
	sessions: SessionSweep,
): string {
	const ended =
		sessions.ended.length === 0
			? ''
			: `; ended ${sessions.ended.length} other session(s) on it: pid ${sessions.ended.join(', ')}`;
	const kept =
		sessions.kept.length === 0
			? ''
			: `; left ${sessions.kept.length} session(s) it may not end: ${sessions.kept.join(', ')}`;
	return `database '${database}' reset to empty (extensions kept: ${preexistingExtensions.join(', ') || 'none'}${ended}${kept})`;
}

/**
 * `--abort` ONLY: put the database back to the empty state the preflight
 * recorded — in ONE transaction: every extension the install added (CASCADE),
 * every schema it created, then every remaining relation, routine and type in
 * `public`, and the install stamp removed. The schema `public` itself, its owner
 * and grants stay; the database is never dropped.
 *
 * Only a database carrying THIS install's stamp is reset (checked again inside
 * the reset's own transaction): its objects are the seed's, restored into a
 * database the step proved empty. An unstamped EMPTY database has nothing to
 * reset (a seed that never committed); anything else is refused.
 *
 * OTHER SESSIONS ON IT (GATE-1, 2026-10-24): each attempt first ends every other
 * session on the target database (endOtherSessions — never another database,
 * never the caller's install-lock session), and a deadlock victim or a lock
 * timeout — rolled back — runs again (runResetTransaction), bounded, then fails
 * loudly. Gated in test/unit/install_db_reset_sessions_native.test.ts.
 */
export async function resetDatabaseToEmpty(
	conn: DbConnDescriptor,
	preexistingExtensions: readonly string[],
	installId: string,
	options: ResetDatabaseOptions = {},
): Promise<string> {
	assertInstallId(installId);
	const stamp = await installStampOf(conn);
	if (stamp !== installId) {
		const objects = await userObjectCount(conn);
		if (objects === 0)
			return `database '${conn.database}' holds nothing of this install — nothing to reset`;
		refuseInstall(
			'install.state_conflict',
			`database '${conn.database}' is not stamped by this install (${stamp ?? 'no stamp'}; ${objects} objects) — refusing to reset it`,
		);
	}
	const lockTimeoutMs = resetLockTimeoutMs(options);
	const keep = pgLiteralList(preexistingExtensions) || "''";
	const expected = `${INSTALL_STAMP_PREFIX}${installId}`;
	const sql = `BEGIN;
SET LOCAL lock_timeout = ${pgLiteral(`${lockTimeoutMs}ms`)};
DO $reset$
DECLARE r record;
BEGIN
  IF coalesce((SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d
                WHERE d.datname = current_database()), '') <> ${pgLiteral(expected)} THEN
    RAISE EXCEPTION 'the database is not stamped by this install — refusing to reset it';
  END IF;
  FOR r IN SELECT extname FROM pg_extension WHERE extname NOT IN (${keep}) LOOP
    EXECUTE format('DROP EXTENSION IF EXISTS %I CASCADE', r.extname);
  END LOOP;
  FOR r IN SELECT n.nspname FROM pg_namespace n WHERE ${USER_NAMESPACE} AND n.nspname <> 'public'
             AND ${notExtensionMember('pg_namespace', 'n.oid')} LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', r.nspname);
  END LOOP;
  FOR r IN SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
               AND ${notExtensionMember('pg_class', 'c.oid')} LOOP
    EXECUTE format(CASE r.relkind WHEN 'v' THEN 'DROP VIEW IF EXISTS public.%I CASCADE'
                                  WHEN 'm' THEN 'DROP MATERIALIZED VIEW IF EXISTS public.%I CASCADE'
                                  WHEN 'f' THEN 'DROP FOREIGN TABLE IF EXISTS public.%I CASCADE'
                                  ELSE 'DROP TABLE IF EXISTS public.%I CASCADE' END, r.relname);
  END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'S' AND ${notExtensionMember('pg_class', 'c.oid')} LOOP
    EXECUTE format('DROP SEQUENCE IF EXISTS public.%I CASCADE', r.relname);
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND ${notExtensionMember('pg_proc', 'p.oid')} LOOP
    EXECUTE format('DROP ROUTINE IF EXISTS %s CASCADE', r.sig);
  END LOOP;
  FOR r IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE n.nspname = 'public' AND t.typrelid = 0 AND NOT (t.typcategory = 'A' AND t.typelem <> 0)
               AND ${notExtensionMember('pg_type', 't.oid')} LOOP
    EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
  END LOOP;
  EXECUTE format('COMMENT ON DATABASE %I IS NULL', current_database());
END
$reset$;
COMMIT;`;
	const sessions = await runResetTransaction(conn, sql, options);
	const after = await inspectTargetDatabase(conn);
	if (!after.emptyForInstall) {
		refuseInstall(
			'install.step_failed',
			`Database reset left ${after.userObjectCount} object(s) (e.g. ${after.userObjects.slice(0, 5).join(', ')})`,
		);
	}
	return resetOutcome(conn.database, preexistingExtensions, sessions);
}

/** A held install lock; `release` ends the holding session (the server frees the lock). */
export interface InstallLockHandle {
	release(): Promise<void>;
}

/**
 * ONE INSTALL PER DATABASE, decided by the SERVER: a session advisory lock on
 * the target database, held by a dedicated psql whose stdin this process keeps
 * open. When this process dies — however it dies — psql reads EOF, exits, and
 * Postgres frees the lock. So a crashed run never leaves a lock behind (the
 * stale-file problem of a lock in a container's private dir), and two installs
 * aimed at one database from two private directories cannot both pass the
 * preflight. Answers null when another session holds it.
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): spawns a long-lived database session.
 */
export async function holdInstallLock(
	conn: DbConnDescriptor,
	/** This process's own installer application name (so its preflight does not count the lock). */
	appName: string,
): Promise<InstallLockHandle | null> {
	const child = Bun.spawn(
		[
			resolvePgBinary('psql'),
			`--dbname=${conn.database}`,
			...connArgs(conn),
			'-tAq',
			'-v',
			'ON_ERROR_STOP=1',
		],
		{
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
			env: installSessionEnv(conn, appName),
		},
	);
	child.stdin.write(`SELECT pg_try_advisory_lock(${INSTALL_LOCK_KEY_SQL});\n`);
	await child.stdin.flush();
	const reader = child.stdout.getReader();
	let answer = '';
	while (!answer.includes('\n')) {
		const chunk = await reader.read();
		if (chunk.done) break;
		answer += new TextDecoder().decode(chunk.value);
	}
	reader.releaseLock();
	const release = async (): Promise<void> => {
		await child.stdin.end();
		await child.exited;
	};
	if (answer.trim() !== 't') {
		await release();
		if (answer.trim() === 'f') return null;
		refuseInstall(
			'install.step_failed',
			`Cannot take the install lock on '${conn.database}': ${(await new Response(child.stderr).text()).trim() || 'psql failed'}`,
		);
	}
	return { release };
}
