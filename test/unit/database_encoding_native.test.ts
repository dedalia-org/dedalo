/**
 * RCY-122 gate — ONE encoding policy at every door (database_encoding.ts): a
 * database that is not UTF8 is refused by the installer's target preflight AND by
 * the server's boot.
 *
 * Built situation, never the ambient database: a scratch database
 * `<suite db>_enc_scratch` (one per suite lane, so concurrent lanes on one cluster
 * never drop each other's) created `TEMPLATE template0 ENCODING 'SQL_ASCII'` (the
 * default of a cluster initialised under LANG=C) on the local PostgreSQL, dropped
 * after (and dropped first, for a predecessor killed before its afterAll).
 *
 *  A. the policy (pure): UTF8 passes; SQL_ASCII / LATIN1 / unread are refused;
 *     what the Database screen tells an operator to type carries the clause;
 *  B. the INSTALL door: inspectTargetDatabase MEASURES the scratch database's
 *     encoding, and freshTargetProblems (the run's refusal and the Database
 *     screen's probe — one function) refuses it — while the suite database
 *     (UTF8) draws no encoding problem (the control);
 *  B2. THE LETTERS (RDA-187, owner ruling 2026-12-23): the same door measures
 *     `lower('É') = 'é'` on a UTF8 database of the plain C locale and refuses it; a
 *     database created exactly as the installer creates or prints it passes;
 *  C. the BOOT door: a child process running the real boot check
 *     (database_encoding_boot.ts refuseBootOnNonUtf8Database, the engine pool,
 *     DB_NAME pointed at the scratch database) exits 78 naming SQL_ASCII; the
 *     same child on the suite database returns (the control);
 *  C2. the SERVER's boot (src/server.ts startServer, the real entry — C7a doing
 *     C2's server.ts site for RCY-122): a smoke-boot child on the SQL_ASCII
 *     database exits 78 with the encoding refusal and binds no listener; unwired,
 *     that child would boot and serve /health — red. Its place (after the
 *     writable-roots check, before the dev-listener check, the boot marker and
 *     every writer) is a SOURCE-ORDER PIN: those writers cannot run in a test
 *     child without writing to this tree;
 *  D. an unreachable / hung database is NOT refused (the fault-tolerant boot).
 *
 * Read-only over the suite database — refused unless it carries the
 * dedalo_test_marker (assertTestDatabase); the only write is CREATE/DROP of the
 * scratch database. The suite role creates databases (test:db:setup does): a
 * scratch database that cannot be built FAILS the run, never skips a leg.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { config } from '../../src/config/config.ts';
import { liveProcessEnv } from '../../src/config/env.ts';
import {
	CREATE_DATABASE_ENCODING_CLAUSE,
	databaseEncodingProblem,
} from '../../src/core/install/database_encoding.ts';
import {
	bootDatabaseEncodingRefusal,
	encodingCheckedRead,
	type MeasuredEncoding,
	withEncodingRecheck,
} from '../../src/core/install/database_encoding_boot.ts';
import {
	inspectTargetDatabase,
	type TargetDatabaseState,
} from '../../src/core/install/db_restore.ts';
import { freshTargetProblems } from '../../src/core/install/fresh_target.ts';
import { type DbConnDescriptor, runPsql } from '../../src/core/install/pg_exec.ts';
import { NOTICE_TEXT } from '../../src/core/install/screen_text.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { DataVersionState } from '../../src/core/update/boot_state.ts';
import { type BootSchemaSeams, runBootSchemaPreamble } from '../../src/core/update/run/boot.ts';
import { emptyTarget } from '../helpers/install_fake_executor.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const ROOT = join(import.meta.dir, '..', '..');
const SCRATCH_DB = `${config.db.database}_enc_scratch`;
const FOLD_DB = `${config.db.database}_fold_scratch`;
/** An empty, ownable UTF8 target: only its letters are in question. */
const EMPTY_UTF8: TargetDatabaseState = emptyTarget();

const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};
const scratch: DbConnDescriptor = { ...admin, database: SCRATCH_DB };
/** The suite database bun test is repointed to (test/preload/test_database.ts). */
const suite: DbConnDescriptor = { ...admin, database: config.db.database };

beforeAll(async () => {
	// The suite database must SAY it is one (the marker), whatever it is named.
	await assertTestDatabase('database_encoding_native');
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`]);
	// LC_COLLATE/LC_CTYPE 'C': SQL_ASCII is accepted with any locale only for a
	// superuser; the C locale makes the situation buildable by a createdb role too.
	const created = await runPsql(admin, [
		'-c',
		`CREATE DATABASE "${SCRATCH_DB}" TEMPLATE template0 ENCODING 'SQL_ASCII' LC_COLLATE 'C' LC_CTYPE 'C'`,
	]);
	// Loud, never a skip: legs B and C ARE the RCY-122 refusal.
	expect(created.exitCode, `cannot build the SQL_ASCII scratch database: ${created.stderr}`).toBe(
		0,
	);
}, 60000);

afterAll(async () => {
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`]);
}, 60000);

describe('A. the encoding policy (pure)', () => {
	test('UTF8 passes; SQL_ASCII, LATIN1 and an unread encoding are refused, naming what was measured', () => {
		expect(databaseEncodingProblem('db', 'UTF8')).toBeNull();
		expect(databaseEncodingProblem('db', 'SQL_ASCII')).toContain('its encoding is SQL_ASCII');
		expect(databaseEncodingProblem('db', 'LATIN1')).toContain('its encoding is LATIN1');
		expect(databaseEncodingProblem('db', null)).toContain('could not be read');
	});

	test('the Database screen tells the operator to create the database UTF8 from template0', () => {
		expect(CREATE_DATABASE_ENCODING_CLAUSE).toBe(
			"ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0",
		);
		expect(NOTICE_TEXT.databasePrerequisite).toContain(CREATE_DATABASE_ENCODING_CLAUSE);
	});

	test('every `createdb` of the manual makes such a database, the vector one included (RDA-1745)', () => {
		const root = join(import.meta.dir, '../..');
		// The v6 page rehearses a restore on the v6 host, whose PostgreSQL may have no
		// builtin locale provider: a throw-away database, never a Dédalo v7 one.
		const pages = [...new Glob('docs/**/*.md').scanSync({ cwd: root })].filter(
			(page) => page !== 'docs/install/migrating_from_v6.md',
		);
		const commands = pages.flatMap((page) =>
			readFileSync(join(root, page), 'utf8')
				.split('\n')
				.filter((line) => /^\s*(sudo -u \S+ )?createdb\s/.test(line))
				.map((line) => `${page}: ${line.trim()}`),
		);
		const clause = /createdb -E UTF8 --locale-provider=builtin --locale=C\.UTF-8 -T template0 /;
		expect(commands.length).toBeGreaterThan(1);
		expect(commands.filter((line) => !clause.test(line))).toEqual([]);
		expect(commands.some((line) => line.endsWith(` ${CONFIG_CATALOG.RAG_DB_NAME?.default}`))).toBe(
			true,
		);
	});
});

/** The encoding sentence among a target's problems, or undefined. */
function encodingSentence(db: string, target: TargetDatabaseState): string | undefined {
	return freshTargetProblems(db, target).find((problem) => problem.includes('is not UTF8'));
}

describe('A2. the remedy fits the target (pure, RCY-122 review)', () => {
	const base: TargetDatabaseState = {
		reachable: true,
		exists: true,
		emptyForInstall: true,
		userObjectCount: 0,
		userObjects: [],
		extensions: [],
		seedRestoreRunning: null,
		seedRestoreInstallId: null,
		installSessions: [],
		installStamp: null,
		canStamp: true,
		encoding: 'SQL_ASCII',
		foldsAccentedCase: false,
	};
	test('a POPULATED non-UTF8 target is refused first as not empty, and nothing tells the operator to drop it', () => {
		const populated = {
			...base,
			emptyForInstall: false,
			userObjectCount: 3,
			userObjects: ['a', 'b', 'c'],
		};
		const problems = freshTargetProblems('museum', populated);
		expect(problems[0]).toContain("database 'museum' is not empty");
		expect(problems.join(' ')).not.toContain('drop it');
		expect(problems.join(' ')).toContain('its data must move');
	});
	test('an UNREAD encoding is no reason to drop: it says to check access', () => {
		const problems = freshTargetProblems('museum', { ...base, encoding: null });
		expect(problems[0]).toContain('its encoding could not be read');
		expect(problems.join(' ')).not.toContain('drop it');
	});
	test('control: an EMPTY measured SQL_ASCII target gets the drop-and-create remedy', () => {
		const [first] = freshTargetProblems('museum', base);
		expect(first).toContain('drop it and create it again');
		expect(first).toContain(CREATE_DATABASE_ENCODING_CLAUSE);
	});
});

describe('B. the install door refuses a SQL_ASCII target', () => {
	test('inspectTargetDatabase measures SQL_ASCII; freshTargetProblems refuses it FIRST, with the CREATE DATABASE that fixes it', async () => {
		const target = await inspectTargetDatabase(scratch);
		expect(target.exists).toBe(true);
		// Empty and stampable: the encoding is the ONLY reason it is refused.
		expect(target.emptyForInstall).toBe(true);
		expect(target.canStamp).toBe(true);
		expect(target.encoding).toBe('SQL_ASCII');
		const [first] = freshTargetProblems(SCRATCH_DB, target);
		expect(first).toContain(`database '${SCRATCH_DB}' is not UTF8 (its encoding is SQL_ASCII)`);
		expect(first).toContain(CREATE_DATABASE_ENCODING_CLAUSE);
	}, 30000);

	test('control: the suite database (UTF8) is measured UTF8 and draws no encoding problem', async () => {
		const target = await inspectTargetDatabase(suite);
		expect(target.encoding).toBe('UTF8');
		expect(encodingSentence(suite.database, target)).toBeUndefined();
	}, 30000);
});

describe('B2. the install door asks whether accented capitals fold (RDA-187)', () => {
	const build = async (clause: string): Promise<TargetDatabaseState> => {
		const drop = ['-c', `DROP DATABASE IF EXISTS "${FOLD_DB}" WITH (FORCE)`];
		await runPsql(admin, drop);
		try {
			const made = await runPsql(admin, ['-c', `CREATE DATABASE "${FOLD_DB}" ${clause}`]);
			expect(made.exitCode, made.stderr).toBe(0);
			return await inspectTargetDatabase({ ...admin, database: FOLD_DB });
		} finally {
			await runPsql(admin, drop);
		}
	};

	test('a UTF8 database of the plain C locale is refused, explained, with the CREATE DATABASE that fixes it', async () => {
		const target = await build(
			"ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C' TEMPLATE template0",
		);
		expect({ encoding: target.encoding, folds: target.foldsAccentedCase }).toEqual({
			encoding: 'UTF8',
			folds: false,
		});
		const problems = freshTargetProblems(FOLD_DB, target);
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain("lower('É') does not give 'é'");
		expect(problems[0]).toContain(`drop it and create it again: CREATE DATABASE ${FOLD_DB}`);
		expect(problems[0]).toContain(CREATE_DATABASE_ENCODING_CLAUSE);
	}, 60000);

	test('the database the installer creates, and tells an operator to create, folds and is accepted', async () => {
		const target = await build(CREATE_DATABASE_ENCODING_CLAUSE);
		expect(target.foldsAccentedCase).toBe(true);
		expect(freshTargetProblems(FOLD_DB, target)).toEqual([]);
	}, 60000);

	test('the shipped stacks initialise their cluster with the same encoding and locale', () => {
		const [, encoding, provider, locale] =
			/^ENCODING '(\S+)' LOCALE_PROVIDER (\S+) LOCALE '(\S+)' TEMPLATE template0$/.exec(
				CREATE_DATABASE_ENCODING_CLAUSE,
			) as RegExpExecArray;
		for (const file of ['docker-compose.yml', 'docker-compose.simple.yml']) {
			const stack = Bun.YAML.parse(readFileSync(join(ROOT, file), 'utf8')) as {
				services: { postgres: { environment: Record<string, string> } };
			};
			expect(stack.services.postgres.environment.POSTGRES_INITDB_ARGS, file).toBe(
				`--encoding=${encoding} --locale-provider=${provider} --locale=${locale}`,
			);
		}
	});

	test('unread is no reason to drop anything; a populated one is told to move its data', () => {
		const base = { ...EMPTY_UTF8, foldsAccentedCase: null };
		const [unread] = freshTargetProblems('museum', base);
		expect(unread).toContain('could not be read');
		expect(unread).not.toContain('drop it');
		const populated = freshTargetProblems('museum', {
			...base,
			foldsAccentedCase: false,
			emptyForInstall: false,
			userObjectCount: 1,
			userObjects: ['a'],
		});
		expect(populated[0]).toContain('is not empty');
		expect(populated.join(' ')).not.toContain('drop it');
	});
});

/** Run the real boot check in a child whose engine pool points at `database`. */
function bootCheckChild(database: string): { exitCode: number; stdout: string; stderr: string } {
	const script = [
		`import { refuseBootOnNonUtf8Database } from ${JSON.stringify(join(ROOT, 'src/core/install/database_encoding_boot.ts'))};`,
		'await refuseBootOnNonUtf8Database();',
		"console.log('boot-check-passed');",
		'process.exit(0);',
	].join('\n');
	const run = Bun.spawnSync([process.execPath, '-e', script], {
		cwd: ROOT,
		env: { ...liveProcessEnv(), DB_NAME: database },
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	return {
		exitCode: run.exitCode ?? -1,
		stdout: run.stdout.toString(),
		stderr: run.stderr.toString(),
	};
}

describe('C. the boot door refuses a SQL_ASCII database', () => {
	test('the boot check on the SQL_ASCII database exits 78 and names the encoding', () => {
		const run = bootCheckChild(SCRATCH_DB);
		expect(run.stdout).not.toContain('boot-check-passed');
		expect(run.exitCode, run.stderr).toBe(78);
		expect(run.stderr).toContain('[boot] REFUSED');
		expect(run.stderr).toContain(
			`database '${SCRATCH_DB}' is not UTF8 (its encoding is SQL_ASCII)`,
		);
	}, 60000);

	test('control: the same boot check on the suite database (UTF8) returns', () => {
		const run = bootCheckChild(suite.database);
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.stdout).toContain('boot-check-passed');
	}, 60000);
});

describe('C2. the server boot itself refuses it (src/server.ts startServer, RCY-122)', () => {
	test('startServer on the SQL_ASCII database exits 78 naming the encoding — no listener, no boot marker', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dd-enc-boot-'));
		const socket = join(dir, 'engine.sock');
		const script = [
			`const { startServer } = await import(${JSON.stringify(join(ROOT, 'src/server.ts'))});`,
			'await startServer();',
			"console.log('server-started');",
		].join('\n');
		try {
			const run = Bun.spawnSync([process.execPath, '-e', script], {
				cwd: ROOT,
				// smoke boot: READ-ONLY by construction even if the refusal were gone
				env: {
					...liveProcessEnv(),
					DB_NAME: SCRATCH_DB,
					SERVER_UNIX_SOCKET: socket,
					DEDALO_SMOKE_BOOT: 'true',
				},
				stdout: 'pipe',
				stderr: 'pipe',
				timeout: 60_000,
			});
			const stderr = run.stderr.toString();
			expect(run.stdout.toString()).not.toContain('server-started');
			expect(run.exitCode, stderr).toBe(78);
			expect(stderr).toContain('[boot] REFUSED');
			expect(stderr).toContain(`database '${SCRATCH_DB}' is not UTF8 (its encoding is SQL_ASCII)`);
			// refused before the listener (nothing bound). The boot MARKER is not measurable
			// here: a smoke boot never writes it (server.ts), and a non-smoke child would run
			// the real boot writers on this tree — the order before it is the pin below.
			expect(existsSync(socket)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 90000);

	// SOURCE-ORDER PIN (spelling, not outcome — named as such): the runtime leg above
	// proves the refusal happens and before the listener; the boot writers between the
	// two cannot be exercised without writing to this tree.
	test('the order (source pin): after the writable-roots check, before the dev listener and every boot writer', () => {
		const source = readFileSync(join(ROOT, 'src/server.ts'), 'utf8');
		const body = source.slice(source.indexOf('export async function startServer()'));
		const at = (needle: string) => {
			const index = body.indexOf(needle);
			expect(index, needle).toBeGreaterThan(-1);
			return index;
		};
		const encoding = at('await refuseBootOnNonUtf8Database()');
		expect(at('refuseBootOutsideWritableRoots();')).toBeLessThan(encoding);
		for (const later of [
			'await resolveDevListenerOrRefuse()',
			'await writeBootMarker(',
			// every listener binds through these two doors (the holding listener the
			// preamble raises, then the real one) — pinned in install_state_boot
			'bootHoldFor(',
			'bindSocketListener(',
			'startOnlineMigrations()',
		])
			expect(at(later), later).toBeGreaterThan(encoding);
	});
});

describe('D. an unreachable database is not refused (fault-tolerant boot)', () => {
	test('a read that answers nothing, or hangs past the bound, boots; a measured LATIN1 refuses', async () => {
		expect(await bootDatabaseEncodingRefusal(async () => null)).toBeNull();
		const hung = () => new Promise<null>(() => undefined);
		expect(await bootDatabaseEncodingRefusal(hung, 50)).toBeNull();
		const latin1 = await bootDatabaseEncodingRefusal(async () => ({
			database: 'museum',
			encoding: 'LATIN1',
		}));
		expect(latin1).toContain("database 'museum' is not UTF8 (its encoding is LATIN1)");
		expect(latin1).toContain(CREATE_DATABASE_ENCODING_CLAUSE);
	});
});

// RCZ-221: the database was DOWN at the boot's first ask, so the encoding was never
// measured; the preamble then held until the data version read and migrated. The
// wrapped read asks again the first time the database answers — before the state
// reaches the boot decision (and so before any migration).
describe('E. a database down at the first ask is asked again before the first migration (RCZ-221)', () => {
	const STATE = { version: [7, 0, 0] };
	const OK_VERSION: DataVersionState = { state: 'ok', installed: '7.0.0', code: '7.0.0' };

	test('unmeasured at boot: the first answered read asks again; a refusal stops it before the state is handed on', async () => {
		const order: string[] = [];
		const read = encodingCheckedRead(
			async () => {
				order.push('data_version');
				return STATE;
			},
			false,
			async () => {
				order.push('encoding');
				throw new Error('exit 78'); // refuseBootOnNonUtf8Database exits on a measured SQL_ASCII
			},
		);
		await expect(read()).rejects.toThrow('exit 78');
		expect(order).toEqual(['data_version', 'encoding']);
	});

	// review-diff #15: the database answers its data version but never its encoding (a
	// role without pg_database, a read past the timeout) — holding on it held FOREVER.
	// Unmeasured is the boot's own "not refused": asked ONCE, then the boot goes on.
	test('unmeasured at the re-ask (the database answers, its encoding does not): asked once, the boot goes on', async () => {
		let asks = 0;
		const read = encodingCheckedRead(
			async () => STATE,
			false,
			async () => {
				asks += 1;
				return false;
			},
		);
		const warn = spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(await read()).toBe(STATE);
			expect(await read()).toBe(STATE);
		} finally {
			warn.mockRestore();
		}
		expect(asks).toBe(1);
	});

	test('measured at boot, or no answer yet: the encoding is not asked (control)', async () => {
		let asks = 0;
		const ask = async () => {
			asks += 1;
			return true;
		};
		expect(await encodingCheckedRead(async () => STATE, true, ask)()).toBe(STATE);
		expect(await encodingCheckedRead(async () => null, false, ask)()).toBeNull();
		expect(asks).toBe(0);
	});

	// THE OUTCOME through the real preamble (run/boot.ts runBootSchemaPreamble): a late
	// refusal lands after the data-version read and BEFORE the first migration / backfill.
	function preambleSeams(
		encoding: () => Promise<MeasuredEncoding | null>,
		measuredAtBoot: boolean,
		releaseFails = false,
	) {
		const calls: string[] = [];
		const seams: BootSchemaSeams = {
			readRun: async () => {
				calls.push('readRun');
				return null;
			},
			recordRun: () => calls.push('recordRun'),
			readDataVersion: async () => {
				calls.push('readDataVersion');
				return OK_VERSION;
			},
			refreshDataVersion: async () => {
				calls.push('refreshDataVersion');
			},
			runMigrations: async () => {
				calls.push('runMigrations');
				return 'ran';
			},
			provisionSearchStores: async () => {
				calls.push('provisionSearchStores');
			},
			wait: async () => {
				calls.push('wait');
			},
			hold: async () => {
				calls.push('hold');
			},
		};
		const reading = async () => {
			calls.push('encoding');
			return encoding();
		};
		const release = async () => {
			calls.push('release');
			if (releaseFails) throw new Error('EACCES unlink');
		};
		return { calls, seams: withEncodingRecheck(seams, measuredAtBoot, release, reading) };
	}
	const utf8 = async () => ({ database: 'zz_db', encoding: 'UTF8' });

	// The REAL refusal (refuseBootOnNonUtf8Database) runs; only process.exit is caught.
	test('through the boot preamble: a late non-UTF8 verdict releases the hold, then exits 78 — before any migration', async () => {
		const { calls, seams } = preambleSeams(
			async () => ({ database: 'zz_db', encoding: 'SQL_ASCII' }),
			false,
		);
		const exit = spyOn(process, 'exit').mockImplementation(((code: number) => {
			calls.push(`exit:${code}`);
			throw new Error('exited');
		}) as never);
		const error = spyOn(console, 'error').mockImplementation(() => {});
		try {
			await expect(runBootSchemaPreamble(false, seams)).rejects.toThrow('exited');
		} finally {
			exit.mockRestore();
			error.mockRestore();
		}
		// review-diff #12: the holding listener (its socket file) is released BEFORE the exit
		expect(calls).toEqual(['readRun', 'readDataVersion', 'encoding', 'release', 'exit:78']);
	});

	test('through the boot preamble: a release that THROWS still ends in exit 78 (review-diff 2 #9/#10)', async () => {
		const { calls, seams } = preambleSeams(
			async () => ({ database: 'zz_db', encoding: 'SQL_ASCII' }),
			false,
			true,
		);
		const exit = spyOn(process, 'exit').mockImplementation(((code: number) => {
			calls.push(`exit:${code}`);
			throw new Error('exited');
		}) as never);
		const logged: string[] = [];
		const error = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
			logged.push(parts.map(String).join(' '));
		});
		try {
			await expect(runBootSchemaPreamble(false, seams)).rejects.toThrow('exited');
		} finally {
			exit.mockRestore();
			error.mockRestore();
		}
		expect(calls).toEqual(['readRun', 'readDataVersion', 'encoding', 'release', 'exit:78']);
		expect(
			logged.some((line) =>
				line.includes('releasing the holding listener before the refusal failed'),
			),
		).toBe(true);
	});

	test('through the boot preamble (control): a late UTF8 verdict migrates; measured at boot asks nothing', async () => {
		const late = preambleSeams(utf8, false);
		await runBootSchemaPreamble(false, late.seams);
		expect(late.calls).toEqual([
			'readRun',
			'readDataVersion',
			'encoding',
			'runMigrations',
			'refreshDataVersion',
			'provisionSearchStores',
		]);
		const atBoot = preambleSeams(utf8, true);
		await runBootSchemaPreamble(false, atBoot.seams);
		expect(atBoot.calls).not.toContain('encoding');
		expect(atBoot.calls).toContain('runMigrations');
	});

	test('the boot wires it: the preamble call itself takes the wrapped production seams', () => {
		const source = stripComments(readFileSync(join(ROOT, 'src/server.ts'), 'utf8'));
		expect(source).toContain('const encodingMeasured = await refuseBootOnNonUtf8Database()');
		// the ARGUMENT of the one preamble call — not a variable or a comment that names it
		const calls = [...source.matchAll(/runBootSchemaPreamble\(([\s\S]*?)\);/g)].map((m) =>
			(m[1] ?? '').replace(/\s+/g, ' ').trim().replace(/,$/, ''),
		);
		expect(calls).toEqual([
			'smokeBoot, withEncodingRecheck( productionBootSchemaSeams({ hold: bootHold.raise }), encodingMeasured, bootHold.release, )',
		]);
	});
});
