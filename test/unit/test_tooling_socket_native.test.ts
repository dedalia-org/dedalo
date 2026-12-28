/**
 * THE DEVELOPER ROUTE'S TEST TOOLING AND DEV SERVER, as install campaign 3 found
 * them on fresh Ubuntu 26.04 / RHEL 10 machines (package P4). Each case is an
 * OUTCOME — the options a connection is built with, the argv and environment a
 * psql runs with, what a real psql does against a server that asks for a
 * password, the database a failed vector build leaves, the temp dir a run
 * leaves — never a source spelling.
 *
 *  A. C3-12 — the suite reaches PostgreSQL the way the installed .env says:
 *     DB_SOCKET wins over DB_HOST in the preload's existence probe and in the
 *     vector helper (both used to read DB_HOST only: "the test database does
 *     not exist" about one that existed, then 28P01 over TCP).
 *  B. C3-12 — no pg client the suite or the engine starts can prompt: `-w` and
 *     PGCONNECT_TIMEOUT on every argv/env builder, and a REAL psql against a
 *     fake server that demands a password exits by itself (a run once sat ten
 *     minutes at `Password for user dedalo:`).
 *  C. C3-32 — a server without pgvector is refused BEFORE CREATE DATABASE; a
 *     build that fails in the schema had already written its marker and drops
 *     its own database (an unmarked leftover refused its own re-run).
 *  D. C3-31 — the dev TCP listener binds 127.0.0.1 unless SERVER_TCP_HOST says
 *     otherwise (it bound every address, with debug errors on).
 *  E. C3-60 — the unconfigured-media line names no nginx reload on a dev server.
 *  F. C3-65 — the per-run session scratch dir is gone when the process exits.
 *
 * Writes: one scratch vector database (C), dropped by the code under test and
 * again in afterAll; temp dirs under its own TMPDIR, removed.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SQL } from 'bun';
import { TEST_TIMEOUT_FLAG } from '../../scripts/lib/test_flags.ts';
import { TEST_RAG_MARKER_TABLE } from '../../src/ai/rag/test_rag_db.ts';
import { SERVER_KEYS } from '../../src/config/catalog/server.ts';
import { config } from '../../src/config/config.ts';
import { devTcpListener } from '../../src/config/tcp_listener.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	connArgs,
	PG_CONNECT_TIMEOUT_SECONDS,
	pgClientEnv,
} from '../../src/core/install/pg_exec.ts';
import { unconfiguredMediaProtectionNotice } from '../../src/core/media/unconfigured_notice.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { writerRootFiles } from '../helpers/marker_law_census.ts';
import {
	osTmpDir,
	RUN_SCRATCH_MARKER,
	runScratchDir,
	runScratchOwner,
	scratchDir,
	sweepDeadRunScratch,
} from '../helpers/scratch_dir.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { suitePsqlConnArgs, suitePsqlEnv } from '../helpers/suite_pg.ts';
import { suiteRunLockPath } from '../helpers/suite_run_lock.ts';
import { ensureSuiteRagDatabase, ragConnectionOptions } from '../helpers/test_rag_database.ts';
import { testTreeSourceFiles } from '../helpers/test_tree_corpus.ts';
import { connectionTarget } from '../preload/test_database.ts';

const ROOT = resolve(import.meta.dir, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_tooling_gate_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A fake environment: only these keys exist. */
const envOf =
	(values: Record<string, string>) =>
	(key: string): string | undefined =>
		values[key];

/** The installer's .env on a socket-only developer install (C3R5/C3R6). */
const SOCKET_INSTALL = { DB_HOST: 'localhost', DB_PORT: '5432', DB_SOCKET: '/var/run/postgresql' };

describe('A. C3-12: the suite connects over DB_SOCKET when the .env names one', () => {
	test('the preload existence probe dials the socket file, not localhost', () => {
		const target = connectionTarget(envOf(SOCKET_INSTALL));
		expect(target).toMatchObject({ path: '/var/run/postgresql/.s.PGSQL.5432' });
		// Without a socket it is TCP, as before.
		expect(connectionTarget(envOf({ DB_HOST: 'db', DB_PORT: '5433' }))).toEqual({
			hostname: 'db',
			port: 5433,
		});
	});

	test('the vector helper inherits the main socket; its own keys still win', () => {
		expect(ragConnectionOptions('x_rag', envOf(SOCKET_INSTALL))).toMatchObject({
			database: 'x_rag',
			path: '/var/run/postgresql/.s.PGSQL.5432',
		});
		expect(
			ragConnectionOptions(
				'x_rag',
				envOf({
					...SOCKET_INSTALL,
					DEDALO_RAG_DB_SOCKET_CONN: '/tmp',
					DEDALO_RAG_DB_PORT_CONN: '5440',
				}),
			),
		).toMatchObject({ path: '/tmp/.s.PGSQL.5440' });
		const tcp = ragConnectionOptions(
			'x_rag',
			envOf({ ...SOCKET_INSTALL, DEDALO_RAG_DB_HOSTNAME_CONN: 'vectors' }),
		);
		expect(tcp).toMatchObject({ hostname: 'vectors', port: 5432 });
		expect('path' in tcp).toBe(false);
	});

	test('a peer install (empty DB_PASSWORD) sends no password at all', () => {
		expect(
			ragConnectionOptions('x_rag', envOf({ ...SOCKET_INSTALL, DB_PASSWORD: '' })).password,
		).toBe(undefined);
	});
});

/** A fake PostgreSQL server that answers any startup message with "send a cleartext password". */
function passwordDemandingServer(): { port: number; stop: () => void } {
	const listener = Bun.listen({
		hostname: '127.0.0.1',
		port: 0,
		socket: {
			data(socket) {
				// AuthenticationCleartextPassword: 'R', int32 length 8, int32 code 3.
				socket.write(new Uint8Array([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
			},
		},
	});
	return { port: listener.port, stop: () => listener.stop(true) };
}

/** Run argv; kill it after `ms`. Returns whether it ended by itself, and its stderr. */
async function runBounded(argv: string[], env: Record<string, string | undefined>, ms: number) {
	const child = Bun.spawn(argv, { env, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
	let killed = false;
	const timer = setTimeout(() => {
		killed = true;
		child.kill('SIGKILL');
	}, ms);
	const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	clearTimeout(timer);
	return { endedByItself: !killed, code, stderr };
}

let psqlBinary: string | null = null;
try {
	psqlBinary = resolvePgBinary('psql');
} catch {
	console.warn('[test_tooling_socket] no psql on this machine — the real-psql case is SKIPPED');
}

describe('B. C3-12: no pg client prompts for a password', () => {
	test('every argv builder carries -w and every env builder a connect timeout', () => {
		const engine = connArgs({
			database: 'd',
			host: 'localhost',
			port: 5432,
			user: 'u',
			password: '',
		});
		expect(engine).toContain('-w');
		const engineEnv = pgClientEnv({
			database: 'd',
			host: 'h',
			port: 5432,
			user: 'u',
			password: '',
		});
		expect(engineEnv.PGCONNECT_TIMEOUT).toBe(
			process.env.PGCONNECT_TIMEOUT ?? PG_CONNECT_TIMEOUT_SECONDS,
		);
		// RDA-872: the engine's TLS mode, said to every child (libpq's own default is `prefer`)
		expect(engineEnv.PGSSLMODE).toBe(config.db.sslMode);
		expect('PGPASSWORD' in engineEnv && engineEnv.PGPASSWORD === '').toBe(false);

		const suite = suitePsqlConnArgs(envOf(SOCKET_INSTALL), 'dedalo');
		expect(suite).toEqual(['-h', '/var/run/postgresql', '-p', '5432', '-U', 'dedalo', '-w']);
		const suiteEnv = suitePsqlEnv({}, '');
		expect(suiteEnv.PGCONNECT_TIMEOUT).toBe('10');
		expect('PGPASSWORD' in suiteEnv).toBe(false);
		expect(suitePsqlEnv({ PGCONNECT_TIMEOUT: '3' }, 'p')).toMatchObject({
			PGCONNECT_TIMEOUT: '3',
			PGPASSWORD: 'p',
		});
	});

	test.if(psqlBinary !== null)(
		'a REAL psql against a server that demands a password ends by itself, saying so',
		async () => {
			const server = passwordDemandingServer();
			try {
				const conn = {
					database: 'postgres',
					host: '127.0.0.1',
					port: server.port,
					user: 'nobody',
					password: '',
				};
				const { PGPASSWORD: _drop, ...clientEnv } = pgClientEnv(conn);
				// The fake speaks no TLS/GSS negotiation: go straight to the startup message.
				const env = { ...clientEnv, PGSSLMODE: 'disable', PGGSSENCMODE: 'disable' };
				const run = await runBounded(
					[psqlBinary as string, '--dbname=postgres', ...connArgs(conn), '-tAc', 'SELECT 1'],
					env,
					8000,
				);
				expect(run.endedByItself).toBe(true);
				expect(run.code).not.toBe(0);
				expect(run.stderr).toMatch(/no password supplied/);
				// Without -w psql PROMPTS (on a terminal it then waits for ever; with no
				// terminal it prints the prompt and gives up — measured, psql 18).
				expect(run.stderr).not.toContain('Password for user');
			} finally {
				server.stop();
			}
		},
		15_000,
	);
});

describe('C. C3-32: a vector build never leaves an unmarked database', () => {
	const GATE_DB = `zz_tooling_rag_gate_${process.pid}`;
	const adminOptions = () => ({
		...ragConnectionOptions('postgres', (key) => process.env[key]),
		max: 1,
	});
	afterAll(async () => {
		if (!DB_READY) return;
		const admin = new SQL(adminOptions());
		try {
			await admin.unsafe(`DROP DATABASE IF EXISTS "${GATE_DB}" WITH (FORCE)`);
		} finally {
			await admin.end();
		}
	});

	/** A SQL class whose instances answer "no pgvector" and record every statement. */
	function noVectorSql(statements: string[]): typeof SQL {
		function FakeSQL() {
			const tag = (strings: TemplateStringsArray) => {
				statements.push(strings.join('?'));
				return Promise.resolve([]);
			};
			return Object.assign(tag, {
				unsafe: (query: string) => {
					statements.push(query);
					return Promise.resolve([]);
				},
				end: () => Promise.resolve(),
			});
		}
		return FakeSQL as unknown as typeof SQL;
	}

	test('no pgvector: refused naming pgvector, before any CREATE or DROP', async () => {
		const statements: string[] = [];
		const error = await ensureSuiteRagDatabase({
			database: GATE_DB,
			mode: 'rebuild',
			SQL: noVectorSql(statements),
		}).then(
			() => null,
			(caught: unknown) => caught as Error,
		);
		expect(error?.message).toContain('pgvector');
		expect(error?.message).toContain('Nothing was created');
		expect(statements.some((statement) => statement.includes('pg_available_extensions'))).toBe(
			true,
		);
		expect(statements.some((statement) => /CREATE DATABASE|DROP DATABASE/.test(statement))).toBe(
			false,
		);
	});

	test.if(DB_READY)(
		'a schema failure: the marker was already there, and the database is dropped',
		async () => {
			const seen: { markerAtSchema: boolean | null } = { markerAtSchema: null };
			const RealSQL = SQL;
			// Real connections; the vector schema statement fails AFTER peeking at the marker.
			function SchemaFailingSQL(options: ConstructorParameters<typeof SQL>[0]) {
				const real = new RealSQL(options);
				return new Proxy(real, {
					get(target, property, receiver) {
						if (property !== 'unsafe') return Reflect.get(target, property, receiver);
						return async (query: string, ...rest: unknown[]) => {
							if (query.includes('rag_embeddings') && query.length > 500) {
								const rows = await target.unsafe(
									`SELECT to_regclass('public.${TEST_RAG_MARKER_TABLE}') IS NOT NULL AS present`,
								);
								seen.markerAtSchema = (rows as { present: boolean }[])[0]?.present === true;
								throw new Error('planted schema failure');
							}
							return (target.unsafe as (...args: unknown[]) => unknown)(query, ...rest);
						};
					},
				});
			}
			const error = await ensureSuiteRagDatabase({
				database: GATE_DB,
				mode: 'rebuild',
				SQL: SchemaFailingSQL as unknown as typeof SQL,
			}).then(
				() => null,
				(caught: unknown) => caught as Error,
			);
			expect(error?.message).toBe('planted schema failure');
			expect(seen.markerAtSchema).toBe(true);
			const admin = new SQL(adminOptions());
			try {
				const left = await admin`SELECT 1 FROM pg_database WHERE datname = ${GATE_DB}`;
				expect(left.length).toBe(0);
			} finally {
				await admin.end();
			}
		},
		60_000,
	);
});

describe('D. C3-31: the dev listener binds this machine only, unless told otherwise', () => {
	// TLS pinned to null (plain HTTP) in every call: this block is about the
	// ADDRESS, and must not read the machine's SERVER_TCP_TLS_* (a developer-route
	// .env holds a pair). The TLS half is dev_listener_tls_native's.
	test('the catalog default is 127.0.0.1, and an empty value is that default', () => {
		expect(SERVER_KEYS.SERVER_TCP_HOST.default).toBe('127.0.0.1');
		expect(devTcpListener('3600', '', null)).toMatchObject({
			hostname: '127.0.0.1',
			port: 3600,
			url: 'http://localhost:3600/dedalo/core/page/',
			networkReachable: false,
		});
	});

	test('no SERVER_TCP_PORT: no listener (production is socket-only)', () => {
		expect(devTcpListener('', '0.0.0.0', null)).toBeNull();
		expect(devTcpListener('  ', '0.0.0.0', null)).toBeNull();
	});

	test('an operator address is used and flagged as reachable from the network', () => {
		expect(devTcpListener('3600', '0.0.0.0', null)).toMatchObject({
			hostname: '0.0.0.0',
			networkReachable: true,
		});
	});

	test('a server started with the default options is bound to loopback only', () => {
		const options = devTcpListener('0', '', null) as NonNullable<ReturnType<typeof devTcpListener>>;
		const server = Bun.serve({
			hostname: options.hostname,
			port: 0,
			fetch: () => new Response('ok'),
		});
		try {
			expect(server.hostname).toBe('127.0.0.1');
		} finally {
			server.stop(true);
		}
	});
});

describe('E. C3-60: the media line is worded for the server that prints it', () => {
	test('a dev server is not told about the web server; a proxied one is sent to the refresh', () => {
		const dev = unconfiguredMediaProtectionNotice('publication', true);
		expect(dev).not.toMatch(/nginx|reload/i);
		expect(dev).toContain('DEDALO_MEDIA_ACCESS_MODE');
		const proxied = unconfiguredMediaProtectionNotice('publication', false);
		// Both servers serve root's copy (RDA-869): neither follows the engine's files.
		expect(proxied).not.toMatch(/Apache picks this up|nginx -s reload/i);
		expect(proxied, 'no command to run in the Docker stack').toContain('Docker');
		const [, page, title] = /(docs\/\S+\.md), "([^"]+)"/.exec(proxied) ?? [];
		expect(readFileSync(join(import.meta.dir, '../..', page ?? ''), 'utf8')).toContain(
			`\n### ${title}\n`,
		);
	});
});

describe('F. C3-65 / RCY-377: a `bun test` RUN leaves no scratch behind', () => {
	// A REAL child `bun test` — the process kind the suite is (it never emits `exit`,
	// so an exit hook proves nothing: the old leg spawned `bun -e`, where it does fire,
	// while every real run leaked one dedalo_ts_test_sessions-* dir). The child runs
	// from its own directory with its own bunfig, whose ONE preload is the session seam
	// (it owns the run-end drain), and its own TMPDIR. Its test makes every kind of
	// run-end leftover the helpers queue — the session scratch dir, a dev-serve
	// scratch dir, the suite run lock — and reports that each EXISTS during the run.
	/**
	 * The parent's env without the run-end seams (the probe child must queue its OWN) and
	 * without `bun test --parallel`'s worker marker: the child is a run of its own, but a
	 * process carrying BUN_TEST_WORKER_ID locks on behalf of its PARENT and never removes
	 * that lock (suite_run_lock.ts) — inherited, it left the probe's lock behind in every
	 * parallel tier (the CI image's hermetic one) while a serial desk run stayed green.
	 */
	function runEndProbeEnv(): Record<string, string | undefined> {
		const {
			DEDALO_SESSION_DB_PATH: _session,
			DEDALO_TS_STATE_PATH: _state,
			DEDALO_IMAGE_UPDATE_DIR: _imageUpdate,
			DEDALO_UPDATE_RUNS_DIR: _updateRuns,
			DEDALO_SUITE_RUN_LOCK: _runLock,
			BUN_TEST_WORKER_ID: _worker,
			...inherited
		} = process.env;
		return inherited;
	}

	/** A pid that WAS a process and is not one now (a child that already exited). */
	function deadPid(): number {
		const pid = Bun.spawnSync(['true']).pid;
		expect(() => process.kill(pid, 0)).toThrow();
		return pid;
	}

	// The sweep itself, on a planted parent: ONLY a dir of the prefix whose marker names a
	// pid that is gone goes; unmarked, live-owned, own-pid, garbage-marked, other-prefix stay.
	test('sweepDeadRunScratch removes only marked dirs of the prefix whose owner is gone', () => {
		const parent = mkdtempSync(join(scratch, 'sweep_'));
		const dead = deadPid();
		const plant = (name: string, marker: string | null): string => {
			const dir = join(parent, name);
			mkdirSync(dir);
			writeFileSync(join(dir, 'state'), 'x');
			if (marker !== null) writeFileSync(join(dir, RUN_SCRATCH_MARKER), marker);
			return dir;
		};
		const goes = [
			plant('zzpfx_dead1', JSON.stringify({ pid: dead })),
			plant('zzpfx_dead2', JSON.stringify({ pid: dead })),
		];
		const stays = [
			plant('zzpfx_unmarked', null),
			plant('zzpfx_live', JSON.stringify({ pid: process.ppid })),
			plant('zzpfx_own', JSON.stringify({ pid: process.pid })),
			plant('zzpfx_garbage', '{not json'),
			plant('zzpfx_nopid', JSON.stringify({ pid: 'x' })),
			plant('zzother_dead', JSON.stringify({ pid: dead })),
		];
		// a symlink of the prefix to a dead-marked dir is never followed (the target stays)
		const outside = mkdtempSync(join(scratch, 'outside_'));
		writeFileSync(join(outside, RUN_SCRATCH_MARKER), JSON.stringify({ pid: dead }));
		symlinkSync(outside, join(parent, 'zzpfx_link'));
		stays.push(join(parent, 'zzpfx_link'), outside);
		// a dir made by runScratchDir carries THIS process as its owner (and so stays)
		const made = runScratchDir('zzpfx_', parent);
		expect(runScratchOwner(made)).toBe(process.pid);
		stays.push(made);
		expect(sweepDeadRunScratch('zzpfx_', parent).sort()).toEqual(goes.sort());
		expect(goes.filter((dir) => existsSync(dir))).toEqual([]);
		expect(stays.filter((dir) => existsSync(dir))).toEqual(stays);
		// the liveness probe is what decides: told every pid is alive, nothing goes
		const again = plant('zzpfx_dead3', JSON.stringify({ pid: dead }));
		expect(sweepDeadRunScratch('zzpfx_', parent, () => true)).toEqual([]);
		expect(existsSync(again)).toBe(true);
		// a parent that does not exist is no error
		expect(sweepDeadRunScratch('zzpfx_', join(parent, 'absent'))).toEqual([]);
		rmSync(parent, { recursive: true, force: true });
	});

	test('the session dir, a dev-serve dir and the suite run lock are gone after the run', () => {
		const own = mkdtempSync(join(scratch, 'run_'));
		const tmp = join(own, 'tmp');
		mkdirSync(tmp);
		writeFileSync(
			join(own, 'bunfig.toml'),
			`[test]\npreload = [${JSON.stringify(join(ROOT, 'test/preload/session_db.ts'))}]\n`,
		);
		writeFileSync(
			join(own, 'leftovers.test.ts'),
			[
				"import { expect, test } from 'bun:test';",
				"import { existsSync } from 'node:fs';",
				"import { dirname } from 'node:path';",
				`import { devServeSocket } from ${JSON.stringify(join(ROOT, 'test/helpers/dev_serve_isolation.ts'))};`,
				`import { acquireSuiteRunLock, suiteRunLockPath } from ${JSON.stringify(join(ROOT, 'test/helpers/suite_run_lock.ts'))};`,
				"test('leftovers', () => {",
				'	const session = dirname(String(process.env.DEDALO_SESSION_DB_PATH));',
				'	const serve = dirname(devServeSocket());',
				`	const lockDir = ${JSON.stringify(join(own, 'locks'))};`,
				"	acquireSuiteRunLock('zz_run_end_probe', 'run-end probe', { dir: lockDir });",
				"	const lock = suiteRunLockPath('zz_run_end_probe', lockDir);",
				'	console.log(`REPORT ${JSON.stringify({ session, serve, lock, during: [session, serve, lock].map((p) => existsSync(p)) })}`);',
				'	expect(1).toBe(1);',
				'});',
			].join('\n'),
		);
		// A KILLED earlier run's dirs (marked, owner pid gone) must be swept by this run;
		// a LIVE run's, an unmarked one and another prefix's must survive it.
		const dead = deadPid();
		const plant = (name: string, owner: number | null): string => {
			const dir = join(tmp, name);
			mkdirSync(dir);
			writeFileSync(join(dir, 'state'), 'x');
			if (owner !== null)
				writeFileSync(join(dir, RUN_SCRATCH_MARKER), JSON.stringify({ pid: owner }));
			return dir;
		};
		const killed = [plant('dedalo_ts_test_sessions-zzdead1', dead), plant('zzserve_zzdead2', dead)];
		const kept = [
			plant('dedalo_ts_test_sessions-zzlive1', process.pid),
			plant('zzserve_zzunmarked', null),
			plant('zzother_zzdead3', dead),
		];
		const run = Bun.spawnSync(
			[process.execPath, 'test', TEST_TIMEOUT_FLAG, './leftovers.test.ts'],
			{
				cwd: own,
				env: {
					// The run's configuration (on a desk ../private/.env holds it; in the CI image the
					// required keys are PROCESS env, so a child without them dies at config load) —
					// minus every seam the child's own preload must make itself.
					...runEndProbeEnv(),
					TMPDIR: tmp,
					// The helpers' import graph configures the SQL pool (never connected here): it is
					// aimed at THIS run's suite database, which is what a test process must name (rule
					// 9 of test_db_marker_tripwire). No session/state path: the seam must make its own.
					DEDALO_TEST_DATABASE: String(process.env.DEDALO_TEST_DATABASE),
					DB_NAME: String(process.env.DEDALO_TEST_DATABASE),
					DEDALO_DATABASE_CONN: String(process.env.DEDALO_TEST_DATABASE),
				},
			},
		);
		const output = new TextDecoder().decode(run.stdout) + new TextDecoder().decode(run.stderr);
		expect(run.exitCode, output).toBe(0);
		const line = output.split('\n').find((entry) => entry.startsWith('REPORT '));
		const report = JSON.parse(line?.slice('REPORT '.length) ?? '{}') as {
			session?: string;
			serve?: string;
			lock?: string;
			during?: boolean[];
		};
		// Each was made for the run — under this child's TMPDIR / lock dir (anti-vacuity) ...
		expect(report.during).toEqual([true, true, true]);
		expect(String(report.session).startsWith(tmp)).toBe(true);
		expect(String(report.serve).startsWith(tmp)).toBe(true);
		// ... and none is left once the run has ended.
		expect(
			[report.session, report.serve, report.lock].filter((p) => existsSync(String(p))),
		).toEqual([]);
		// The killed runs' dirs are gone, the others untouched (then removed here).
		expect(killed.filter((dir) => existsSync(dir))).toEqual([]);
		expect(kept.filter((dir) => existsSync(join(dir, 'state')))).toEqual(kept);
		for (const dir of kept) rmSync(dir, { recursive: true, force: true });
		// The child's TMPDIR holds nothing else either: rmdir removes only an EMPTY directory
		// (ENOTEMPTY names a leftover the three probes above do not know about).
		expect(() => rmdirSync(tmp)).not.toThrow();
	}, 60_000);

	/**
	 * EVERY folder a test makes, whoever made it and however the test ended (run_tmp.ts): the
	 * run has a temp directory of its own. The child's one test makes a folder through the
	 * helper, one through a bare mkdtemp, one nobody can enter and one from a child process,
	 * FAILS, and nothing of it may outlive the run.
	 */
	test.each(['TMPDIR', 'TMP'])(
		'whatever a FAILING test leaves in the temp directory (%s) goes with its run',
		(named) => {
			const own = mkdtempSync(join(scratch, 'left_'));
			// a short one: a run keeps its directory in the temp dir it was given while that fits
			const tmp = scratchDir('left', { parent: '/tmp', realpath: true });
			const preloads = ['run_tmp', 'session_db'].map((name) =>
				join(ROOT, `test/preload/${name}.ts`),
			);
			writeFileSync(join(own, 'bunfig.toml'), `[test]\npreload = ${JSON.stringify(preloads)}\n`);
			writeFileSync(
				join(own, 'left.test.ts'),
				[
					"import { expect, test } from 'bun:test';",
					"import { execFileSync } from 'node:child_process';",
					"import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';",
					"import { tmpdir } from 'node:os';",
					"import { join } from 'node:path';",
					`import { osTmpDir, scratchDir } from ${JSON.stringify(join(ROOT, 'test/helpers/scratch_dir.ts'))};`,
					"test('left', () => {",
					"	const bare = mkdtempSync(join(tmpdir(), 'zz-bare-'));",
					"	writeFileSync(join(bare, 'spill'), 'x');",
					"	const shut = scratchDir('zz_shut');",
					"	writeFileSync(join(shut, 'spill'), 'x');",
					'	chmodSync(shut, 0o000);',
					"	const child = execFileSync('sh', ['-c', 'mktemp -d \"$TMPDIR/zz-child.XXXXXX\"']).toString().trim();",
					"	console.log(`REPORT ${JSON.stringify({ os: osTmpDir(), own: tmpdir(), made: [bare, shut, child, scratchDir('zz_own')] })}`);",
					'	expect(1).toBe(2);',
					'});',
				].join('\n'),
			);
			const dead = join(tmp, 'ddt_zzdead');
			mkdirSync(dead);
			writeFileSync(join(dead, RUN_SCRATCH_MARKER), JSON.stringify({ pid: deadPid() }));
			// made again by a child that outlived its run: no marker. The young one may be a run starting.
			const remade = join(tmp, 'ddt_zzremade');
			const young = join(tmp, 'ddt_zzyoung');
			for (const dir of [remade, young]) mkdirSync(join(dir, 'store'), { recursive: true });
			utimesSync(remade, new Date(0), new Date(0));

			const run = Bun.spawnSync([process.execPath, 'test', TEST_TIMEOUT_FLAG, './left.test.ts'], {
				cwd: own,
				// a TMPDIR of the child's own: it is a run by itself, not part of this one
				// (a machine may name its temp dir in TMP alone: the run lock is looked for there too)
				env: { ...runEndProbeEnv(), TMPDIR: undefined, [named]: tmp },
			});
			const output = new TextDecoder().decode(run.stdout) + new TextDecoder().decode(run.stderr);
			const line = output.split('\n').find((entry) => entry.startsWith('REPORT '));
			expect(line, output).toBeDefined();
			const report = JSON.parse(line?.slice('REPORT '.length) ?? '{}') as {
				os?: string;
				own: string;
				made: string[];
			};
			expect(run.exitCode, 'the test failed, as it must').not.toBe(0);
			expect(report.os).toBe(tmp);
			expect(report.made.map((dir) => dir.startsWith(`${report.own}/`))).toEqual(
				report.made.map(() => true),
			);
			expect(existsSync(report.own)).toBe(false);
			// a killed run's directory went too, and nothing else is there
			expect(report.own.startsWith(`${tmp}/`)).toBe(true);
			expect([dead, remade, young].map((dir) => existsSync(dir))).toEqual([false, false, true]);
			rmSync(young, { recursive: true });
			expect(() => rmdirSync(tmp)).not.toThrow();
		},
		60_000,
	);

	test('this run is inside its own temp directory, and shares only its lock', () => {
		expect(tmpdir()).toBe(String(process.env.DEDALO_TEST_RUN_TMP));
		expect(runScratchOwner(tmpdir())).not.toBeNull();
		expect(osTmpDir()).not.toBe(tmpdir());
		expect(suiteRunLockPath('run_tmp_gate').startsWith(`${osTmpDir().replace(/\/$/, '')}/`)).toBe(
			true,
		);
	});

	// THE CLASS, not only the three sites above: no test source hangs a cleanup on process
	// 'exit' / 'beforeExit' (dead under `bun test`) — run_end.ts is the ONE door. Every .ts
	// under test/ (gates, helpers, preloads) and src/core/test_data/; the only others are
	// CHILD-PROCESS sources (`bun run`, where 'exit' fires), each named with its reason.
	test('no run-end cleanup outside test/helpers/run_end.ts hangs on process exit (class census)', () => {
		const EXIT_HOOK =
			/\bprocess\s*(?:\.\s*|\[\s*['"`])(?:on|once|addListener|prependListener|prependOnceListener)(?:['"`]\s*\])?\s*\(\s*['"`](?:exit|beforeExit)['"`]/;
		// EXACT PER OCCURRENCE: how many hook spellings each allowed file carries — a real
		// hook added beside the sanctioned text is one more, and red.
		const ALLOWED: Readonly<Record<string, { count: number; reason: string }>> = {
			'test/helpers/run_end.ts': {
				count: 1,
				reason: 'THE DOOR: drains the run-end queue on exit too (bun -e / scripts).',
			},
			'test/fixtures/install_tui_restore_fixture.ts': {
				count: 1,
				reason:
					"a CHILD script (`bun run`), not a test: it records the terminal's raw mode at its own process exit, which `bun run` emits.",
			},
			'test/unit/install_host_privilege_tripwire.test.ts': {
				count: 1,
				reason:
					'the hook is TEXT it writes into a preload for a spawned `bun run` child (the module-registry dump at that process exit), not a hook of this test process.',
			},
			'test/unit/test_tooling_socket_native.test.ts': {
				count: 3,
				reason:
					'THIS census: the banned shapes appear as its own three anti-vacuity strings (the comment-shaped one is a string, which stripComments keeps).',
			},
		};
		const EVERY_HOOK = new RegExp(EXIT_HOOK.source, 'g');
		const hooksIn = (file: string): number =>
			[...stripComments(readFileSync(resolve(ROOT, file), 'utf8')).matchAll(EVERY_HOOK)].length;
		const files = [
			...testTreeSourceFiles(),
			...writerRootFiles().filter((file) => file.startsWith('src/core/test_data/')),
		];
		expect(files.length).toBeGreaterThan(1000);
		const hooked = files.filter((file) => hooksIn(file) > 0);
		expect(
			hooked.filter((file) => ALLOWED[file] === undefined),
			"These register cleanup on process 'exit', which `bun test` never emits — use atRunEnd (test/helpers/run_end.ts)",
		).toEqual([]);
		// EXACT: an allowance that no longer hooks is stale; one hook more than allowed is red
		expect(Object.fromEntries(Object.keys(ALLOWED).map((file) => [file, hooksIn(file)]))).toEqual(
			Object.fromEntries(Object.entries(ALLOWED).map(([file, row]) => [file, row.count])),
		);
		for (const row of Object.values(ALLOWED)) expect(row.reason.length).toBeGreaterThan(40);
		// anti-vacuity: the pattern fires on the banned shapes and not on a comment
		expect(EXIT_HOOK.test("process.on('beforeExit', () => rmSync(dir))")).toBe(true);
		expect(EXIT_HOOK.test("process['once']('exit', clean)")).toBe(true);
		expect(EXIT_HOOK.test(stripComments("// process.once('exit', clean)\n"))).toBe(false);
	});
});
