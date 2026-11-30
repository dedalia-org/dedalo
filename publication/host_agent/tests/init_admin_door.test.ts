/**
 * THE ONE DOOR THROUGH WHICH INIT CHANGES MARIADB (owner decision 2026-11-30: init creates the
 * databases and the APIs' read-only account itself; spec §9.3) — and the two read-only questions
 * beside it:
 *
 *   - adminProvisionStatements: the WHOLE text of what init changes in MariaDB — exact, and
 *     SELECT-only on the named databases;
 *   - mariadbAdminProvision: those statements on the client's STDIN; the password in no argv, no
 *     environment, no file; the client's stderr reduced to its error number (on an error the
 *     client prints the statement it was running);
 *   - mariadbAdminGrants / mariadbAdminAccounts: fixed statements, the socket-only option file.
 *
 * Seams: SyncSpawner + ExecProbe (src/exec.ts), a scratch option-file base. The real `mariadb`
 * client is never started; the fake spawner reads the option file while it exists, exactly when
 * the client would.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecProbe, ExecResult, SyncSpawner, SyncSpawnOptions } from '../src/exec';
import { adminProvisionStatements, initExec, PROVISION_PATH } from '../src/exec';
import type { AdminProvisionRequest } from '../src/provision/exec_contract';
import {
	DATABASE_CREATE_OPTIONS,
	MARIADB_ACCOUNTS_STATEMENT,
	MARIADB_GRANTS_TIMEOUT_MS,
} from '../src/provision/exec_contract';

const PASSWORD = 'Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0LzXcVbNm1Q';
const SOCKET = '/run/mysqld/mysqld.sock';
const REQUEST: AdminProvisionRequest = {
	socket: SOCKET,
	databases: ['web_museum', 'web-shop.2'],
	user: 'museo_ro',
	hosts: ['localhost'],
	account: 'create',
	password: PASSWORD,
};
const OK: ExecResult = { code: 0, stdout: '', stderr: '' };

/* ── the statements ──────────────────────────────────────────────────────────────── */

describe('adminProvisionStatements: the whole text of what init changes in MariaDB', () => {
	test('create: each database if it is missing, the account if it is missing, SELECT on each named database — exactly', () => {
		expect(adminProvisionStatements(REQUEST)).toEqual([
			'CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
			'CREATE DATABASE IF NOT EXISTS `web-shop.2` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
			`CREATE USER IF NOT EXISTS 'museo_ro'@'localhost' IDENTIFIED BY '${PASSWORD}';`,
			// `_` is "any one character" in a database-level GRANT unless written `\_`.
			"GRANT SELECT ON `web\\_museum`.* TO 'museo_ro'@'localhost';",
			"GRANT SELECT ON `web-shop.2`.* TO 'museo_ro'@'localhost';",
		]);
	});

	test("the character set and collation are the contract's one constant (what the by-hand statement is printed with too)", () => {
		expect(DATABASE_CREATE_OPTIONS).toBe('CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
		expect(adminProvisionStatements(REQUEST)[0]).toBe(
			`CREATE DATABASE IF NOT EXISTS \`web_museum\` ${DATABASE_CREATE_OPTIONS};`,
		);
	});

	test('reset: the same, and ALTER USER right after the CREATE USER — the only shape that changes an existing password', () => {
		const statements = adminProvisionStatements({ ...REQUEST, account: 'reset' });
		expect(statements.slice(2, 4)).toEqual([
			`CREATE USER IF NOT EXISTS 'museo_ro'@'localhost' IDENTIFIED BY '${PASSWORD}';`,
			`ALTER USER 'museo_ro'@'localhost' IDENTIFIED BY '${PASSWORD}';`,
		]);
		expect(adminProvisionStatements(REQUEST).some((line) => line.startsWith('ALTER '))).toBe(false);
	});

	test('keep: no statement names a password or the account outside a GRANT', () => {
		const statements = adminProvisionStatements({ ...REQUEST, account: 'keep', password: null });
		expect(statements.map((line) => line.split(' ').slice(0, 2).join(' '))).toEqual([
			'CREATE DATABASE',
			'CREATE DATABASE',
			'GRANT SELECT',
			'GRANT SELECT',
		]);
		expect(statements.join('\n')).not.toMatch(/IDENTIFIED|ALTER|CREATE USER/);
		// …and a password given to an account that keeps its own is a contradiction, refused.
		expect(() => adminProvisionStatements({ ...REQUEST, account: 'keep' })).toThrow(
			/keeps its password is given none/,
		);
	});

	test("the host parts (review d85c7665e6 F1): an account that exists is named WHERE IT IS — every row of it, never a new one beside it at 'localhost'", () => {
		const kept = adminProvisionStatements({
			...REQUEST,
			databases: ['web_museum'],
			hosts: ['%', '10.0.0.%'],
			account: 'keep',
			password: null,
		});
		expect(kept).toEqual([
			'CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
			"GRANT SELECT ON `web\\_museum`.* TO 'museo_ro'@'%';",
			"GRANT SELECT ON `web\\_museum`.* TO 'museo_ro'@'10.0.0.%';",
		]);
		const reset = adminProvisionStatements({
			...REQUEST,
			databases: ['web'],
			hosts: ['%'],
			account: 'reset',
		});
		expect(reset.slice(1)).toEqual([
			`CREATE USER IF NOT EXISTS 'museo_ro'@'%' IDENTIFIED BY '${PASSWORD}';`,
			`ALTER USER 'museo_ro'@'%' IDENTIFIED BY '${PASSWORD}';`,
			"GRANT SELECT ON `web`.* TO 'museo_ro'@'%';",
		]);
		expect(reset.join('\n')).not.toContain("'localhost'");
		// init CREATES an account at 'localhost' and nowhere else; a host part is judged like every other value.
		const refused: [readonly unknown[] | unknown, 'create' | 'keep', RegExp][] = [
			[['%'], 'create', /created at 'localhost' and nowhere else/],
			[['localhost', '%'], 'create', /created at 'localhost' and nowhere else/],
			[[], 'keep', /needs the host part/],
			['localhost', 'keep', /needs the host part/],
			[["%' IDENTIFIED BY 'x"], 'keep', /host part is outside its grammar/],
			[['10.0.0.0/255.0.0.0'], 'keep', /host part is outside its grammar/],
			[['%', '%'], 'keep', /host part is named twice/],
		];
		for (const [hosts, account, message] of refused) {
			expect(
				() =>
					adminProvisionStatements({
						...REQUEST,
						hosts: hosts as string[],
						account,
						password: account === 'keep' ? null : PASSWORD,
					}),
				JSON.stringify(hosts),
			).toThrow(message);
		}
	});

	test('SELECT and nothing else, on the named databases and nothing else, at localhost and nowhere else — whatever the request', () => {
		for (const account of ['create', 'reset', 'keep'] as const) {
			const statements = adminProvisionStatements({
				...REQUEST,
				account,
				password: account === 'keep' ? null : PASSWORD,
			});
			for (const line of statements) {
				expect(line).toMatch(
					/^(CREATE DATABASE IF NOT EXISTS `[^`]+` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci|CREATE USER IF NOT EXISTS 'museo_ro'@'localhost' IDENTIFIED BY '[A-Za-z0-9]+'|ALTER USER 'museo_ro'@'localhost' IDENTIFIED BY '[A-Za-z0-9]+'|GRANT SELECT ON `[^`]+`\.\* TO 'museo_ro'@'localhost');$/,
				);
			}
			const grants = statements.filter((line) => line.startsWith('GRANT '));
			expect(grants).toHaveLength(REQUEST.databases.length);
			expect(statements.join('\n')).not.toMatch(
				/\*\.\*|ALL PRIVILEGES|GRANT OPTION|INSERT|UPDATE|DELETE|DROP|'%'/,
			);
		}
	});

	test('every value is judged first: a name that could close a quote or a backtick never reaches a statement', () => {
		const refused: [Partial<Record<keyof AdminProvisionRequest, unknown>>, RegExp][] = [
			[{ user: "x'@'%" }, /MariaDB user is outside its grammar/],
			[{ user: 'a b' }, /MariaDB user is outside its grammar/],
			[{ databases: ['web`; DROP DATABASE mysql; --'] }, /database name is outside its grammar/],
			[{ databases: ['web$db'] }, /database name is outside its grammar/],
			[{ databases: ['a'.repeat(65)] }, /database name is outside its grammar/],
			[{ databases: [] }, /at least one database/],
			[{ databases: ['web', 'web'] }, /named twice/],
			[{ databases: 'web' }, /at least one database/],
			[{ password: "p'; GRANT ALL ON *.* TO 'x'@'%" }, /MariaDB secret is outside its grammar/],
			[{ password: 'back\\slash-password' }, /MariaDB secret is outside its grammar/],
			[{ password: 'short' }, /MariaDB secret is outside its grammar/],
			[{ password: null }, /MariaDB secret is outside its grammar/],
			[{ account: 'drop' }, /'create', 'reset' or 'keep'/],
		];
		for (const [patch, message] of refused) {
			expect(
				() => adminProvisionStatements({ ...REQUEST, ...patch } as AdminProvisionRequest),
				JSON.stringify(Object.keys(patch)),
			).toThrow(message);
		}
		// A refusal never repeats the value (one of them is a password).
		try {
			adminProvisionStatements({ ...REQUEST, password: 'has a space in it' });
			throw new Error('not refused');
		} catch (error) {
			expect((error as Error).message).not.toContain('has a space');
		}
	});
});

/* ── the door ────────────────────────────────────────────────────────────────────── */

const FILE = { type: 'file' as const, uid: 0, mode: 0o755 };
const probeOf = (present: readonly string[]): ExecProbe => ({
	lstat: (path) => (present.includes(path) ? FILE : null),
	realpath: () => null,
});

/** A door on a scratch base whose spawner reads the option file while it exists, exactly when the client would. */
function doorWorld(
	answer: () => ExecResult = () => OK,
	present: readonly string[] = ['/usr/bin/mariadb'],
) {
	const base = mkdtempSync(join(tmpdir(), 'dd_admin_base.'));
	const calls: { argv: readonly string[]; options: SyncSpawnOptions }[] = [];
	const seen: { file: string; text: string; fileMode: number; dirMode: number }[] = [];
	const spawner: SyncSpawner = {
		run(argv, options) {
			calls.push({ argv, options });
			const file = (argv.find((arg) => arg.startsWith('--defaults-file=')) ?? '').slice(
				'--defaults-file='.length,
			);
			seen.push({
				file,
				text: readFileSync(file, 'utf8'),
				fileMode: statSync(file).mode & 0o777,
				dirMode: statSync(dirname(file)).mode & 0o777,
			});
			return answer();
		},
	};
	return {
		base,
		calls,
		seen,
		exec: initExec(spawner, probeOf(present), base),
		done: () => rmSync(base, { recursive: true, force: true }),
	};
}

describe('mariadbAdminProvision: the statements on stdin, the password nowhere else', () => {
	test('the exact argv (no statement, no --execute), the statements as the stdin bytes, the root PATH, the ceiling', () => {
		const w = doorWorld();
		try {
			expect(w.exec.mariadbAdminProvision(REQUEST)).toEqual(OK);
			expect(w.calls).toHaveLength(1);
			const { argv, options } = w.calls[0] as (typeof w.calls)[number];
			expect(argv).toEqual([
				'/usr/bin/mariadb',
				`--defaults-file=${w.seen[0]?.file}`,
				'--batch',
				'--skip-column-names',
				'--connect-timeout=5',
			]);
			expect(new TextDecoder().decode(options.input)).toBe(
				`${adminProvisionStatements(REQUEST).join('\n')}\n`,
			);
			expect({ env: options.env, timeoutMs: options.timeoutMs, cwd: options.cwd }).toEqual({
				env: { PATH: PROVISION_PATH, LC_ALL: 'C' },
				timeoutMs: MARIADB_GRANTS_TIMEOUT_MS,
				cwd: undefined,
			});
		} finally {
			w.done();
		}
	});

	test('THE PASSWORD: not in argv, not in the environment, not in the option file — and the file and its directory are gone', () => {
		const w = doorWorld();
		try {
			w.exec.mariadbAdminProvision(REQUEST);
			const { argv, options } = w.calls[0] as (typeof w.calls)[number];
			expect(argv.join('\n')).not.toContain(PASSWORD);
			expect(argv.join('\n')).not.toMatch(/IDENTIFIED|GRANT|CREATE/);
			expect(JSON.stringify(options.env)).not.toContain(PASSWORD);
			// The option file: the socket and nothing else — no account, no password (root is MariaDB's unix_socket administrator).
			expect(w.seen[0]?.text).toBe(`[client]\nsocket=${SOCKET}\nprotocol=socket\n`);
			expect([w.seen[0]?.fileMode, w.seen[0]?.dirMode]).toEqual([0o600, 0o700]);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test("the client's stderr never comes back as it came: on an error it holds the statement, password and all", () => {
		const echoed = `--------------\nALTER USER 'museo_ro'@'localhost' IDENTIFIED BY '${PASSWORD}'\n--------------\n\nERROR 1396 (HY000) at line 3: Operation ALTER USER failed for 'museo_ro'@'localhost'\n`;
		const w = doorWorld(() => ({ code: 1, stdout: `leaked ${PASSWORD}`, stderr: echoed }));
		try {
			const result = w.exec.mariadbAdminProvision({ ...REQUEST, account: 'reset' });
			expect(result).toEqual({ code: 1, stdout: '', stderr: 'ERROR 1396 at line 3' });
			expect(JSON.stringify(result)).not.toContain(PASSWORD);
		} finally {
			w.done();
		}
		// An stderr with no error number is dropped whole.
		const silent = doorWorld(() => ({
			code: 1,
			stdout: '',
			stderr: `something about '${PASSWORD}'`,
		}));
		try {
			expect(silent.exec.mariadbAdminProvision(REQUEST)).toEqual({
				code: 1,
				stdout: '',
				stderr: '',
			});
		} finally {
			silent.done();
		}
	});

	test('a request outside its grammar: nothing is written, nothing is spawned', () => {
		const w = doorWorld();
		try {
			expect(() => w.exec.mariadbAdminProvision({ ...REQUEST, user: "x'y" })).toThrow(
				/outside its grammar/,
			);
			expect(() =>
				w.exec.mariadbAdminProvision({ ...REQUEST, socket: '/run/../etc/passwd' }),
			).toThrow(/must not contain '\.\.'/);
			expect(() => w.exec.mariadbAdminProvision({ ...REQUEST, socket: 'run/mysqld.sock' })).toThrow(
				/socket is outside its grammar/,
			);
			expect(w.calls).toEqual([]);
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test('MariaDB does not answer in time (the spawn ceiling, exit 124): the code alone comes back — nothing the killed client had printed', () => {
		const w = doorWorld(() => ({
			code: 124,
			stdout: `half of ${PASSWORD}`,
			// What a client killed mid-answer may have got out: half an error line. Not read: it was not allowed to finish.
			stderr: `ERROR 2013 (HY000) at line 3: Lost connection; was running IDENTIFIED BY '${PASSWORD}'\n/usr/bin/mariadb: timed out after 15000 ms`,
		}));
		try {
			expect(w.exec.mariadbAdminProvision(REQUEST)).toEqual({ code: 124, stdout: '', stderr: '' });
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});

	test('no MariaDB client on this server: exit 127, nothing written, nothing spawned', () => {
		const w = doorWorld(() => OK, []);
		try {
			expect(w.exec.mariadbAdminProvision(REQUEST)).toEqual({ code: 127, stdout: '', stderr: '' });
			expect(w.calls).toEqual([]);
		} finally {
			w.done();
		}
	});
});

describe('mariadbAdminGrants / mariadbAdminAccounts: the two read-only questions of the administrator', () => {
	test('fixed statements, the socket-only option file, no stdin', () => {
		const w = doorWorld();
		try {
			w.exec.mariadbAdminGrants(SOCKET);
			w.exec.mariadbAdminAccounts(SOCKET);
			expect(w.calls.map((call) => call.argv.at(-1))).toEqual([
				'--execute=SHOW GRANTS',
				`--execute=${MARIADB_ACCOUNTS_STATEMENT}`,
			]);
			// EVERY account, with its host part (review d85c7665e6 F1): never a WHERE on the host, never a password column.
			expect(MARIADB_ACCOUNTS_STATEMENT).toBe('SELECT User, Host FROM mysql.user');
			for (const [index, call] of w.calls.entries()) {
				expect(call.options.input).toBeUndefined();
				expect(w.seen[index]?.text).toBe(`[client]\nsocket=${SOCKET}\nprotocol=socket\n`);
			}
			expect(readdirSync(w.base)).toEqual([]);
		} finally {
			w.done();
		}
	});
});
