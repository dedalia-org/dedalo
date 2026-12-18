/**
 * RCY-367 / RCZ-239 — NO script lifts a seal it cannot justify, or seals what it
 * could not lift again.
 *
 * There is one door (scripts/lib/suite_seal.ts) and every script that finds a sealed
 * target goes through it: test:db:setup, `test:shard` (its `--sweep`, its sealed and
 * unsealed plans, `--shard M/N`), and the instance lanes. Each REAL command is run at
 * the same two scratch databases below; the test preload's advice is read the same way.
 *
 * The old provenance guard ran `ALTER DATABASE … WITH ALLOW_CONNECTIONS true` on
 * ANY sealed target before asking for the marker, so pointing
 * DEDALO_TEST_DATABASE at a sealed database (template0, an archived install)
 * left it connectable while the refusal said "nothing was written". Now the seal
 * is lifted only when the database COMMENT (stamped beside the marker row, read
 * from `postgres` without connecting) names it a suite database.
 *
 * The gate BUILDS the situation: a scratch `zz…` database, sealed, uncommented;
 * runs the real script at it; asserts the refusal AND that the seal still holds.
 * Mutation-checked: an unconditional ALTER in the door turns every seal leg red.
 *
 * The LIFT leg builds the other half: a sealed scratch database whose COMMENT is the
 * suite purpose (what test:db:setup stamps beside the marker) is lifted out loud, and
 * still refused, because a comment alone is not provenance (no marker row). Honest
 * limit: that test:db:setup's own stamp lands is proven by the next suite rebuild
 * reading its comment back, not here (a full build takes minutes, not a unit leg).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sealSuiteDatabase } from '../../scripts/lib/suite_seal.ts';
import { sealTemplate } from '../../scripts/lib/test_shard_db.ts';
import { readEnv } from '../../src/config/env.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import { TEST_MARKER_PURPOSE } from '../../src/core/test_data/test_database_marker_constants.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import { suitePsqlConnArgs, suitePsqlEnv } from '../helpers/suite_pg.ts';
import { testTreeSourceFiles } from '../helpers/test_tree_corpus.ts';
import { writePathSourceFiles } from '../helpers/write_path_corpus.ts';

const REPO = join(import.meta.dir, '..', '..');
const SCRATCH = `zz_c12_sealed_probe_${process.pid}`;
/** A sealed database carrying the suite purpose as its COMMENT — a dead test:shard leftover. */
const SCRATCH_STAMPED = `zz_c12_sealed_stamped_${process.pid}`;
const user = readEnv('DB_USER') ?? readEnv('DEDALO_USERNAME_CONN') ?? '';
const password = readEnv('DB_PASSWORD') ?? readEnv('DEDALO_PASSWORD_CONN') ?? '';

function psql(sql: string): string {
	const proc = Bun.spawnSync(
		[
			resolvePgBinary('psql'),
			...suitePsqlConnArgs(readEnv, user),
			'-d',
			'postgres',
			'-v',
			'ON_ERROR_STOP=1',
			'-t',
			'-A',
			'-c',
			sql,
		],
		{ env: suitePsqlEnv(process.env, password), stdout: 'pipe', stderr: 'pipe' },
	);
	if (proc.exitCode !== 0)
		throw new Error(`psql exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`);
	return proc.stdout.toString().trim();
}

const allowsConnections = (db: string = SCRATCH): string =>
	psql(`SELECT datallowconn::text FROM pg_database WHERE datname = '${db}'`);

/** A real script, pointed at `db`; its exit code and both streams. */
function runScript(db: string, ...argv: string[]): { exitCode: number | null; output: string } {
	const run = Bun.spawnSync(['bun', ...argv], {
		cwd: REPO,
		env: { ...process.env, DEDALO_TEST_DATABASE: db },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return { exitCode: run.exitCode, output: `${run.stdout.toString()}\n${run.stderr.toString()}` };
}

const runSetup = (db: string) => runScript(db, 'scripts/test_db_setup.ts');

const comment = (db: string): string =>
	psql(
		`SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '${db}'`,
	);

/**
 * Every command that lifts a template's seal, as an operator or a CI stage types it. The
 * run commands name one trivial test file: at an unproven target they must stop before it.
 */
const TRIVIAL = 'test/unit/suite_assertion_floor_tripwire.test.ts';
const UNSEALING_COMMANDS: Record<string, string[]> = {
	'test:shard --sweep': ['scripts/test_shard.ts', '--sweep'],
	'test:shard, one bin': ['scripts/test_shard.ts', '--bins=1', TRIVIAL],
	'test:shard --shard=1/1': ['scripts/test_shard.ts', '--shard=1/1', TRIVIAL],
	'instance lanes sweep': ['scripts/ci/instance_lanes.ts', 'sweep'],
	'instance lanes provision': [
		'scripts/ci/instance_lanes.ts',
		'provision',
		join(REPO, 'never-written.names'),
	],
};

beforeAll(() => {
	psql(`DROP DATABASE IF EXISTS "${SCRATCH}"`);
	psql(`CREATE DATABASE "${SCRATCH}"`);
	psql(`ALTER DATABASE "${SCRATCH}" WITH ALLOW_CONNECTIONS false`);
	psql(`DROP DATABASE IF EXISTS "${SCRATCH_STAMPED}"`);
	psql(`CREATE DATABASE "${SCRATCH_STAMPED}"`);
	// The stamp as test:db:setup writes it: the same constant, as a dollar-quoted literal.
	psql(`COMMENT ON DATABASE "${SCRATCH_STAMPED}" IS $purpose$${TEST_MARKER_PURPOSE}$purpose$`);
	psql(`ALTER DATABASE "${SCRATCH_STAMPED}" WITH ALLOW_CONNECTIONS false`);
}, 120_000); // CREATE DATABASE copies template1: seconds on a busy cluster

afterAll(() => {
	for (const db of [SCRATCH, SCRATCH_STAMPED]) {
		psql(`ALTER DATABASE "${db}" WITH ALLOW_CONNECTIONS true`);
		psql(`DROP DATABASE IF EXISTS "${db}"`);
	}
}, 60_000);

describe('RCY-367 — a sealed database without the suite comment stays sealed', () => {
	test('the situation is real: the scratch database is sealed and uncommented', () => {
		expect(allowsConnections()).toBe('false');
		expect(comment(SCRATCH)).toBe('');
	});

	for (const [name, argv] of Object.entries(UNSEALING_COMMANDS)) {
		test(`${name} refuses by name and leaves the seal in place`, () => {
			const { exitCode, output } = runScript(SCRATCH, ...argv);
			expect(exitCode).not.toBe(0);
			expect(output).toContain(`REFUSING '${SCRATCH}'`);
			expect(output).not.toContain('lifted a leftover');
			expect(allowsConnections()).toBe('false');
		}, 60_000);
	}

	test('the test preload does not send the operator to the sweep for it', () => {
		const preload = ['-e', "await import('./test/preload/test_database.ts')"];
		const unproven = runScript(SCRATCH, ...preload).output;
		expect(unproven).toContain(`'${SCRATCH}' is not usable as the test database`);
		expect(unproven).not.toContain('test:shard:sweep');
		const leftover = runScript(SCRATCH_STAMPED, ...preload).output;
		expect(leftover).toContain('test:shard:sweep');
	}, 60_000);

	test('test:db:setup refuses, says SEALED, and leaves the seal in place', () => {
		const { exitCode, output } = runSetup(SCRATCH);
		expect(exitCode).toBe(1);
		expect(output).toContain('SEALED');
		expect(output).not.toContain('lifted');
		expect(allowsConnections()).toBe('false');
	}, 60_000);
});

describe('RCZ-239 — one door writes the seal', () => {
	/** SQL that opens or closes a database to connections, whatever holds it. */
	const SEAL_SQL =
		/\bALTER\s+DATABASE\b[^;]{0,200}?\bALLOW_CONNECTIONS\b|\bUPDATE\s+(?:pg_catalog\.)?pg_database\b[^;]{0,200}?\bdatallowconn\b/i;

	test('no other engine, script or test-tree source carries that SQL', () => {
		const files = [...writePathSourceFiles(), ...testTreeSourceFiles()].filter(
			(file) => file !== 'test/unit/test_db_setup_seal_native.test.ts',
		);
		expect(files.length).toBeGreaterThan(2_500);
		const doors = files.filter((file) =>
			SEAL_SQL.test(stripComments(readFileSync(join(REPO, file), 'utf8'))),
		);
		expect(doors, 'a seal is lifted or put only by scripts/lib/suite_seal.ts').toEqual([
			'scripts/lib/suite_seal.ts',
		]);
	});

	test('the pattern sees each spelling (controls)', () => {
		for (const sql of [
			'ALTER DATABASE "x" WITH ALLOW_CONNECTIONS true',
			'alter database ${name}\n\tallow_connections = false',
			'UPDATE pg_database SET datallowconn = true WHERE datname = $1',
		])
			expect(SEAL_SQL.test(sql), sql).toBe(true);
		for (const sql of [
			'ALTER DATABASE "x" SET work_mem = 1',
			'SELECT datallowconn FROM pg_database',
		])
			expect(SEAL_SQL.test(sql), sql).toBe(false);
	});
});

describe('RCZ-239 — the seal is put only on a proven suite database', () => {
	test('an unmarked database is not sealed, commented or touched', async () => {
		psql(`ALTER DATABASE "${SCRATCH}" WITH ALLOW_CONNECTIONS true`);
		try {
			await expect(sealTemplate(SCRATCH)).rejects.toThrow(`REFUSING to seal '${SCRATCH}'`);
			expect(allowsConnections()).toBe('true');
			expect(comment(SCRATCH)).toBe('');
		} finally {
			psql(`ALTER DATABASE "${SCRATCH}" WITH ALLOW_CONNECTIONS false`);
		}
	});

	test('sealing writes the witness the lift reads, in that order', async () => {
		const sent: string[] = [];
		await sealSuiteDatabase(async (_database, _args, stdin = '') => {
			sent.push(stdin.trim());
			return '';
		}, 'zz_any');
		expect(sent).toEqual([
			'COMMENT ON DATABASE :"db" IS :\'purpose\';',
			'ALTER DATABASE :"db" WITH ALLOW_CONNECTIONS false;',
		]);
	});
});

describe('RCY-367 — a sealed database WITH the suite comment is a dead shard leftover: lifted', () => {
	test('test:shard --sweep lifts it, out loud', () => {
		expect(allowsConnections(SCRATCH_STAMPED)).toBe('false');
		const { exitCode, output } = runScript(
			SCRATCH_STAMPED,
			...(UNSEALING_COMMANDS['test:shard --sweep'] as string[]),
		);
		expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
		expect(output).toContain('lifted a leftover seal');
		expect(allowsConnections(SCRATCH_STAMPED)).toBe('true');
		psql(`ALTER DATABASE "${SCRATCH_STAMPED}" WITH ALLOW_CONNECTIONS false`);
	}, 60_000);

	test('the seal is lifted out loud, then the marker check still refuses a DB with no marker row', () => {
		expect(allowsConnections(SCRATCH_STAMPED)).toBe('false'); // the situation is real
		const { exitCode, output } = runSetup(SCRATCH_STAMPED);
		expect(output).toContain('lifted a leftover test:shard seal');
		expect(allowsConnections(SCRATCH_STAMPED)).toBe('true');
		// the comment alone is not provenance: no marker row, so refused and nothing dropped
		expect(exitCode).toBe(1);
		expect(output).toContain('carries no');
		expect(psql(`SELECT count(*) FROM pg_database WHERE datname = '${SCRATCH_STAMPED}'`)).toBe('1');
	}, 60_000);
});
