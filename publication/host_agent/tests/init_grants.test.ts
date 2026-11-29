/**
 * init/grants.ts — is the APIs' MariaDB account really read-only? (clarity plan P4.) SELECT only:
 * said. Anything more: a WARNING naming it, with the exact REVOKE. Not checked (no account yet,
 * MariaDB silent, no client): a note, never a block. And nothing of MariaDB's answer is printed
 * as it came: `SHOW GRANTS` carries the account's password hash.
 */
import { describe, expect, test } from 'bun:test';
import type { ExecResult } from '../src/provision/exec_contract';
import {
	grantExcess,
	grantsLines,
	judgeGrants,
	parseGrants,
	SHOW_GRANTS_BY_HAND,
} from '../src/provision/init/grants';

const HASH = '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19';
const USAGE = `GRANT USAGE ON *.* TO \`web_ro\`@\`localhost\` IDENTIFIED BY PASSWORD '${HASH}'`;
/** The databases the APIs read, as the run wrote them. */
const MUSEUM = ['web_museum'];
const WEB = ['web'];
const answer = (...lines: string[]): ExecResult => ({
	code: 0,
	stdout: `${lines.join('\n')}\n`,
	stderr: '',
});

describe('parseGrants', () => {
	test('privileges, object and account of each line; column lists dropped; the hash never kept', () => {
		const parsed = parseGrants(
			[
				USAGE,
				'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`',
				"GRANT SELECT (id, name), INSERT ON `web`.`t` TO 'web_ro'@'%' WITH GRANT OPTION",
				'',
			].join('\n'),
		);
		expect(parsed).toEqual({
			grants: [
				{
					privileges: ['USAGE'],
					object: '*.*',
					account: "'web_ro'@'localhost'",
					grantOption: false,
				},
				{
					privileges: ['SELECT'],
					object: '`web\\_museum`.*',
					account: "'web_ro'@'localhost'",
					grantOption: false,
				},
				{
					privileges: ['SELECT', 'INSERT'],
					object: '`web`.`t`',
					account: "'web_ro'@'%'",
					grantOption: true,
				},
			],
			roles: [],
			unread: 0,
		});
		expect(JSON.stringify(parsed)).not.toContain(HASH);
	});

	test('a role, and lines that fit no grammar (counted, never kept)', () => {
		const parsed = parseGrants(
			[
				'GRANT `editors` TO `web_ro`@`localhost`',
				'GRANT writers TO "web_ro"@"127.0.0.1"',
				'SET DEFAULT ROLE x',
				'GRANT SELECT ON `a`.* TO `bad user`@`h`',
				'GRANT se-lect ON `a`.* TO `u`@`h`',
				'GRANT SELECT ON a.* TO `u`@`h`',
				'GRANT `r` TO nobody',
			].join('\n'),
		);
		expect(parsed.roles).toEqual([
			{ role: 'editors', account: "'web_ro'@'localhost'" },
			{ role: 'writers', account: "'web_ro'@'127.0.0.1'" },
		]);
		expect(parsed.grants).toEqual([]);
		expect(parsed.unread).toBe(5);
	});

	test('a routine or table object keyword is not part of the object', () => {
		expect(parseGrants('GRANT EXECUTE ON PROCEDURE `web`.`p` TO `u`@`h`').grants[0]).toMatchObject({
			privileges: ['EXECUTE'],
			object: '`web`.`p`',
		});
	});
});

describe('judgeGrants', () => {
	test('SELECT only → read-only', () => {
		expect(
			judgeGrants(answer(USAGE, 'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`'), MUSEUM),
		).toEqual({ kind: 'read_only' });
	});

	test('an extra privilege → excess, each with its REVOKE on the same object and account', () => {
		const verdict = judgeGrants(
			answer(USAGE, 'GRANT SELECT, INSERT, UPDATE ON `web\\_museum`.* TO `web_ro`@`localhost`'),
			MUSEUM,
		);
		expect(verdict).toEqual({
			kind: 'excess',
			excess: [
				{
					what: 'INSERT on `web\\_museum`.*',
					revoke: "REVOKE INSERT ON `web\\_museum`.* FROM 'web_ro'@'localhost';",
				},
				{
					what: 'UPDATE on `web\\_museum`.*',
					revoke: "REVOKE UPDATE ON `web\\_museum`.* FROM 'web_ro'@'localhost';",
				},
			],
		});
	});

	test('ALL PRIVILEGES, the right to grant, and a role are each named with their own REVOKE', () => {
		const excess = grantExcess(
			parseGrants(
				[
					'GRANT ALL PRIVILEGES ON *.* TO `web_ro`@`%` WITH GRANT OPTION',
					'GRANT `editors` TO `web_ro`@`%`',
				].join('\n'),
			),
			MUSEUM,
		);
		expect(excess.map((row) => row.revoke)).toEqual([
			"REVOKE ALL PRIVILEGES ON *.* FROM 'web_ro'@'%';",
			"REVOKE GRANT OPTION ON *.* FROM 'web_ro'@'%';",
			"REVOKE 'editors' FROM 'web_ro'@'%';",
		]);
		expect(excess[1]?.what).toContain('the right to give its privileges');
		expect(excess[2]?.what).toContain('the role editors');
	});

	test('SELECT wider than the databases the APIs read → a WARNING naming it, with its REVOKE (review 2026-11-29)', () => {
		const scoped = (line: string) => {
			const verdict = judgeGrants(answer(USAGE, line), MUSEUM);
			expect(verdict.kind, line).toBe('excess');
			return verdict.kind === "excess" ? verdict.excess : [];
		};
		// every database
		expect(scoped('GRANT SELECT ON *.* TO `web_ro`@`localhost`')).toEqual([
			{
				what: 'SELECT on every database (*.*)',
				revoke: "REVOKE SELECT ON *.* FROM 'web_ro'@'localhost';",
				scope: true,
			},
		]);
		// a database the draft never named (beside the right one: only the other is named)
		const other = scoped(
			'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`\nGRANT SELECT ON `dedalo\\_work`.* TO `web_ro`@`localhost`',
		);
		expect(other.map((row) => row.what)).toEqual([
			'SELECT on `dedalo\\_work`.*: a database the draft does not name',
		]);
		expect(other[0]?.revoke).toBe("REVOKE SELECT ON `dedalo\\_work`.* FROM 'web_ro'@'localhost';");
		// a pattern: unescaped _ or % matches more than the named database
		for (const pattern of ['`web_museum`.*', '`web%`.*', '`%`.*'])
			expect(scoped(`GRANT SELECT ON ${pattern} TO \`web_ro\`@\`localhost\``)[0]?.what).toContain(
				'a name pattern that can match databases beyond web_museum',
			);
		// a table of a named database is inside the scope
		expect(
			judgeGrants(answer(USAGE, 'GRANT SELECT ON `web\\_museum`.`t` TO `web_ro`@`localhost`'), MUSEUM),
		).toEqual({ kind: 'read_only' });
		// the warning says it READS too much (not that it can change things)
		const lines = grantsLines('web_ro', judgeGrants(answer('GRANT SELECT ON *.* TO `web_ro`@`h`'), MUSEUM));
		expect(lines[0]).toStartWith(
			'WARNING: the MariaDB account web_ro can read more than the databases the public APIs publish.',
		);
		expect(lines).toContain("    REVOKE SELECT ON *.* FROM 'web_ro'@'h';");
	});

	test('not answered → a note that says why in words, never what the client printed', () => {
		const reasons = (result: ExecResult) => {
			const verdict = judgeGrants(result, MUSEUM);
			expect(verdict.kind).toBe('note');
			return (verdict as { reason: string }).reason;
		};
		const denied =
			"ERROR 1045 (28000): Access denied for user 'web_ro'@'localhost' (using password: YES)";
		expect(reasons({ code: 1, stdout: '', stderr: denied })).toBe(
			'MariaDB refused the account: it does not exist yet, or its password is not the one typed here',
		);
		expect(reasons({ code: 1, stdout: '', stderr: 'ERROR 1698 (28000): Access denied' })).toContain(
			'does not exist yet',
		);
		expect(
			reasons({
				code: 1,
				stdout: '',
				stderr:
					"ERROR 2002 (HY000): Can't connect to local server through socket '/run/x.sock' (2)",
			}),
		).toBe('MariaDB does not answer where the API configuration says it is');
		expect(reasons({ code: 1, stdout: '', stderr: 'ERROR 2003 (HY000): …' })).toContain(
			'does not answer',
		);
		expect(
			reasons({ code: 1, stdout: '', stderr: 'ERROR 1130 (HY000): Host is not allowed' }),
		).toContain('host part does not match');
		expect(reasons({ code: 1, stdout: '', stderr: 'ERROR 1049 (42000): Unknown database' })).toBe(
			'the MariaDB client ended with error 1049',
		);
		expect(reasons({ code: 2, stdout: '', stderr: 'something else' })).toBe(
			'the MariaDB client ended with exit 2',
		);
		expect(reasons({ code: 127, stdout: '', stderr: 'no MariaDB client' })).toContain(
			'no MariaDB command-line client',
		);
		expect(reasons({ code: 124, stdout: '', stderr: '' })).toBe('MariaDB did not answer in time');
	});

	test('an answer that cannot be read is a note, not "read-only"', () => {
		expect(
			judgeGrants(answer('GRANT SELECT ON `web`.* TO `web_ro`@`localhost`', 'something new'), WEB),
		).toEqual({ kind: 'note', reason: 'MariaDB answered, but 1 of its lines could not be read' });
		expect(judgeGrants({ code: 0, stdout: '', stderr: '' }, WEB)).toEqual({
			kind: 'note',
			reason: 'MariaDB answered, but with no grant',
		});
	});
});

describe('grantsLines', () => {
	test('read-only: one line', () => {
		expect(grantsLines('web_ro', { kind: 'read_only' })).toEqual([
			'the MariaDB account web_ro can only read (SELECT): as it should be',
		]);
	});

	test('excess: a WARNING naming each privilege, then each REVOKE', () => {
		const lines = grantsLines(
			'web_ro',
			judgeGrants(answer(USAGE, 'GRANT SELECT, DELETE ON `web`.* TO `web_ro`@`localhost`'), WEB),
		);
		expect(lines[0]).toStartWith('WARNING: the MariaDB account web_ro can do more than read.');
		expect(lines).toContain('    DELETE on `web`.*');
		expect(lines).toContain("    REVOKE DELETE ON `web`.* FROM 'web_ro'@'localhost';");
		expect(lines.join('\n')).not.toContain(HASH);
	});

	test('a note: why, that nothing is wrong, and how to look by hand', () => {
		const lines = grantsLines('web_ro', { kind: 'note', reason: 'MariaDB did not answer in time' });
		expect(lines[0]).toContain(
			'was not checked: MariaDB did not answer in time. Nothing is wrong with the install',
		);
		expect(lines).toContain(`    ${SHOW_GRANTS_BY_HAND}`);
		expect(lines.some((line) => line.startsWith('WARNING'))).toBe(false);
	});
});
