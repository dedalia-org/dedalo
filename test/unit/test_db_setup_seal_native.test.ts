/**
 * RCY-367 — `bun run test:db:setup` must never lift a seal it cannot justify.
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
 * Mutation-checked: restoring the unconditional ALTER turns the seal leg red.
 *
 * The LIFT leg builds the other half: a sealed scratch database whose COMMENT is the
 * suite purpose (what test:db:setup stamps beside the marker) is lifted out loud, and
 * still refused, because a comment alone is not provenance (no marker row). Honest
 * limit: that test:db:setup's own stamp lands is proven by the next suite rebuild
 * reading its comment back, not here (a full build takes minutes, not a unit leg).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import { TEST_MARKER_PURPOSE } from '../../src/core/test_data/test_database_marker_constants.ts';
import { suitePsqlConnArgs, suitePsqlEnv } from '../helpers/suite_pg.ts';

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

/** The real script, pointed at `db`; its exit code and both streams. */
function runSetup(db: string): { exitCode: number | null; output: string } {
	const run = Bun.spawnSync(['bun', join(REPO, 'scripts', 'test_db_setup.ts')], {
		cwd: REPO,
		env: { ...process.env, DEDALO_TEST_DATABASE: db },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return { exitCode: run.exitCode, output: `${run.stdout.toString()}\n${run.stderr.toString()}` };
}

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
		expect(
			psql(
				`SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '${SCRATCH}'`,
			),
		).toBe('');
	});

	test('test:db:setup refuses, says SEALED, and leaves the seal in place', () => {
		const { exitCode, output } = runSetup(SCRATCH);
		expect(exitCode).toBe(1);
		expect(output).toContain('SEALED');
		expect(output).not.toContain('lifted');
		expect(allowsConnections()).toBe('false');
	}, 60_000);
});

describe('RCY-367 — a sealed database WITH the suite comment is a dead shard leftover: lifted', () => {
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
