/**
 * AN EXISTING PROJECT'S DATABASE — the measure and the verdict (existing_target.ts).
 *
 *  A. THE VERDICT, pure: every refusal and every note, one changed fact per case.
 *  B. THE MEASURE, on real scratch databases: a seeded project is accepted and left
 *     untouched; a v6-shaped, a foreign-owned, an occupied and an incomplete one are
 *     each refused for their own reason, and the ownership statements the refusal
 *     prints are RUN and cure it.
 *
 * DB writes only on this gate's own `<prefix><pid>` scratch databases and role,
 * dropped in afterAll and swept on entry (test/helpers/scratch_database.ts).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dirname } from 'node:path';
import { config } from '../../src/config/config.ts';
import { installDbFromSeed } from '../../src/core/install/db_restore.ts';
import {
	inspectProjectDatabase,
	__test as ownershipCommandSeam,
	projectTargetVerdict,
	sizeText,
} from '../../src/core/install/existing_target.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	type DbConnDescriptor,
	osUserArgv,
	pgClientEnv,
	runPsqlScript,
} from '../../src/core/install/pg_exec.ts';
import { databaseProbe } from '../../src/core/install/probes.ts';
import { usableProject } from '../helpers/install_project_state.ts';
import { sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';

const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};

const DB = 'museum';
const problemsOf = (over: Parameters<typeof usableProject>[0]) =>
	projectTargetVerdict(DB, usableProject(over)).problems;

describe('A. the verdict', () => {
	test('a complete project on this version is accepted, with its version and size', () => {
		const verdict = projectTargetVerdict(DB, usableProject());
		expect(verdict.problems).toEqual([]);
		expect(verdict.notes).toEqual(['a Dédalo project on data version 7.0.0 (3.0 GB)']);
	});

	// One changed fact → exactly one refusal, saying this.
	const REFUSED: [string, Parameters<typeof usableProject>[0], string][] = [
		['unreachable server', { target: { reachable: false, exists: false } }, 'could not be reached'],
		['absent', { target: { exists: false } }, 'does not exist'],
		['empty', { target: { emptyForInstall: true } }, 'is empty: it holds no project'],
		['catalog unread', { catalog: null }, 'could not read it'],
		[
			'no Dédalo tables',
			{ catalog: { missingTables: ['matrix_users', 'matrix'] } },
			'not a Dédalo project (missing: matrix_users)',
		],
		[
			'a table of the project missing',
			{ catalog: { missingTables: ['matrix'] }, hasOntology: null, root: null },
			'not complete (missing: matrix)',
		],
		['version unread', { version: null }, 'data version'],
		[
			'version unknown',
			{ version: { state: 'unknown', installed: null, code: '7.0.0' } },
			'could not be read',
		],
		[
			'version ahead',
			{ version: { state: 'ahead', installed: '7.4.0', code: '7.0.0' } },
			'7.4.0, newer than this release (7.0.0)',
		],
		[
			'v6',
			{
				version: { state: 'unreachable', installed: '6.9.1', code: '7.0.0' },
				versionAdvice: 'run the v6 migration first',
			},
			'run the v6 migration first',
		],
		[
			'v6, of another role: its owner is never told to change',
			{
				version: { state: 'unreachable', installed: '6.9.1', code: '7.0.0' },
				versionAdvice: 'run the v6 migration first',
				target: { canStamp: false },
				catalog: { missingTables: ['dd_ontology'], foreignCount: 80 },
				hasOntology: null,
				root: null,
			},
			'run the v6 migration first',
		],
		[
			'a newer version, of another role',
			{
				version: { state: 'ahead', installed: '7.4.0', code: '7.0.0' },
				target: { canStamp: false },
				root: null,
			},
			'newer than this release',
		],
		['ontology empty', { hasOntology: false }, 'has no ontology'],
		['ontology unread', { hasOntology: null }, 'could not be read'],
		['no root user', { root: 'missing' }, 'root user'],
		['root unread', { root: null }, 'root user'],
		['not UTF8', { target: { encoding: 'SQL_ASCII' } }, 'its data must move'],
		['accents do not fold', { target: { foldsAccentedCase: false } }, 'its data must move'],
		['database not owned', { target: { canStamp: false } }, 'does not own the database —'],
		[
			'objects not owned',
			{ catalog: { foreignCount: 2, foreignNames: ['matrix', 'f_unaccent(text)'] } },
			'does not own 2 of its objects (e.g. matrix, f_unaccent(text))',
		],
		['public closed', { catalog: { opensPublic: false } }, 'GRANT USAGE, CREATE ON SCHEMA public'],
		['read-only', { catalog: { readOnly: true } }, 'is read-only'],
		[
			'another schema unreadable',
			{ catalog: { unreadableCount: 1, unreadableSchemas: ['extra'] } },
			'in the schema(s) extra: its backups would fail',
		],
		[
			'extension in another schema',
			{ catalog: { misplacedExtensions: ['unaccent'] } },
			'ALTER EXTENSION "unaccent" SET SCHEMA public;',
		],
		[
			'extension absent from the server',
			{ catalog: { missingExtensions: [{ name: 'pg_trgm', available: false, creatable: false }] } },
			'contrib',
		],
		[
			'extension not creatable',
			{ catalog: { missingExtensions: [{ name: 'pg_trgm', available: true, creatable: false }] } },
			'CREATE EXTENSION "pg_trgm";',
		],
		['sessions unread', { sessions: null }, 'could not be read'],
		[
			'an engine on it',
			{ sessions: [{ pid: 42, user: 'museum', app: 'dedalo' }] },
			'pid 42 museum "dedalo"',
		],
	];
	for (const [name, over, says] of REFUSED) {
		test(`refused: ${name}`, () => {
			const problems = problemsOf(over);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain(says);
			expect(projectTargetVerdict(DB, usableProject(over)).notes).toEqual([]);
		});
	}

	test('rights missing and content unread: the rights are the reason given', () => {
		const problems = problemsOf({
			target: { canStamp: false },
			version: { state: 'unknown', installed: null, code: '7.0.0' },
			hasOntology: null,
			root: 'missing',
		});
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('does not own the database');
	});

	const NOTED: [string, Parameters<typeof usableProject>[0], number | null, string][] = [
		[
			'behind the code',
			{ version: { state: 'pending', installed: '7.0.0', code: '7.1.0' } },
			null,
			'"Update data"',
		],
		['v6 root password', { root: 'legacy' }, null, 'must be converted'],
		['no root password', { root: 'empty' }, null, 'must be set'],
		['an earlier mark', { target: { installStamp: 'abc' } }, null, 'which is not used'],
		['little disk', {}, 1024 ** 3, 'low disk space: 1.0 GB free at /backups'],
	];
	for (const [name, over, free, says] of NOTED) {
		test(`accepted and said: ${name}`, () => {
			const verdict = projectTargetVerdict(
				DB,
				usableProject(over),
				free === null ? null : { dir: '/backups', bytes: free },
			);
			expect(verdict.problems).toEqual([]);
			expect(verdict.notes).toHaveLength(2);
			expect(verdict.notes[1]).toContain(says);
		});
	}

	test('an extension this role can create is no refusal; enough disk is not mentioned', () => {
		const over = {
			catalog: { missingExtensions: [{ name: 'pg_trgm', available: true, creatable: true }] },
		};
		expect(problemsOf(over)).toEqual([]);
		expect(
			projectTargetVerdict(DB, usableProject(), { dir: '/b', bytes: 1024 ** 4 }).notes,
		).toHaveLength(1);
		expect(sizeText(1)).toBe('1 MB');
	});

	test('names from the database reach the terminal inert', () => {
		const [problem] = problemsOf({
			sessions: [{ pid: 1, user: 'a\u001b[31mb', app: 'c\u0007d' }],
			catalog: { foreignCount: 1, foreignNames: ['e\u001b[2Jf'] },
		});
		expect(
			problemsOf({ sessions: [{ pid: 1, user: 'a\u001b[31mb', app: 'c\u0007d' }] })[0],
		).toContain('ab "cd"');
		expect(problem).toContain('e.g. ef)');
	});
});

describe('A2. who the check logs in as, and what a failure says', () => {
	const PEER = {
		route: 'production',
		instance: 'museo',
		service_user: 'dedalo_museo',
		project: 'existing',
		project_source: 'database',
		db_socket: '/var/run/postgresql',
		db_database: 'museo',
		db_username: 'dedalo_museo',
	};
	const askedAs = async (answers: Record<string, unknown>, password: string, exists: boolean) => {
		let user: unknown = null;
		const outcome = await databaseProbe(answers, password, {
			systemUser: () => exists,
			connect: async (posted) => {
				user = posted.db_os_user;
				return { can_connect: false, db_exists: false, msg: 'Cannot connect: peer' };
			},
		});
		return { user, detail: outcome.detail };
	};

	test('peer login on production is tried as the service user; a password, or another route, is not', async () => {
		expect((await askedAs(PEER, '', true)).user).toBe('dedalo_museo');
		expect((await askedAs(PEER, 'pw', true)).user).toBe('');
		expect((await askedAs({ ...PEER, route: 'developer' }, '', true)).user).toBe('');
		const absent = await askedAs(PEER, '', false);
		expect(absent.user).toBe('');
		expect(absent.detail).toContain("the system user 'dedalo_museo'");
		expect(osUserArgv({ ...admin, osUser: 'dedalo_museo' })).toEqual([
			'runuser',
			'-u',
			'dedalo_museo',
			'--',
		]);
		expect(() => osUserArgv({ ...admin, osUser: '-x' })).toThrow();
	});

	test('a database that refuses the login is not called missing', async () => {
		const outcome = await databaseProbe({ ...PEER, route: 'developer' }, 'pw', {
			connect: async () => ({
				can_connect: true,
				db_exists: false,
				refused: 'FATAL: permission denied for database "museo"',
				msg: 'does not exist',
			}),
			inspectProject: async () => usableProject(),
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.detail).toContain('refuses this login: FATAL: permission denied');
		expect(outcome.detail).not.toContain('does not exist');
	});

	test('several problems are numbered, so no separator sticks to a command', async () => {
		const outcome = await databaseProbe({ ...PEER, route: 'developer' }, 'pw', {
			connect: async () => ({ can_connect: true, db_exists: true, msg: 'Connected' }),
			inspectProject: async () =>
				usableProject({
					target: { canStamp: false },
					sessions: [{ pid: 7, user: 'x', app: '' }],
				}),
		});
		expect(outcome.detail).toMatch(/\(1\) .*project_ownership\.sql {3}\(2\) 1 other session/);
	});
});

// ── B. real databases ────────────────────────────────────────────────────────

const PREFIX = 'dedalo_install_adopt_';
const V6_PREFIX = 'dedalo_install_adopt6_';
const PROJECT = `${PREFIX}${process.pid}`;
const V6 = `${V6_PREFIX}${process.pid}`;
const ROLE = `dedalo_install_adopt_role_${process.pid}`;
const project: DbConnDescriptor = { ...admin, database: PROJECT };
const v6: DbConnDescriptor = { ...admin, database: V6 };

async function run(conn: DbConnDescriptor, sql: string): Promise<string> {
	const result = await runPsqlScript(conn, sql, { flags: ['-tA'] });
	expect(result.exitCode, result.stderr).toBe(0);
	return result.stdout.trim();
}

const verdictOn = async (conn: DbConnDescriptor) =>
	projectTargetVerdict(conn.database, await inspectProjectDatabase(conn));

/** Decided at collection: a second role and its databases need a superuser. */
const superuser =
	(
		await runPsqlScript(admin, 'SELECT rolsuper FROM pg_roles WHERE rolname = current_user', {
			flags: ['-tA'],
		})
	).stdout.trim() === 't';
const why = superuser ? '' : ' — SKIPPED: the admin role is no superuser';

describe('B. the measure, on real databases', () => {
	beforeAll(async () => {
		if (!superuser) return;
		await sweepOrphanScratchDatabases(admin, PREFIX);
		await sweepOrphanScratchDatabases(admin, V6_PREFIX);
		for (const db of [PROJECT, V6]) {
			await run(
				admin,
				`CREATE DATABASE "${db}" ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0`,
			);
		}
		await run(admin, `CREATE ROLE "${ROLE}" NOLOGIN`);
		await installDbFromSeed(project);
		await run(
			v6,
			`CREATE TABLE matrix_users (id int, section_id int, section_tipo text, datos jsonb);
			 CREATE TABLE matrix_updates (id int, datos text);
			 CREATE TABLE jer_dd (tipo text);
			 INSERT INTO matrix_updates VALUES (1, '{"dedalo_version":"6.9.1"}');`,
		);
	}, 180000);

	afterAll(async () => {
		if (!superuser) return;
		for (const db of [PROJECT, V6]) {
			await runPsqlScript(admin, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
		}
		await runPsqlScript(admin, `DROP ROLE IF EXISTS "${ROLE}"`);
	});

	test.if(superuser)(
		`a seeded project is accepted, and the check writes nothing${why}`,
		async () => {
			const counters = `SELECT pg_current_xact_id_if_assigned() IS NULL, (SELECT sum(n_tup_ins + n_tup_upd + n_tup_del) FROM pg_stat_user_tables), (SELECT count(*) FROM pg_class), shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()`;
			const before = await run(project, counters);
			const verdict = await verdictOn(project);
			expect(verdict.problems).toEqual([]);
			expect(verdict.notes.join()).toContain('a Dédalo project on data version');
			// The seed has no root password yet: said, not refused.
			expect(verdict.notes.join()).toContain('root has no password');
			expect(await run(project, counters)).toBe(before);
		},
		60000,
	);

	test.if(superuser)(
		`the Database screen gives that verdict for a database in place${why}`,
		async () => {
			const answers = {
				route: 'developer',
				project: 'existing',
				project_source: 'database',
				db_hostname: admin.host,
				db_port: String(admin.port),
				db_socket: admin.socket ?? '',
				db_username: admin.user,
			};
			const good = await databaseProbe({ ...answers, db_database: PROJECT }, admin.password);
			expect(good.ok, good.detail).toBe(true);
			expect(good.detail).toContain('a Dédalo project on data version');
			const old = await databaseProbe({ ...answers, db_database: V6 }, admin.password);
			expect(old.ok).toBe(false);
			expect(old.detail).toContain('6.9.1');
		},
		60000,
	);

	test.if(superuser)(
		`a v6 database — its version in a text column — is refused with the engine's advice alone${why}`,
		async () => {
			const { problems } = await verdictOn(v6);
			expect(problems).toHaveLength(1);
			expect(problems[0]).toContain('v6 → v7 migration');
			expect(problems[0]).toContain('docs/install/migrating_from_v6.md');
		},
		60000,
	);

	test.if(superuser)(
		`an incomplete project: no root user, then a missing table${why}`,
		async () => {
			await run(project, 'UPDATE matrix_users SET section_id = -900 WHERE section_id = -1');
			try {
				expect((await verdictOn(project)).problems.join()).toContain('root user');
			} finally {
				await run(project, 'UPDATE matrix_users SET section_id = -1 WHERE section_id = -900');
			}
			for (const [table, says] of [
				['matrix_updates', 'is not a Dédalo project (missing: matrix_updates)'],
				['matrix_dd', 'is not complete (missing: matrix_dd)'],
			]) {
				await run(project, `ALTER TABLE ${table} RENAME TO scratch_away`);
				try {
					expect((await verdictOn(project)).problems.join()).toContain(says as string);
				} finally {
					await run(project, `ALTER TABLE scratch_away RENAME TO ${table}`);
				}
			}
		},
		60000,
	);

	test.if(superuser)(
		`another client on it is named, and gone once it closes${why}`,
		async () => {
			// A pool of one connection, held open like an engine's.
			const other = new Bun.SQL({
				adapter: 'postgres',
				...(admin.socket
					? { path: `${admin.socket}/.s.PGSQL.${admin.port}` }
					: { hostname: admin.host, port: Number(admin.port) }),
				database: PROJECT,
				username: admin.user,
				password: admin.password,
				max: 1,
				connection: { application_name: 'old_engine' },
			});
			try {
				await other`SELECT 1`;
				const [problem] = (await verdictOn(project)).problems;
				expect(problem).toContain('1 other session(s)');
				expect(problem).toContain('old_engine');
			} finally {
				await other.close();
			}
			expect((await verdictOn(project)).problems).toEqual([]);
		},
		60000,
	);

	test.if(superuser)(
		`a role that owns nothing is refused, and the printed statements cure it${why}`,
		async () => {
			// Every session on it now acts as the plain role, never as the superuser.
			await run(project, 'REVOKE ALL ON SCHEMA public FROM PUBLIC');
			await run(admin, `ALTER DATABASE "${PROJECT}" SET role = '${ROLE}'`);
			const refused = await verdictOn(project);
			expect(refused.problems).toHaveLength(1);
			expect(refused.problems[0]).toContain(`the role '${ROLE}' does not own the database and`);

			await run(admin, `ALTER DATABASE "${PROJECT}" RESET role`);
			const cure = (refused.problems[0] as string).split('superuser: ')[1] as string;
			expect(cure).toBe(ownershipCommandSeam.ownershipCommand(PROJECT, ROLE));
			const shell = Bun.spawnSync(['sh', '-c', cure], {
				env: {
					...pgClientEnv(admin),
					PATH: `${dirname(resolvePgBinary('psql'))}:/usr/bin:/bin`,
					PGHOST: admin.socket || admin.host,
					PGPORT: String(admin.port),
					PGUSER: admin.user,
				},
			});
			expect(shell.exitCode, shell.stderr.toString()).toBe(0);
			await run(admin, `ALTER DATABASE "${PROJECT}" SET role = '${ROLE}'`);
			expect(await run(project, 'SELECT current_user')).toBe(ROLE);
			expect((await verdictOn(project)).problems).toEqual([]);

			// The owner may create a missing trusted extension: no refusal, and it can.
			await run(admin, `ALTER DATABASE "${PROJECT}" RESET role`);
			await run(project, 'DROP EXTENSION btree_gin CASCADE');
			await run(admin, `ALTER DATABASE "${PROJECT}" SET role = '${ROLE}'`);
			const state = await inspectProjectDatabase(project);
			expect(state.catalog?.missingExtensions).toEqual([
				{ name: 'btree_gin', available: true, creatable: true },
			]);
			expect(projectTargetVerdict(PROJECT, state).problems).toEqual([]);
			await run(project, 'CREATE EXTENSION btree_gin');

			// What only a plain role can show: another schema's table, a moved extension, read-only.
			await run(admin, `ALTER DATABASE "${PROJECT}" RESET role`);
			await run(
				project,
				'CREATE SCHEMA extra; CREATE TABLE extra.scratch (id int); ALTER EXTENSION unaccent SET SCHEMA extra;',
			);
			await run(
				admin,
				`ALTER DATABASE "${PROJECT}" SET default_transaction_read_only = on; ALTER DATABASE "${PROJECT}" SET role = '${ROLE}'`,
			);
			const { problems } = await verdictOn(project);
			expect(problems).toHaveLength(3);
			expect(problems.join()).toContain('ALTER EXTENSION "unaccent" SET SCHEMA public;');
			expect(problems.join()).toContain('is read-only');
			expect(problems.join()).toContain('cannot read 1 object(s) in the schema(s) extra');
		},
		60000,
	);
});
