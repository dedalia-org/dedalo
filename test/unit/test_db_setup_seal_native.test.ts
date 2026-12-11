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
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import { suitePsqlConnArgs, suitePsqlEnv } from '../helpers/suite_pg.ts';

const REPO = join(import.meta.dir, '..', '..');
const SCRATCH = `zz_c12_sealed_probe_${process.pid}`;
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

const allowsConnections = (): string =>
	psql(`SELECT datallowconn::text FROM pg_database WHERE datname = '${SCRATCH}'`);

beforeAll(() => {
	psql(`DROP DATABASE IF EXISTS "${SCRATCH}"`);
	psql(`CREATE DATABASE "${SCRATCH}"`);
	psql(`ALTER DATABASE "${SCRATCH}" WITH ALLOW_CONNECTIONS false`);
}, 60_000); // CREATE DATABASE copies template1: seconds on a busy cluster

afterAll(() => {
	psql(`ALTER DATABASE "${SCRATCH}" WITH ALLOW_CONNECTIONS true`);
	psql(`DROP DATABASE IF EXISTS "${SCRATCH}"`);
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
		const run = Bun.spawnSync(['bun', join(REPO, 'scripts', 'test_db_setup.ts')], {
			cwd: REPO,
			env: { ...process.env, DEDALO_TEST_DATABASE: SCRATCH },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
		expect(run.exitCode).toBe(1);
		expect(output).toContain('SEALED');
		expect(output).not.toContain('lifted');
		expect(allowsConnections()).toBe('false');
	}, 60_000);
});
