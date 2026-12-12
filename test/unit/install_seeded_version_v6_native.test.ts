/**
 * RCY-079 class, the installer's door (db_restore.ts seededVersion): matrix_updates
 * keeps its version under `data` in v7 and under `datos` in a v6 dump. The installer
 * picks the column from the catalog — the engine's own reader's rule
 * (area_maintenance/backup.ts versionColumnOf) — instead of reading `data` blind
 * (a 42703 on a v6 table, which the psql read turned into "stamped nothing").
 *
 * Built situation: a scratch database `<suite db>_seeded_scratch` (one per suite
 * lane) whose matrix_updates is rebuilt per leg; dropped after. Refused unless the
 * suite database carries the test marker. A scratch database that cannot be built
 * FAILS the run.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { seededVersion } from '../../src/core/install/db_restore.ts';
import { type DbConnDescriptor, runPsql } from '../../src/core/install/pg_exec.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const SCRATCH_DB = `${config.db.database}_seeded_scratch`;
const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};
const scratch: DbConnDescriptor = { ...admin, database: SCRATCH_DB };

async function psql(conn: DbConnDescriptor, statement: string): Promise<void> {
	const run = await runPsql(conn, ['-v', 'ON_ERROR_STOP=1', '-c', statement]);
	expect(run.exitCode, run.stderr).toBe(0);
}

beforeAll(async () => {
	await assertTestDatabase('install_seeded_version_v6_native');
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`]);
	await psql(admin, `CREATE DATABASE "${SCRATCH_DB}" TEMPLATE template0 ENCODING 'UTF8'`);
}, 60000);

afterAll(async () => {
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${SCRATCH_DB}" WITH (FORCE)`]);
}, 60000);

/** matrix_updates with `column`, holding the given versions. */
async function plant(column: 'data' | 'datos', versions: string[]): Promise<void> {
	await psql(scratch, 'DROP TABLE IF EXISTS public.matrix_updates');
	await psql(
		scratch,
		`CREATE TABLE public.matrix_updates (id serial PRIMARY KEY, ${column} jsonb)`,
	);
	for (const version of versions) {
		await psql(
			scratch,
			`INSERT INTO public.matrix_updates (${column}) VALUES ('{"dedalo_version":"${version}"}')`,
		);
	}
}

/*
 * The vectors SEPARATE every wrong order (review 40f26f4cd2): the newest by NUMERIC
 * segment order is neither the first nor the last row inserted, and text order picks
 * another (`6.8.9` > `6.8.10`, `7.9.0` > `7.10.0` as strings) — so a reader ordering
 * by text, by id ascending or by id descending each answers a different version. An
 * older MAJOR rides along (a v6 table upgraded from v5 keeps its 5.x rows; review of
 * 63cf3b1909): a reader that ranks minor/patch only answers 5.9.9 / 6.11.0.
 */
describe('seededVersion reads the version column the table has, newest in NUMERIC order', () => {
	test('a v6 table (`datos`, no `data`): the newest version, not null', async () => {
		await plant('datos', ['5.9.9', '6.8.9', '6.8.10', '6.4.0']);
		expect(await seededVersion(scratch)).toBe('6.8.10');
	}, 30000);

	test('control: a v7 table (`data`): the newest version', async () => {
		await plant('data', ['6.11.0', '7.9.0', '7.10.0', '7.2.1']);
		expect(await seededVersion(scratch)).toBe('7.10.0');
	}, 30000);

	test('no matrix_updates at all: null', async () => {
		await psql(scratch, 'DROP TABLE IF EXISTS public.matrix_updates');
		expect(await seededVersion(scratch)).toBeNull();
	}, 30000);
});
