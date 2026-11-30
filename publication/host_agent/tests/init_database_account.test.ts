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
import {
	GENERATED_PASSWORD_ALPHABET,
	GENERATED_PASSWORD_LENGTH,
	generatedPassword,
	readV1Account,
	readV2Account,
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

	test("root through the socket (MariaDB's own row, as 12.2 prints it): reachable, with the databases and the accounts at localhost", () => {
		expect(
			judgeAdmin({
				databases: () => ok('information_schema\nmysql\nweb_museum\n'),
				grants: () => ok(ROOT_GRANT),
				accounts: () => ok('\nmariadb.sys\nmuseo_ro\nroot\nwith space\n'),
			}),
		).toEqual({
			reachable: true,
			databases: ['information_schema', 'mysql', 'web_museum'],
			accounts: ['mariadb.sys', 'museo_ro', 'root'],
		});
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

	test('forty characters of letters and digits, inside the secret grammar every reader shares', () => {
		const seen = new Set<string>();
		for (let round = 0; round < 50; round += 1) {
			const password = generatedPassword((count) => crypto.getRandomValues(new Uint8Array(count)));
			expect(password).toMatch(/^[A-Za-z0-9]{40}$/);
			expect(VALUE_GRAMMARS.secret.test(password)).toBe(true);
			seen.add(password);
		}
		expect(seen.size).toBe(50);
		expect([
			GENERATED_PASSWORD_LENGTH,
			GENERATED_PASSWORD_ALPHABET.length,
			new Set(GENERATED_PASSWORD_ALPHABET).size,
		]).toEqual([40, 62, 62]);
	});

	test('it IS the random bytes (never a constant), and a byte that would favour the first letters is drawn again', () => {
		// 62 symbols: bytes 0-247 map evenly (four each); 248-255 are thrown away, not folded onto A-H.
		const bytes = [248, 255, 0, 61, 62, 247, ...Array.from({ length: 80 }, () => 1)];
		expect(generatedPassword(serving(bytes))).toBe(`A9A9${'B'.repeat(36)}`);
		expect(generatedPassword(serving(Array.from({ length: 80 }, (_, index) => index)))).toBe(
			GENERATED_PASSWORD_ALPHABET.slice(0, 40),
		);
	});

	test('a random source that never gives a usable byte ends in a refusal, not in a loop or a short password', () => {
		expect(() => generatedPassword((count) => new Uint8Array(count).fill(255))).toThrow(
			/the random source gave no usable byte/,
		);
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
