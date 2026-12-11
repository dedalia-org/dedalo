/**
 * INIT CREATES THE DATABASES AND THE APIs' READ-ONLY ACCOUNT ITSELF (owner decision 2026-11-30) —
 * the pure pieces under the run (the door itself: tests/init_admin_door.test.ts):
 *
 *   - judgeAdmin: when init may do it at all, and why not otherwise;
 *   - the by-hand CREATE DATABASE is the door's own (one spelling);
 *   - generatedPassword, and the account a configuration file already holds (readV2Account,
 *     readV1Account) — read back from what init's own renderers write.
 *
 * The run that uses them is tests/init_run.test.ts ("init creates the databases and the
 * read-only account itself").
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnvFile } from '../src/env_file';
import { adminProvisionStatements } from '../src/exec';
import type { ExecResult } from '../src/provision/exec_contract';
import { accountDoneLine, accountUndo } from '../src/provision/init/act';
import {
	GENERATED_PASSWORD_ALPHABET,
	GENERATED_PASSWORD_CLASSES,
	GENERATED_PASSWORD_LENGTH,
	generatedPassword,
	readV1Account,
	readV1Connection,
	readV2Account,
	readV2Connection,
	renderV1Config,
	renderV2Env,
	VALUE_GRAMMARS,
} from '../src/provision/init/api_config';
import { createDatabaseStatement, judgeAdmin } from '../src/provision/init/grants';

const PASSWORD = 'Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0LzXcVbNm1Q';
const SOCKET = '/run/mysqld/mysqld.sock';

test('the CREATE DATABASE init prints on the by-hand path is the one its own door sends (one spelling)', () => {
	const sent = adminProvisionStatements({
		socket: SOCKET,
		databases: ['web_museum'],
		user: 'museo_ro',
		hosts: ['localhost'],
		account: 'keep',
		password: null,
	});
	expect(sent[0]).toBe(createDatabaseStatement('web_museum'));
	expect(sent[0]).toBe(
		'CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
	);
});

/* ── may init do it at all? ──────────────────────────────────────────────────────── */

describe("judgeAdmin: init creates nothing unless it is MariaDB's administrator — known before its first statement", () => {
	const ROOT_GRANT =
		"GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost` IDENTIFIED VIA mysql_native_password USING 'invalid' OR unix_socket WITH GRANT OPTION\nGRANT PROXY ON ''@'%' TO 'root'@'localhost' WITH GRANT OPTION\n";
	const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
	const never = (): ExecResult => {
		throw new Error('asked although an earlier question was not answered');
	};

	test("root through the socket (MariaDB's own row, as 12.2 prints it): reachable, with the databases and EVERY account at its host part", () => {
		expect(
			judgeAdmin({
				databases: () => ok('information_schema\nmysql\nweb_museum\n'),
				grants: () => ok(ROOT_GRANT),
				// `SELECT User, Host` in batch mode: tab-separated. The anonymous account, a role (no host), a host part with a netmask.
				accounts: () =>
					ok(
						'\tlocalhost\nmariadb.sys\tlocalhost\nmuseo_ro\t%\nmuseo_ro\t10.0.0.%\nroot\tlocalhost\nwith space\tlocalhost\nreader_role\t\nnet_ro\t10.0.0.0/255.0.0.0\n',
					),
			}),
		).toEqual({
			reachable: true,
			// MariaDB's own schemas are never a database the APIs could read (RCY-261): not listed.
			databases: ['web_museum'],
			accounts: [
				{ user: 'mariadb.sys', host: 'localhost' },
				// review d85c7665e6 F1: an account at '%' IS an account — read at 'localhost' only, it was "absent".
				{ user: 'museo_ro', host: '%' },
				{ user: 'museo_ro', host: '10.0.0.%' },
				{ user: 'root', host: 'localhost' },
				// It exists, at a host part init cannot write in a statement: known, never dropped.
				{ user: 'reader_role', host: null },
				{ user: 'net_ro', host: null },
			],
		});
	});

	test('an administrator whose privileges are listed one by one (a MariaDB not upgraded since an old release) is one all the same — when they hold what init needs, and the right to grant (review d85c7665e6 F7)', () => {
		const explicit = (privileges: string, option = ' WITH GRANT OPTION') =>
			judgeAdmin({
				databases: () => ok('mysql\n'),
				grants: () => ok(`GRANT ${privileges} ON *.* TO \`root\`@\`localhost\`${option}\n`),
				accounts: () => ok('root\tlocalhost\n'),
			}).reachable;
		const OLD_ROOT =
			'SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, RELOAD, SHUTDOWN, PROCESS, FILE, REFERENCES, INDEX, ALTER, SHOW DATABASES, SUPER, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, REPLICATION SLAVE, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, CREATE USER, EVENT, TRIGGER, CREATE TABLESPACE';
		expect(explicit(OLD_ROOT)).toBe(true);
		expect(explicit('SELECT, CREATE, CREATE USER')).toBe(true);
		// Each of the three is needed, and so is the right to grant.
		for (const lacking of ['CREATE, CREATE USER', 'SELECT, CREATE USER', 'SELECT, CREATE'])
			expect(explicit(lacking), lacking).toBe(false);
		expect(explicit(OLD_ROOT, '')).toBe(false);
	});

	test('why not, each cause its own word — and the later questions are not asked', () => {
		const cases: [ExecResult, string][] = [
			[{ code: 127, stdout: '', stderr: 'no MariaDB client' }, 'no_client'],
			[
				{
					code: 1,
					stdout: '',
					stderr: "ERROR 1698 (28000): Access denied for user 'root'@'localhost'",
				},
				'refused',
			],
			[
				{
					code: 1,
					stdout: '',
					stderr:
						"ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: NO)",
				},
				'refused',
			],
			[
				{
					code: 1,
					stdout: '',
					stderr: "ERROR 2002 (HY000): Can't connect to local server through socket",
				},
				'no_answer',
			],
			[{ code: 124, stdout: '', stderr: '' }, 'no_answer'],
		];
		for (const [databases, reason] of cases) {
			expect(
				judgeAdmin({ databases: () => databases, grants: never, accounts: never }),
				reason,
			).toEqual({ reachable: false, reason: reason as never });
		}
	});

	test('let in, but not the administrator: every privilege on ONE database, no right to grant, or mysql.user unreadable', () => {
		const limited = [
			'GRANT USAGE ON *.* TO `root`@`localhost`\nGRANT ALL PRIVILEGES ON `web`.* TO `root`@`localhost` WITH GRANT OPTION\n',
			'GRANT ALL PRIVILEGES ON *.* TO `root`@`localhost`\n',
			'GRANT SELECT, CREATE USER ON *.* TO `root`@`localhost` WITH GRANT OPTION\n',
			'',
		];
		for (const grants of limited) {
			expect(
				judgeAdmin({ databases: () => ok('mysql\n'), grants: () => ok(grants), accounts: never }),
				grants,
			).toEqual({ reachable: false, reason: 'not_administrator' });
		}
		expect(
			judgeAdmin({
				databases: () => ok('mysql\n'),
				grants: () => ({ code: 1, stdout: '', stderr: '' }),
				accounts: never,
			}),
		).toEqual({ reachable: false, reason: 'not_administrator' });
		expect(
			judgeAdmin({
				databases: () => ok('mysql\n'),
				grants: () => ok(ROOT_GRANT),
				accounts: () => ({ code: 1, stdout: '', stderr: 'ERROR 1142' }),
			}),
		).toEqual({ reachable: false, reason: 'not_administrator' });
	});
});

/* ── the password init generates; the account a file already holds ───────────────── */

describe('generatedPassword', () => {
	/** A random source that serves these bytes in turn, then zeroes. */
	const serving = (bytes: readonly number[]) => {
		let at = 0;
		return (count: number): Uint8Array =>
			Uint8Array.from({ length: count }, () => bytes[at++] ?? 0);
	};
	const ones = (count: number) => Array.from({ length: count }, () => 1);

	test('forty characters with an upper-case letter, a lower-case one, a digit and a sign — what a password rule asks for (review d85c7665e6 F2) — inside the secret grammar every reader shares', () => {
		const seen = new Set<string>();
		for (let round = 0; round < 200; round += 1) {
			const password = generatedPassword((count) => crypto.getRandomValues(new Uint8Array(count)));
			expect(password).toMatch(/^[A-Za-z0-9_.+:-]{40}$/);
			for (const cls of [/[A-Z]/, /[a-z]/, /[0-9]/, /[-_.+:]/]) expect(password).toMatch(cls);
			expect(VALUE_GRAMMARS.secret.test(password)).toBe(true);
			seen.add(password);
		}
		expect(seen.size).toBe(200);
		expect([
			GENERATED_PASSWORD_LENGTH,
			GENERATED_PASSWORD_ALPHABET.length,
			new Set(GENERATED_PASSWORD_ALPHABET).size,
		]).toEqual([40, 67, 67]);
	});

	test('the signs mean nothing to any reader of the password: no quote, backslash, dollar, hash, semicolon, equals or space', () => {
		expect(GENERATED_PASSWORD_CLASSES).toEqual([
			'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
			'abcdefghijklmnopqrstuvwxyz',
			'0123456789',
			'-_.+:',
		]);
		expect(GENERATED_PASSWORD_ALPHABET).not.toMatch(/['"\\$#;=\s`%&|<>(){}[\]*?!~^,/@]/);
	});

	test('it IS the random bytes (never a constant), and a byte that would favour the first characters is passed over', () => {
		// 67 characters: bytes 0-200 map evenly (three each); 201-255 are passed over, not folded onto the first 55.
		const bytes = [201, 255, 0, 26, 52, 62, 67, 200, ...ones(34)];
		expect(generatedPassword(serving(bytes))).toBe(`Aa0-A:${'B'.repeat(34)}`);
	});

	test('a draw that lacks a class is thrown away WHOLE and drawn again (never patched: every password that fits stays as likely as any other)', () => {
		// The first draw (160 bytes) is forty B's — no lower-case letter, digit or sign; the second fits.
		expect(generatedPassword(serving([...ones(160), 0, 26, 52, 62, ...ones(36)]))).toBe(
			`Aa0-${'B'.repeat(36)}`,
		);
	});

	test('a random source that never gives a password that fits ends in a refusal, not in a loop, a short password or one without a class', () => {
		for (const stuck of [255, 6]) {
			expect(
				() => generatedPassword((count) => new Uint8Array(count).fill(stuck)),
				String(stuck),
			).toThrow(/the random source gave no usable byte/);
		}
	});
});

describe('the account a configuration file already on this server holds', () => {
	const V2_TEMPLATE = readFileSync(
		join(import.meta.dir, '..', '..', 'server_api', 'v2', '.env.example'),
		'utf8',
	);
	const V1_TEMPLATE = readFileSync(
		join(
			import.meta.dir,
			'..',
			'..',
			'server_api',
			'v1',
			'config_api',
			'sample.server_config_api.php',
		),
		'utf8',
	);
	const v2 = renderV2Env(V2_TEMPLATE, {
		host: 'localhost',
		port: '3306',
		socket: SOCKET,
		user: 'museo_ro',
		password: PASSWORD,
		dbNames: ['web_museum'],
		deploymentMode: 'apache',
	});
	const v1 = renderV1Config(V1_TEMPLATE, {
		host: 'localhost',
		user: 'museo_ro',
		password: PASSWORD,
		entity: 'museo',
		webUserCode: 'web-code-12345',
		db: 'web_museum',
		transport: 'socket',
		socket: SOCKET,
		port: null,
	});

	test('read back from exactly what init writes: v2.env and the v1 configuration', () => {
		expect(readV2Account(v2, parseEnvFile)).toEqual({
			user: 'museo_ro',
			password: PASSWORD,
			socket: SOCKET,
		});
		expect(readV1Account(v1)).toEqual({ user: 'museo_ro', password: PASSWORD, socket: SOCKET });
	});

	// C8 S1 F4 / S2 F5 / S3 F3: the re-run's last screen checks the account a file holds, where it connects and what it reads.
	test('the connection read back: host, port and the databases each file names (v2 DB_NAMES, v1 $DEFAULT_DDBB)', () => {
		const shop = renderV2Env(V2_TEMPLATE, {
			host: 'db.example.org',
			port: '3307',
			socket: null,
			user: 'museo_ro',
			password: PASSWORD,
			dbNames: ['web_museum', 'web_shop'],
			deploymentMode: 'apache',
		});
		expect(readV2Connection(shop, parseEnvFile, '3306')).toEqual({
			user: 'museo_ro',
			password: PASSWORD,
			socket: null,
			host: 'db.example.org',
			port: '3307',
			databases: ['web_museum', 'web_shop'],
		});
		expect(readV1Connection(v1, '3306')).toEqual({
			user: 'museo_ro',
			password: PASSWORD,
			socket: SOCKET,
			host: 'localhost',
			port: '3306',
			databases: ['web_museum'],
		});
		const tcp = renderV1Config(V1_TEMPLATE, {
			host: '10.0.0.5',
			user: 'museo_ro',
			password: PASSWORD,
			entity: 'museo',
			webUserCode: 'web-code-12345',
			db: 'web_shop',
			transport: 'tcp',
			socket: null,
			port: '3310',
		});
		expect(readV1Connection(tcp, '3306')).toMatchObject({
			host: '10.0.0.5',
			port: '3310',
			socket: null,
			databases: ['web_shop'],
		});
		expect(readV2Connection(V2_TEMPLATE, parseEnvFile, '3306')).toBeNull();
		expect(readV1Connection('<?php\n', '3306')).toBeNull();
	});

	test('a file over the network holds no socket; one that does not read as init wrote it holds nothing', () => {
		const tcp = renderV1Config(V1_TEMPLATE, {
			host: '127.0.0.1',
			user: 'museo_ro',
			password: PASSWORD,
			entity: 'museo',
			webUserCode: 'web-code-12345',
			db: 'web_museum',
			transport: 'tcp',
			socket: null,
			port: '3306',
		});
		expect(readV1Account(tcp)).toEqual({ user: 'museo_ro', password: PASSWORD, socket: null });
		// The untouched templates: an empty or placeholder password is not an account.
		expect(readV2Account(V2_TEMPLATE, parseEnvFile)).toBeNull();
		expect(readV1Account('<?php\n')).toBeNull();
		expect(readV1Account(v1.replace(`'${PASSWORD}'`, "'short'"))).toBeNull();
		expect(readV1Account(`${v1}\ndefine('MYSQL_DEDALO_USERNAME_CONN', 'other');\n`)).toBeNull();
		expect(
			readV2Account('not an env file \u0000', () => {
				throw new Error('unparsable');
			}),
		).toBeNull();
		expect(
			readV2Account(v2.replace("DB_USER='museo_ro'", "DB_USER='a b'"), parseEnvFile),
		).toBeNull();
	});
});

// C11 review #2: "never a DROP of what init did not create" — the undo of a stopped run takes back
// only a database absent before this run and an account created now. An operator abandoning the
// install runs these lines: one too many drops published data or an account init never made.
describe('accountUndo: only what this run created', () => {
	const plan = {
		socket: '/run/mysqld/mysqld.sock',
		databases: ['web_museo', 'web_shop'],
		user: 'museo_ro',
		hosts: ['localhost', '127.0.0.1'],
		account: 'create' as const,
	};
	const drop = (statement: string) => `mariadb --socket=/run/mysqld/mysqld.sock -e "${statement}"`;
	const dropDb = (name: string) =>
		`mariadb --socket=/run/mysqld/mysqld.sock -e 'DROP DATABASE \`${name}\`'`;
	test('a database there before is never dropped; one absent before is', () => {
		expect(accountUndo(plan, ['web_museo'])).toEqual([
			dropDb('web_shop'),
			drop("DROP USER 'museo_ro'@'localhost'"),
			drop("DROP USER 'museo_ro'@'127.0.0.1'"),
		]);
		expect(
			accountUndo(plan, ['web_museo', 'web_shop']).some((line) => line.includes('DROP DATABASE')),
		).toBe(false);
	});
	test('a before-state unknown (MariaDB did not answer) drops no database', () => {
		expect(accountUndo(plan, null).some((line) => line.includes('DROP DATABASE'))).toBe(false);
	});
	test('a kept or re-passworded account is never dropped; a created one, once per host', () => {
		for (const account of ['keep', 'reset'] as const)
			expect(accountUndo({ ...plan, account }, ['web_museo', 'web_shop'])).toEqual([]);
		expect(accountUndo(plan, ['web_museo', 'web_shop'])).toEqual([
			drop("DROP USER 'museo_ro'@'localhost'"),
			drop("DROP USER 'museo_ro'@'127.0.0.1'"),
		]);
	});
});

/** C8 S1 F3 / S2 F6 / S3 F5: `[done] api_config.database_account: done` named nothing it created. */
describe('accountDoneLine: what the step did, by name', () => {
	const plan = {
		databases: ['web_museo', 'web_shop'],
		user: 'museo_ro',
		hosts: ['localhost'],
		account: 'create' as const,
	};
	test("created vs found, by the administrator's list taken before; the account and what it reads", () => {
		expect(accountDoneLine(plan, ['mysql', 'web_shop'])).toBe(
			'created the empty database web_museo; database web_shop already there, left as it is; created the MariaDB account museo_ro@localhost — it can only read: SELECT on web_museo, web_shop',
		);
		expect(accountDoneLine({ ...plan, databases: ['web_museo'] }, [])).toBe(
			'created the empty database web_museo; created the MariaDB account museo_ro@localhost — it can only read: SELECT on web_museo',
		);
	});
	test('before-state unknown: never claims it created what may have been there; reset and keep say so', () => {
		expect(accountDoneLine(plan, null)).toStartWith(
			'database web_museo, web_shop created where it was missing; created the MariaDB account',
		);
		expect(accountDoneLine({ ...plan, account: 'reset' }, ['web_museo', 'web_shop'])).toContain(
			'gave the MariaDB account museo_ro@localhost a new password',
		);
		expect(
			accountDoneLine({ ...plan, account: 'keep', hosts: ['localhost', '127.0.0.1'] }, [
				'web_museo',
				'web_shop',
			]),
		).toContain('kept the MariaDB account museo_ro@localhost, 127.0.0.1 and its password');
	});
});
