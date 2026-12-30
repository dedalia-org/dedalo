/**
 * THE EXISTING-PROJECT DRILL — real installs (the CLI, the real step table) around
 * a project that already has its records, on databases this gate creates and drops:
 *
 *  A. from a backup, with the project's own v7 settings: killed after every step in
 *     turn and resumed; the v6 passwords converted, the root login checked, every
 *     other row the same, the settings carried, no secret printed or recorded.
 *  B. a database in place, with v6 settings: backed up first; the tool setting moved
 *     into its tool; then ABORTED — nothing is reset, the backup stays and is named.
 *  C. refusals before the database is touched: media that is not there; and a wrong
 *     root password, which --resume asks for again.
 *  D. a sealed install is never aborted.
 *  E. an abort goes on when the project's settings are nowhere to be read any more:
 *     before the .env was written, and after an abort cut short had removed it.
 *
 * Skips (named) when the admin role cannot create databases.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { parseEnvFile } from '../../src/config/env.ts';
import { pgLiteral } from '../../src/core/db/pg_quote.ts';
import { installDbFromSeed } from '../../src/core/install/db_restore.ts';
import { ABORT_BOOT_ENV } from '../../src/core/install/install_plan.ts';
import { resolvePgBinary } from '../../src/core/install/pg_bin.ts';
import {
	connArgs,
	type DbConnDescriptor,
	pgClientEnv,
	runPsqlScript,
} from '../../src/core/install/pg_exec.ts';
import { rootPasswordMatches } from '../../src/core/install/root_pw.ts';
import type { InstallState, PlanFile } from '../../src/core/install/run_files.ts';
import { encryptLegacyPasswordForTest } from '../../src/core/security/legacy_password.ts';
import { devServeIsolationEnv, devServeSocketArgs } from '../helpers/dev_serve_isolation.ts';
import { freeTcpPort } from '../helpers/free_tcp_port.ts';
import { sweepOrphanScratchDatabases } from '../helpers/scratch_database.ts';

const admin: DbConnDescriptor = { ...config.db, database: 'postgres' };
const PREFIX = 'dedalo_install_exist_';
const dbName = (name: string): string => `${PREFIX}${process.pid}_${name}`;
const connOf = (name: string): DbConnDescriptor => ({ ...admin, database: dbName(name) });
const DATABASES = ['source', 'a', 'b', 'c'] as const;
const ROOT = resolve(import.meta.dir, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_exist_drill_'));
const BACKUP = join(scratch, 'project.custom.backup');
const DEV_PORT = freeTcpPort();

const ROOT_PASSWORD = 'old-v6-root';
const V6 = { information: 'SENTINEL-v6-info-3Lw8', infoKey: 'SENTINEL-v6-key-6Yb2' };
const SMTP = 'SENTINEL-smtp-9Qd1';
/** `old-v6-root` is no sentinel, yet long enough never to occur by chance. */
const SECRETS = [ROOT_PASSWORD, V6.information, V6.infoKey, SMTP];
const DB_PASSWORD = config.db.password || 'SENTINEL-exist-db-6Wq4';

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

/** What a run may write: the log, the tools, the passwords (compared apart), the derived stores. */
const DECLARED =
	/^(public\.)?(matrix_(activity|time_machine|counter\w*|tools|users|updates|stats)|(dedalo|relations|matrix\w*_(string|search|relation_index))\w*)$/;

const CHECKSUMS = `SELECT string_agg(t.rel || '=' || (xpath('/row/f/text()', query_to_xml(format(
	'SELECT count(*) || ''/'' || coalesce(sum(hashtextextended(r::text, 0)), 0) AS f FROM %s AS r', t.rel), false, true, '')))[1]::text, E'\\n' ORDER BY t.rel)
	FROM (SELECT format('%I.%I', schemaname, tablename) AS rel FROM pg_tables WHERE schemaname = 'public') t`;

/** Every table's rows but the declared ones'. */
async function records(name: string): Promise<string[]> {
	const lines = (await run(connOf(name), CHECKSUMS)).split('\n');
	return lines.filter((line) => !DECLARED.test(line.split('=')[0] ?? ''));
}

const createSql = (db: string) =>
	`CREATE DATABASE "${db}" ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0`;

/** `source` as a project migrated from v6: root and one user still on v6 passwords. */
async function plantProject(): Promise<void> {
	const source = connOf('source');
	await installDbFromSeed(source);
	const item = (value: string) => JSON.stringify([{ id: 1, lang: 'lg-nolan', value }]);
	const legacy = (password: string) => pgLiteral(item(encryptLegacyPasswordForTest(password, V6)));
	await run(
		source,
		`UPDATE matrix_users SET string = jsonb_set(coalesce(string, '{}'), '{dd133}', ${legacy(ROOT_PASSWORD)}::jsonb) WHERE section_tipo = 'dd128' AND section_id = -1;
		 INSERT INTO matrix_users (section_id, section_tipo, string) VALUES (900001, 'dd128',
			jsonb_build_object('dd132', ${pgLiteral(item('zz_curator'))}::jsonb, 'dd133', ${legacy('zz-curator-pw')}::jsonb));`,
	);
}

interface Run {
	exitCode: number | null;
	signal: string | number | null;
	out: string;
}

const privateDir = (name: string): string => mkdtempSync(join(scratch, `${name}_`));
/** Each scenario's own server surfaces: one media root each. */
const surfaces = {
	a: devServeIsolationEnv(),
	b: devServeIsolationEnv(),
	c: devServeIsolationEnv(),
};
type Scenario = keyof typeof surfaces;

async function cli(
	scenario: Scenario,
	dir: string,
	argv: readonly string[],
	extra: Record<string, string> = {},
): Promise<Run> {
	const inherited = Object.entries(Bun.env).filter(
		// Nor this suite's entity and languages: an install must bring its own.
		([key, value]) =>
			value !== undefined && !key.startsWith('DEDALO_INSTALL_') && !(key in ABORT_BOOT_ENV),
	) as [string, string][];
	const child = Bun.spawn(
		[process.execPath, 'run', join(ROOT, 'scripts/install.ts'), '--execute', ...argv],
		{
			cwd: ROOT,
			env: {
				...Object.fromEntries(inherited),
				DEDALO_INSTALL_PRIVATE_DIR: dir,
				// The install's own folder: the private-dir seam above moves only the installer's files.
				DEDALO_BACKUP_DIR: join(dir, 'backups', 'db'),
				DEDALO_TS_STATE_PATH: join(dir, 'ts_state.json'),
				DEDALO_SESSION_DB_PATH: join(dir, 'sessions.sqlite'),
				DEDALO_INSTALL_ROOT_PASSWORD: ROOT_PASSWORD,
				DEDALO_INSTALL_DB_PASSWORD: DB_PASSWORD,
				...surfaces[scenario],
				...extra,
			},
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	const [out, err, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, signal: child.signalCode ?? null, out: out + err };
}

const readRun = <T>(dir: string, file: string): T =>
	JSON.parse(readFileSync(join(dir, 'install', file), 'utf8')) as T;
const stateOf = (dir: string): InstallState => readRun(dir, 'install.state.json');

/** A secret in a printed line or in any run file. */
function leaked(dir: string, out: string): string[] {
	const runDir = join(dir, 'install');
	const files = existsSync(runDir)
		? readdirSync(runDir)
				.filter((name) => name.startsWith('install.'))
				.map((name) => readFileSync(join(runDir, name), 'utf8'))
		: [];
	return SECRETS.filter((secret) => [out, ...files].join('\n').includes(secret));
}

const connection = (name: string): string[] => [
	...['--route', 'developer', '--project', 'existing', '--db-name', dbName(name)],
	...['--db-user', config.db.user, '--db-host', config.db.host],
	...['--db-port', String(config.db.port), '--dev-port', String(DEV_PORT)],
	...(config.db.socket === '' ? [] : ['--db-socket', config.db.socket]),
	...devServeSocketArgs(),
];

const V7_ENV = join(scratch, 'old.env');
const V6_CONFIG = join(scratch, 'v6_config');
const V6_PAIR = {
	DEDALO_INSTALL_V6_INFORMATION: V6.information,
	DEDALO_INSTALL_V6_INFO_KEY: V6.infoKey,
};

/** A scenario's media folder of the project. */
const originals = (name: Scenario): string =>
	join(surfaces[name].DEDALO_TEST_MEDIA_ROOT as string, 'image', 'original');
const placeMedia = (name: Scenario): void => void mkdirSync(originals(name), { recursive: true });

beforeAll(async () => {
	if (!available) return;
	await sweepOrphanScratchDatabases(admin, PREFIX, { derivedSuffix: /^_[a-z]+$/ });
	for (const name of DATABASES) await run(admin, createSql(dbName(name)));
	await plantProject();
	const source = connOf('source');
	const dump = Bun.spawnSync(
		[
			resolvePgBinary('pg_dump'),
			...['-F', 'c', '-b', '-f', BACKUP],
			...connArgs(source),
			`--dbname=${source.database}`,
		],
		{ env: pgClientEnv(source) },
	);
	expect(dump.exitCode, dump.stderr.toString()).toBe(0);
	await run(admin, `DROP DATABASE "${dbName('b')}"`);
	await run(admin, `CREATE DATABASE "${dbName('b')}" TEMPLATE "${dbName('source')}"`);
	writeFileSync(
		V7_ENV,
		[
			'ENTITY=museum',
			'DB_NAME=the_old_one',
			'DB_USER=the_old_user',
			'DB_HOST=old.example.org',
			'DB_PASSWORD=the-old-db-password',
			'DEDALO_TIMEZONE=Europe/Rome',
			'DEDALO_LOCALE=it-IT',
			'DEDALO_APPLICATION_LANGS={"lg-ita":"Italiano","lg-eng":"English"}',
			'DEDALO_APPLICATION_LANGS_DEFAULT=lg-ita',
			'DEDALO_DATA_LANG_DEFAULT=lg-ita',
			'DEDALO_PROJECTS_DEFAULT_LANGS=["lg-ita","lg-eng"]',
			'DEDALO_SMTP_HOST=mail.example.org',
			`DEDALO_SMTP_PASS=${SMTP}`,
			'MEDIA_PATH=/srv/old/media',
			'ZZ_NOT_A_KEY=1',
			'',
		].join('\n'),
	);
	mkdirSync(V6_CONFIG);
	writeFileSync(
		join(V6_CONFIG, 'config.php'),
		`<?php
define('DEDALO_ENTITY', 'museum');
define('DEDALO_INFORMATION', '${V6.information}');
define('DEDALO_INFO_KEY', '${V6.infoKey}');
define('DEDALO_TIMEZONE', 'Europe/Rome');
define('DEDALO_LOCALE', 'it-IT');
define('DEDALO_APPLICATION_LANGS', ['lg-ita'=>'Italiano','lg-eng'=>'English']);
define('DEDALO_APPLICATION_LANGS_DEFAULT', 'lg-ita');
define('DEDALO_DATA_LANG_DEFAULT', 'lg-ita');
define('DEDALO_PROJECTS_DEFAULT_LANGS', ['lg-ita','lg-eng']);
define('EXCLUDE_DIFFUSION_ELEMENTS', ['test1','test2']);
`,
	);
}, 180_000);

afterAll(async () => {
	rmSync(scratch, { recursive: true, force: true });
	if (!available) return;
	for (const name of DATABASES) {
		await runPsqlScript(admin, `DROP DATABASE IF EXISTS "${dbName(name)}" WITH (FORCE)`);
	}
});

const drill = (name: string, work: () => Promise<void>) =>
	test.if(available)(`${name}${why}`, work, 600_000);

describe('an existing project is installed around its records', () => {
	const dirA = privateDir('a');
	const fromBackup = [
		...connection('a'),
		...['--project-backup', BACKUP],
		...['--project-config', 'v7_env', '--project-config-path', V7_ENV],
	];

	drill(
		'A: from a backup, killed after every step: the records, the settings, the passwords',
		async () => {
			placeMedia('a');
			let out = '';
			const before = await records('source');
			expect(before.length).toBeGreaterThan(10);
			const first = await cli('a', dirA, fromBackup, {
				...V6_PAIR,
				DEDALO_INSTALL_FAULT: 'persist_config:after',
			});
			expect(first.signal, first.out).toBe('SIGKILL');
			out += first.out;
			const { steps } = readRun<PlanFile>(dirA, 'install.plan.json');
			expect(steps).toContain('restore_project_database');
			for (const step of steps.slice(steps.indexOf('persist_config') + 1)) {
				const killed = await cli('a', dirA, [...fromBackup, '--resume'], {
					...V6_PAIR,
					DEDALO_INSTALL_FAULT: `${step}:after`,
				});
				expect(killed.signal, `${step}\n${killed.out}`).toBe('SIGKILL');
				out += killed.out;
			}
			const last = await cli('a', dirA, ['--resume'], V6_PAIR);
			expect(last.exitCode, last.out).toBe(0);
			out += last.out;
			expect(stateOf(dirA).outcome).toBe('complete');
			expect(await records('a')).toEqual(before);
			expect(await rootPasswordMatches(ROOT_PASSWORD, connOf('a'))).toBe(true);
			expect(
				await run(
					connOf('a'),
					"SELECT string->'dd133'->0->>'value' LIKE '$argon2id$%' FROM matrix_users WHERE section_id = 900001",
				),
			).toBe('t');
			const env = parseEnvFile(readFileSync(join(dirA, '.env'), 'utf8'));
			expect(env).toMatchObject({
				ENTITY: 'museum',
				DEDALO_TIMEZONE: 'Europe/Rome',
				DEDALO_SMTP_PASS: SMTP,
				DB_NAME: dbName('a'),
				DB_USER: config.db.user,
			});
			expect(env.ZZ_NOT_A_KEY).toBeUndefined();
			expect(env.MEDIA_PATH).not.toBe('/srv/old/media');
			expect(leaked(dirA, out)).toEqual([]);
			expect(out).not.toContain('the-old-db-password');
		},
	);

	drill('D: once complete it is never aborted', async () => {
		const before = await records('a');
		const abort = await cli('a', dirA, ['--abort', '--confirm-database', dbName('a')]);
		expect(abort.exitCode).not.toBe(0);
		expect(await records('a')).toEqual(before);
		expect(existsSync(join(dirA, '.env'))).toBe(true);
	});

	drill(
		'B: in place with v6 settings: backed up, changed, aborted — its records stay',
		async () => {
			placeMedia('b');
			const dir = privateDir('b');
			const before = await records('b');
			const killed = await cli(
				'b',
				dir,
				[
					...connection('b'),
					...['--project-source', 'database'],
					...['--project-config', 'v6_config', '--project-config-path', V6_CONFIG],
				],
				{ DEDALO_INSTALL_FAULT: 'check_root_login:after' },
			);
			expect(killed.signal, killed.out).toBe('SIGKILL');
			const moved = await run(
				connOf('b'),
				"SELECT count(*) FROM matrix_tools WHERE section_tipo = 'dd996' AND misc::text LIKE '%\"test1\"%'",
			);
			expect(moved).toBe('1');
			expect(await rootPasswordMatches(ROOT_PASSWORD, connOf('b'))).toBe(true);
			const backup = join(dir, 'backups', 'db', String(stateOf(dir).created.project_backup));
			expect(existsSync(backup)).toBe(true);

			const abort = await cli('b', dir, ['--abort', '--confirm-database', dbName('b')]);
			expect(abort.exitCode, abort.out).toBe(0);
			// A password that is part of the file's name is hidden there too (CI's is `postgres`).
			expect(abort.out).toContain(backup.replaceAll(DB_PASSWORD, '***'));
			expect(abort.out).toContain('converted where v6 had set them');
			expect(existsSync(backup)).toBe(true);
			expect(existsSync(join(dir, '.env'))).toBe(false);
			expect(existsSync(originals('b'))).toBe(true);
			expect(await records('b')).toEqual(before);
			expect(leaked(dir, killed.out + abort.out)).toEqual([]);
		},
	);

	drill(
		'C: missing media refuses before the restore; a wrong root password is asked again',
		async () => {
			const dir = privateDir('c');
			const argv = [
				...connection('c'),
				...['--project-backup', BACKUP],
				...['--project-config', 'v7_env', '--project-config-path', V7_ENV],
			];
			const noMedia = await cli('c', dir, argv, V6_PAIR);
			expect(noMedia.exitCode).not.toBe(0);
			expect(noMedia.out).toContain("none of Dédalo's media folders");
			expect(
				await run(connOf('c'), "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'"),
			).toBe('0');
			placeMedia('c');
			const wrong = await cli('c', dir, ['--resume'], {
				...V6_PAIR,
				DEDALO_INSTALL_ROOT_PASSWORD: 'not-the-one',
			});
			expect(wrong.exitCode).not.toBe(0);
			expect(wrong.out).toContain("is not this project's");
			const right = await cli('c', dir, ['--resume'], V6_PAIR);
			expect(right.exitCode, right.out).toBe(0);
			expect(leaked(dir, noMedia.out + wrong.out + right.out)).toEqual([]);
		},
	);

	drill('E: an abort needs neither the settings file nor the .env', async () => {
		placeMedia('c');
		for (const [fault, removed] of [
			['persist_config:before', 'settings'],
			['backup_project_database:after', '.env'],
		] as const) {
			const dir = privateDir('e');
			const settings = join(dir, 'old.env');
			writeFileSync(settings, readFileSync(V7_ENV));
			const before = await records('b');
			const killed = await cli(
				'c',
				dir,
				[
					...connection('b'),
					...['--project-source', 'database'],
					...['--project-config', 'v7_env', '--project-config-path', settings],
				],
				{ DEDALO_INSTALL_FAULT: fault },
			);
			expect(killed.signal, killed.out).toBe('SIGKILL');
			rmSync(settings);
			if (removed === '.env') rmSync(join(dir, '.env'));
			// Its private folder too: this checkout's own .env must not lend it an entity.
			const abort = await cli('c', dir, ['--abort', '--confirm-database', dbName('b')], {
				DEDALO_PRIVATE_DIR: dir,
			});
			expect(abort.exitCode, abort.out).toBe(0);
			expect(abort.out).toContain('install aborted');
			expect(await records('b')).toEqual(before);
		}
	});
});
