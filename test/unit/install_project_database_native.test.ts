/**
 * AN EXISTING PROJECT'S RECORDS, on real databases (project_database.ts):
 *
 *  A. what a backup FILE says of itself, pure;
 *  B. the restore: complete and identical, marked; all or nothing (a cut file, a
 *     missing root, a killed psql); refused before any write (a v6 or a newer
 *     backup, a file that is none, a database in use);
 *  C. the backup of a database in place: read back in full, named, repeatable;
 *  D. NOTHING EMPTIES IT: the install's reset refuses a restored and an adopted
 *     database.
 *
 * DB writes only on this gate's own `<prefix><pid>` scratch databases, dropped in
 * afterAll and swept on entry; files only in its own temp directory.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import {
	inspectTargetDatabase,
	installDbFromSeed,
	projectAppName,
	resetDatabaseToEmpty,
} from '../../src/core/install/db_restore.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	connArgs,
	type DbConnDescriptor,
	pgClientEnv,
	runPsqlScript,
} from '../../src/core/install/pg_exec.ts';
import {
	backupProjectDatabase,
	projectBackedUp,
	projectBackupName,
	projectBackupPath,
	projectRestored,
	__test as reading,
	restoreProjectDatabase,
} from '../../src/core/install/project_database.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../../src/core/update/version.ts';
import { sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';

const admin: DbConnDescriptor = {
	database: 'postgres',
	host: config.db.host,
	port: config.db.port,
	user: config.db.user,
	password: config.db.password,
	socket: config.db.socket,
};
const PREFIX = 'dedalo_install_projdb_';
const SOURCE = `${PREFIX}${process.pid}`;
const TARGET = `${SOURCE}_target`;
const source: DbConnDescriptor = { ...admin, database: SOURCE };
const target: DbConnDescriptor = { ...admin, database: TARGET };
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_projdb_'));
const ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ID = '11111111-2222-4333-8444-666666666666';
const GOOD = join(scratch, 'good.custom.backup');

const available =
	(
		await runPsqlScript(
			admin,
			'SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user',
			{ flags: ['-tA'] },
		)
	).stdout.trim() === 't';
const why = available ? '' : ' — SKIPPED: the admin role cannot create databases';

async function run(conn: DbConnDescriptor, sql: string): Promise<string> {
	const result = await runPsqlScript(conn, sql, { flags: ['-tA'] });
	expect(result.exitCode, result.stderr).toBe(0);
	return result.stdout.trim();
}

const createSql = (db: string) =>
	`CREATE DATABASE "${db}" ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0`;

async function emptyTarget(): Promise<void> {
	await run(admin, `DROP DATABASE IF EXISTS "${TARGET}" WITH (FORCE)`);
	await run(admin, createSql(TARGET));
}

const objectsIn = async (conn: DbConnDescriptor) =>
	(await inspectTargetDatabase(conn)).userObjectCount;

/** pg_dump of `source`, as any Dédalo backup is made. */
function dump(file: string, ...extra: string[]): string {
	const child = Bun.spawnSync(
		[
			resolvePgBinary('pg_dump'),
			'-F',
			'c',
			'-b',
			'-f',
			file,
			...extra,
			...connArgs(source),
			`--dbname=${SOURCE}`,
		],
		{ env: pgClientEnv(source) },
	);
	expect(child.exitCode, child.stderr.toString()).toBe(0);
	return file;
}

/** Every table's rows, as one checksum per table (row order aside). */
const CHECKSUMS = `SELECT string_agg(t.rel || '=' || (xpath('/row/f/text()', query_to_xml(format(
	'SELECT count(*) || ''/'' || coalesce(sum(hashtextextended(r::text, 0)), 0) AS f FROM %s AS r', t.rel), false, true, '')))[1]::text, E'\\n' ORDER BY t.rel)
	FROM (SELECT format('%I.%I', schemaname, tablename) AS rel FROM pg_tables WHERE schemaname = 'public') t`;

const refusalOf = async (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => 'accepted',
		(error: unknown) => (error as Error).message,
	);

describe('A. what a backup says of itself', () => {
	test('its tables; the comments only their owner may write are left out', () => {
		const { tables, useList } = reading.backupContents(
			[
				';',
				'2; 3079 16385 EXTENSION - pg_trgm ',
				'6001; 0 0 COMMENT - EXTENSION pg_trgm ',
				'5; 0 0 COMMENT - SCHEMA public postgres',
				'220; 1259 16500 TABLE public matrix_users museum',
				'6010; 0 0 COMMENT public TABLE matrix_users museum',
				'5900; 0 16500 TABLE DATA public matrix_users museum',
				'221; 1259 16501 TABLE extra other museum',
			].join('\n'),
		);
		expect([...tables]).toEqual(['matrix_users']);
		expect(useList).toContain('EXTENSION - pg_trgm');
		expect(useList).toContain('COMMENT public TABLE matrix_users');
		expect(useList).not.toContain('COMMENT - ');
	});

	const copy = (columns: string, ...rows: string[]) =>
		`SET x = 0;\nCOPY public.matrix_updates (${columns}) FROM stdin;\n${rows.map((r) => `${r}\n`).join('')}\\.\n`;

	test('its data version: the highest row, by number; the v6 column too', () => {
		expect(
			reading.dumpedVersion(
				copy(
					'id, data',
					'1\t{"dedalo_version": "7.0.0"}',
					'2\t{"dedalo_version": "7.10.0"}',
					'3\t{"dedalo_version": "7.9.0", "note": "a\\\\nb"}',
				),
			),
		).toEqual([7, 10, 0]);
		expect(reading.dumpedVersion(copy('id, datos', '1\t{"dedalo_version":"6.9.1"}'))).toEqual([
			6, 9, 1,
		]);
		// `data` decides where both are, as in the database's own reader.
		expect(
			reading.dumpedVersion(
				copy('datos, data', '{"dedalo_version":"6.9.1"}\t{"dedalo_version":"7.0.0"}'),
			),
		).toEqual([7, 0, 0]);
	});

	test('no version is none, never a guess', () => {
		for (const sql of [
			'',
			copy('id, data'),
			copy('id, data', '1\t\\N', '2\tnot json', '3\t{"dedalo_version": 7}'),
			copy('id, other', '1\t{"dedalo_version": "7.0.0"}'),
		]) {
			expect(reading.dumpedVersion(sql)).toBeNull();
		}
	});
});

describe('B–D. on real databases', () => {
	const backups: string[] = [];
	/** What GOOD holds. */
	let good = '';

	beforeAll(async () => {
		if (!available) return;
		await sweepOrphanScratchDatabases(admin, PREFIX, { derivedSuffix: /^_target$/ });
		await run(admin, createSql(SOURCE));
		await installDbFromSeed(source);
		good = await run(source, CHECKSUMS);
		dump(GOOD);
	}, 180000);

	afterAll(async () => {
		for (const path of backups) {
			for (const file of [path, `${path}.part`, `${path}.verified`]) rmSync(file, { force: true });
		}
		rmSync(scratch, { recursive: true, force: true });
		if (!available) return;
		for (const db of [TARGET, SOURCE]) {
			await runPsqlScript(admin, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
		}
	});

	const onDatabase = (name: string, work: () => Promise<void>, ms = 120000) =>
		test.if(available)(`${name}${why}`, work, ms);

	onDatabase(
		'restored whole: every row the same, marked, and a second run changes nothing',
		async () => {
			await emptyTarget();
			const result = await restoreProjectDatabase(GOOD, ID, target);
			expect(result.msg).toContain('a Dédalo project on data version');
			expect(result.warnings.join()).toContain('root has no password');
			const restored = await run(target, CHECKSUMS);
			expect(restored).toBe(good);
			expect(await projectRestored(ID, target)).toMatchObject({ ok: true });
			expect(await projectRestored(OTHER_ID, target)).toMatchObject({ ok: false, conflict: true });

			// The operator's folder holds what it held: the file was only read.
			expect(readdirSync(scratch)).toEqual(['good.custom.backup']);
			await restoreProjectDatabase('/nowhere.backup', ID, target);
			expect(await run(target, CHECKSUMS)).toBe(restored);
		},
	);

	onDatabase(
		'a database that is not empty is refused, untouched — another install’s restore too',
		async () => {
			const before = await run(target, CHECKSUMS);
			expect(await refusalOf(restoreProjectDatabase(GOOD, OTHER_ID, target))).toContain(
				'is not empty',
			);
			expect(await run(target, CHECKSUMS)).toBe(before);
			expect(await projectRestored(ID, target)).toMatchObject({ ok: true });
		},
	);

	onDatabase('nothing empties it: the install’s own reset refuses a restored project', async () => {
		for (const id of [ID, OTHER_ID]) {
			expect(await refusalOf(resetDatabaseToEmpty(target, [], id))).not.toBe('accepted');
			expect(await refusalOf(resetDatabaseToEmpty(source, [], id))).not.toBe('accepted');
		}
		expect(await objectsIn(target)).toBe(await objectsIn(source));
	});

	onDatabase(
		'a file that cannot be restored is refused before any write, for its own reason',
		async () => {
			await emptyTarget();
			const cut = join(scratch, 'cut.custom.backup');
			writeFileSync(cut, readFileSync(GOOD));
			truncateSync(cut, Math.floor(readFileSync(GOOD).length * 0.6));
			const text = join(scratch, 'text.backup');
			writeFileSync(text, 'SELECT 1;\n');
			const other = dump(join(scratch, 'other.custom.backup'), '--table=matrix_users');
			const partial = dump(join(scratch, 'partial.custom.backup'), '--exclude-table=matrix_dd');
			const cases: [string, string][] = [
				['/nowhere/x.backup', 'was not found'],
				[cut, 'is cut short'],
				[text, 'is not a PostgreSQL backup in custom format'],
				[other, 'holds no Dédalo project (missing: matrix_updates)'],
				[partial, 'is not complete (missing: matrix_dd)'],
			];
			for (const [file, says] of cases) {
				expect(await refusalOf(restoreProjectDatabase(file, ID, target))).toContain(says);
				expect(await objectsIn(target)).toBe(0);
			}
		},
	);

	onDatabase(
		'a newer project, and a v6 one, are refused from the file; the database stays empty',
		async () => {
			const version = `(data->>'dedalo_version')`;
			const held = await run(
				source,
				`SELECT max(id) FROM matrix_updates WHERE ${version} IS NOT NULL`,
			);
			const set = (value: string) =>
				run(
					source,
					`UPDATE matrix_updates SET data = jsonb_set(data, '{dedalo_version}', '"${value}"') WHERE id = ${held}`,
				);
			try {
				await set('99.0.0');
				const newer = dump(join(scratch, 'newer.custom.backup'));
				expect(await refusalOf(restoreProjectDatabase(newer, ID, target))).toContain(
					'is on data version 99.0.0, newer than this release',
				);
				await set('6.9.1');
				const old = dump(join(scratch, 'old.custom.backup'));
				expect(await refusalOf(restoreProjectDatabase(old, ID, target))).toContain(
					'v6 → v7 migration',
				);
			} finally {
				await set(formatVersion(DEDALO_DATA_VERSION));
			}
			expect(await objectsIn(target)).toBe(0);
		},
	);

	onDatabase('a project without its root user is undone whole', async () => {
		await run(source, 'UPDATE matrix_users SET section_id = -900 WHERE section_id = -1');
		try {
			const rootless = dump(join(scratch, 'rootless.custom.backup'));
			const refusal = await refusalOf(restoreProjectDatabase(rootless, ID, target));
			expect(refusal).toContain('the project has no root user');
			expect(refusal).toContain('is still empty');
		} finally {
			await run(source, 'UPDATE matrix_users SET section_id = -1 WHERE section_id = -900');
		}
		expect(await objectsIn(target)).toBe(0);
		expect(await projectRestored(ID, target)).toMatchObject({ ok: false });
	});

	onDatabase('a restore cut on the server leaves nothing, and the next one is whole', async () => {
		const running = refusalOf(restoreProjectDatabase(GOOD, ID, target));
		const kill = `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '${TARGET}' AND application_name = '${projectAppName(ID)}'`;
		let killed = '0';
		for (let turn = 0; killed === '0' && turn < 600; turn++) {
			killed = await run(admin, kill);
			await Bun.sleep(5);
		}
		expect(killed).toBe('1');
		expect(await running).toContain('is still empty');
		expect(await objectsIn(target)).toBe(0);
		await restoreProjectDatabase(GOOD, ID, target);
		expect(await run(target, CHECKSUMS)).toBe(good);
	});

	onDatabase('a database in place: backed up, read back, and restorable from it', async () => {
		const before = await run(source, CHECKSUMS);
		const name = projectBackupName(SOURCE);
		const path = projectBackupPath(name);
		backups.push(path);
		expect(await projectBackedUp(name)).toMatchObject({ ok: false });
		// An earlier attempt's unfinished file is this install's: replaced.
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(`${path}.part`, 'unfinished');
		const { msg } = await backupProjectDatabase(name, ID, source);
		expect(msg).toContain(path);
		expect(existsSync(`${path}.part`)).toBe(false);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(await projectBackedUp(name)).toMatchObject({ ok: true });
		expect(await run(source, CHECKSUMS)).toBe(before);
		await emptyTarget();
		await restoreProjectDatabase(path, ID, target);
		expect(await run(target, CHECKSUMS)).toBe(before);
	});

	onDatabase('a backup that fails, or was damaged since, never counts', async () => {
		const name = projectBackupName(`${SOURCE}_gone`);
		backups.push(projectBackupPath(name));
		const absent = { ...source, database: `${SOURCE}_gone` };
		expect(await refusalOf(backupProjectDatabase(name, ID, absent))).toContain('failed');
		expect(await projectBackedUp(name)).toMatchObject({ ok: false });
		const path = backups[0] as string;
		truncateSync(path, 5000);
		expect(await projectBackedUp(path.slice(path.lastIndexOf('/') + 1))).toMatchObject({
			ok: false,
		});
	});
});
