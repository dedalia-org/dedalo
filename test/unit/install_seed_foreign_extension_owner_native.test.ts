/**
 * NATIVE GATE — the shipped seed restores into a database whose extensions
 * ANOTHER role created (RCX-236).
 *
 * The documented workaround for a policy that forbids CREATE EXTENSION to the
 * install role (docs/install/migrating_from_v6.md) is a superuser creating
 * btree_gin, pg_trgm and unaccent in the empty database first. The preflight
 * accepts pre-existing extensions — and the seed used to carry
 * `COMMENT ON EXTENSION …`, which only the extension's OWNER may run: the
 * restore then failed, on every --resume, with "must be owner of extension".
 * The seed now ships no extension comment (install/db/seed/schema.sql clears
 * them before the compiler's pg_dump).
 *
 * OUTCOME: a scratch role (NOSUPERUSER, owner of its scratch database) restores
 * the committed seed (SEED_DUMP_PATH) through the installer's own door
 * (installDbFromSeed) into that database after the admin role pre-created the
 * three extensions — the restore succeeds and the extensions stay the admin's.
 *
 * Scratch surfaces only: `<prefix><pid>` database + `<prefix><pid>_role`,
 * dropped after; orphans of dead pids swept on entry (WITH (FORCE)). Skips
 * when the admin role cannot CREATE DATABASE and CREATE ROLE — with that reason
 * IN THE TEST NAME (`named`), so the runner says what did not run.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { installDbFromSeed } from '../../src/core/install/db_restore.ts';
import { type DbConnDescriptor, runPsql } from '../../src/core/install/pg_exec.ts';
import { escapeLikePattern } from '../helpers/regex_escape.ts';
import { pidIsAlive, sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';

const PREFIX = 'dedalo_install_extowner_';
const DB = `${PREFIX}${process.pid}`;
const ROLE = `${PREFIX}${process.pid}_role`;
/** A fixed, deliberately non-secret credential of a per-process scratch role. */
const ROLE_PASSWORD = 'dedalo_install_extowner_gate';
const SEED_EXTENSIONS = ['btree_gin', 'pg_trgm', 'unaccent'] as const;

const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};
const adminOnDb: DbConnDescriptor = { ...admin, database: DB };
const roleOnDb: DbConnDescriptor = { ...admin, database: DB, user: ROLE, password: ROLE_PASSWORD };

async function adminCan(): Promise<boolean> {
	const probe = await runPsql(admin, [
		'-tAc',
		'SELECT (rolcreatedb OR rolsuper) AND (rolcreaterole OR rolsuper) FROM pg_roles WHERE rolname = current_user',
	]);
	return probe.exitCode === 0 && probe.stdout.trim() === 't';
}
const available = await adminCan();

async function psqlOk(conn: DbConnDescriptor, sql: string): Promise<string> {
	const run = await runPsql(conn, ['-v', 'ON_ERROR_STOP=1', '-tAc', sql]);
	if (run.exitCode !== 0) throw new Error(`psql failed: ${run.stderr}`);
	return run.stdout.trim();
}

async function sweepOrphanRoles(): Promise<void> {
	const listed = await runPsql(admin, [
		'-tAc',
		`SELECT rolname FROM pg_roles WHERE rolname LIKE '${escapeLikePattern(PREFIX)}%'`,
	]);
	for (const name of listed.stdout.split('\n').map((line) => line.trim())) {
		const pid = Number(/^([1-9][0-9]*)_role$/.exec(name.slice(PREFIX.length))?.[1] ?? '0');
		if (pid === 0 || pid === process.pid || pidIsAlive(pid)) continue;
		await runPsql(admin, ['-c', `DROP ROLE IF EXISTS "${name}"`]);
	}
}

beforeAll(async () => {
	if (!available) return;
	await sweepOrphanScratchDatabases(admin, PREFIX);
	await sweepOrphanRoles();
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`]);
	await runPsql(admin, ['-c', `DROP ROLE IF EXISTS "${ROLE}"`]);
	await psqlOk(
		admin,
		`CREATE ROLE "${ROLE}" LOGIN PASSWORD '${ROLE_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
	);
	await psqlOk(admin, `CREATE DATABASE "${DB}" OWNER "${ROLE}"`);
	// The DBA's pre-created extensions: owned by the admin role, not the install role.
	for (const extension of SEED_EXTENSIONS) {
		await psqlOk(adminOnDb, `CREATE EXTENSION IF NOT EXISTS ${extension} WITH SCHEMA public`);
	}
});

afterAll(async () => {
	if (!available) return;
	await runPsql(admin, ['-c', `DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`]);
	await runPsql(admin, ['-c', `DROP ROLE IF EXISTS "${ROLE}"`]);
});

/**
 * The precondition is said OUT LOUD (W8b #8/#14): a skipped run prints the
 * reason in the test name, the idiom of the sibling privilege-bound gates
 * (install_db_restore, install_db_reset_sessions_native) and gate_vacuity_tripwire.
 */
const named = (what: string): string =>
	available ? what : `${what} — SKIPPED: the admin role cannot CREATE DATABASE and CREATE ROLE`;

test.if(available)(
	named('the seed restores as the install role over extensions another role created (RCX-236)'),
	async () => {
		const owners = `SELECT string_agg(extname || ':' || pg_get_userbyid(extowner), ',' ORDER BY extname) FROM pg_extension WHERE extname IN (${SEED_EXTENSIONS.map((e) => `'${e}'`).join(',')})`;
		// Anti-vacuity: the situation is real — three extensions, none the install role's.
		const before = await psqlOk(adminOnDb, owners);
		expect(before.split(',')).toHaveLength(3);
		expect(before).not.toContain(ROLE);
		const restored = await installDbFromSeed(roleOnDb);
		expect(restored.ok, restored.msg).toBe(true);
		// The restore landed (as the install role) and left the extensions as they were.
		expect(await psqlOk(adminOnDb, "SELECT to_regclass('public.matrix_users') IS NOT NULL")).toBe(
			't',
		);
		expect(await psqlOk(adminOnDb, owners)).toBe(before);
	},
);
