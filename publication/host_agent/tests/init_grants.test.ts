/**
 * init/grants.ts — is the APIs' MariaDB account really read-only? (clarity plan P4.) SELECT only:
 * said. Anything more: a WARNING naming it, with the exact REVOKE. Not checked (no account yet,
 * MariaDB silent, no client): a note, never a block. And nothing of MariaDB's answer is printed
 * as it came: `SHOW GRANTS` carries the account's password hash.
 */
import { describe, expect, test } from 'bun:test';
import type { ExecResult } from '../src/provision/exec_contract';
import {
	createDatabaseStatement,
	databasesLines,
	grantExcess,
	grantsLines,
	judgeDatabases,
	judgeGrants,
	MARIADB_NOT_REACHED,
	mariadbNotReached,
	parseDatabases,
	parseGrants,
	patternMatches,
	SHOW_GRANTS_BY_HAND,
	unescapeBatch,
} from '../src/provision/init/grants';

const HASH = '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19';
const USAGE = `GRANT USAGE ON *.* TO \`web_ro\`@\`localhost\` IDENTIFIED BY PASSWORD '${HASH}'`;
/** The databases the APIs read, as the run wrote them. */
const MUSEUM = ['web_museum'];
const WEB = ['web'];
/**
 * A `SHOW GRANTS` answer AS THE DOOR RECEIVES IT: the client's batch mode writes every backslash
 * of a row twice (`web\_museum` arrives as `web\\_museum`). The lines are given as MariaDB sends them.
 */
const answer = (...lines: string[]): ExecResult => ({
	code: 0,
	stdout: `${lines.join('\n').replaceAll('\\', '\\\\')}\n`,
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
				// the wide grant is the only way the account reads web_museum: the GRANT comes first
				before: ["GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'localhost';"],
			},
		]);
		// a database the draft never named (beside the right one: only the other is named)
		const other = scoped(
			'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`\nGRANT SELECT ON `dedalo\\_work`.* TO `web_ro`@`localhost`',
		);
		expect(other.map((row) => row.what)).toEqual([
			'SELECT on `dedalo\\_work`.*: a database the public APIs do not read',
		]);
		expect(other[0]?.revoke).toBe("REVOKE SELECT ON `dedalo\\_work`.* FROM 'web_ro'@'localhost';");
		expect(other[0]?.before).toBeUndefined();
		// a pattern: unescaped _ or % matches more than the named database
		for (const pattern of ['`web_museum`.*', '`web%`.*', '`%`.*'])
			expect(scoped(`GRANT SELECT ON ${pattern} TO \`web_ro\`@\`localhost\``)[0]?.what).toContain(
				'a name pattern that can match databases beyond web_museum',
			);
		// a table of a named database is inside the scope
		expect(
			judgeGrants(answer(USAGE, 'GRANT SELECT ON `web\\_museum`.`t` TO `web_ro`@`localhost`'), MUSEUM),
		).toEqual({ kind: 'read_only' });
		// …written as MariaDB writes a table-level grant: the database name literal, `_` no wildcard
		expect(
			judgeGrants(answer(USAGE, 'GRANT SELECT ON `web_museum`.`t` TO `web_ro`@`localhost`'), MUSEUM),
		).toEqual({ kind: 'read_only' });
		// the warning says it READS too much (not that it can change things)
		const lines = grantsLines('web_ro', judgeGrants(answer('GRANT SELECT ON *.* TO `web_ro`@`h`'), MUSEUM));
		expect(lines[0]).toStartWith(
			'WARNING: the MariaDB account web_ro can read more than the databases the public APIs publish.',
		);
		expect(lines).toContain("    REVOKE SELECT ON *.* FROM 'web_ro'@'h';");
	});

	// C6 Ubuntu 24.04 F3 / Debian 13: init's own GRANT (`web\_museo`) came back through the
	// client's batch mode as `web\\_museo`, was read as another database, and the REVOKE printed
	// for it (with the doubled backslash) named no grant: ERROR 1141.
	test('the grant init itself printed is read as the named database, as the batch client writes it', () => {
		const stdout =
			"GRANT USAGE ON *.* TO `museo_ro`@`localhost` IDENTIFIED BY PASSWORD '*X'\n" +
			'GRANT SELECT ON `museo\\\\_web`.* TO `museo_ro`@`localhost`\n';
		expect(stdout).toContain('`museo\\\\_web`'); // two backslashes on the wire
		expect(judgeGrants({ code: 0, stdout, stderr: '' }, ['museo_web'])).toEqual({ kind: 'read_only' });
		expect(parseGrants(stdout).grants[1]?.object).toBe('`museo\\_web`.*'); // one, as a statement needs it
	});

	test('unescapeBatch undoes exactly what the batch client escapes', () => {
		expect(unescapeBatch('a\\\\_b')).toBe('a\\_b');
		expect(unescapeBatch('a\\tb\\nc\\0d')).toBe('a\tb\nc\0d');
		expect(unescapeBatch('a\\\\\\\\b')).toBe('a\\\\b');
		expect(unescapeBatch('a\\_b')).toBe('a\\_b'); // not a pair the client writes: left as it is
		// a row whose value held a line break is one row still, and fits no grammar
		expect(parseGrants('GRANT SELECT ON `a\\nGRANT ALL ON *.* TO x`.* TO `u`@`h`\n')).toEqual({
			grants: [],
			roles: [],
			unread: 1,
		});
	});

	test('a REVOKE never takes away the read the APIs need: the narrow GRANT is printed first', () => {
		const excessOf = (...lines: string[]) => {
			const verdict = judgeGrants(answer(USAGE, ...lines), MUSEUM);
			return verdict.kind === 'excess' ? verdict.excess : [];
		};
		// `web_museum` written without \_ : a pattern, and the only grant that reads web_museum
		const bare = excessOf('GRANT SELECT ON `web_museum`.* TO `web_ro`@`localhost`');
		expect(bare).toHaveLength(1);
		expect(bare[0]?.revoke).toBe("REVOKE SELECT ON `web_museum`.* FROM 'web_ro'@'localhost';");
		expect(bare[0]?.before).toEqual(["GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'localhost';"]);
		// the exact grant is already there: the wide one can go on its own
		const both = excessOf(
			'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`',
			'GRANT SELECT ON *.* TO `web_ro`@`localhost`',
		);
		expect(both.map((row) => row.before)).toEqual([undefined]);
		// a pattern that does not match the named database takes nothing needed
		expect(excessOf('GRANT SELECT ON `shop%`.* TO `web_ro`@`localhost`')[0]?.before).toBeUndefined();
		// no REVOKE ever names an exact grant on a named database
		for (const row of [...bare, ...both]) expect(row.revoke).not.toContain('`web\\_museum`.*');

		const lines = grantsLines('web_ro', { kind: 'excess', excess: bare });
		const grant = lines.indexOf("    GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'localhost';");
		const revoke = lines.indexOf("    REVOKE SELECT ON `web_museum`.* FROM 'web_ro'@'localhost';");
		expect(grant).toBeGreaterThan(0);
		expect(revoke).toBeGreaterThan(grant);
		expect(lines.join('\n')).toContain('the GRANT first');
	});

	test('patternMatches reads _ % and their escaped forms as MariaDB does', () => {
		expect(patternMatches('web\\_museum', 'web_museum')).toBe(true);
		expect(patternMatches('web\\_museum', 'webXmuseum')).toBe(false);
		expect(patternMatches('web_museum', 'webXmuseum')).toBe(true);
		expect(patternMatches('web%', 'web_museum')).toBe(true);
		expect(patternMatches('web\\%', 'web_museum')).toBe(false);
		expect(patternMatches('a.b', 'aXb')).toBe(false);
		expect(patternMatches('%', 'anything')).toBe(true);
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

	test('C11 S3#1: MariaDB not reached — nothing said of the account; the start command only when it connects here', () => {
		const reached = (stderr: string) => judgeGrants({ code: 1, stdout: '', stderr }, WEB);
		for (const error of ['2002', '2003', '2006', '2013']) expect(reached(`ERROR ${error} (HY000): x`)).toMatchObject({ kind: 'note', notReached: true });
		expect(reached('ERROR 1045 (28000): x')).not.toHaveProperty('notReached');
		const here = grantsLines('web_ro', { ...reached('ERROR 2002 (HY000): x'), here: true } as never).join('\n');
		expect(here).toContain('Start it — systemctl start mariadb — then run init again');
		expect(here).not.toContain('Nothing is wrong with the install');
		expect(here).not.toContain(SHOW_GRANTS_BY_HAND);
		const elsewhere = grantsLines('web_ro', { ...reached('ERROR 2003 (HY000): x'), here: false } as never).join('\n');
		expect(elsewhere).toContain('Once it answers there, run init again');
		expect(elsewhere).not.toContain('systemctl');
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

describe('judgeDatabases: do the named databases exist, asked as the account', () => {
	const shown = (...names: string[]): ExecResult => ({
		code: 0,
		stdout: `${['information_schema', ...names].join('\n')}\n`,
		stderr: '',
	});
	const SELECT_MUSEUM = answer(USAGE, 'GRANT SELECT ON `web\\_museum`.* TO `web_ro`@`localhost`');

	test('every named database is listed → present, and nothing is said', () => {
		const verdict = judgeDatabases(shown('web_museum'), SELECT_MUSEUM, MUSEUM);
		expect(verdict).toEqual({ kind: 'present' });
		expect(databasesLines('web_ro', ['localhost'], verdict)).toEqual([]);
	});

	// C6 F1: the database named at init did not exist; the last screen warned about the GRANT instead.
	test('granted but not listed → it does not exist yet: the CREATE DATABASE, never a REVOKE', () => {
		const verdict = judgeDatabases(shown(), SELECT_MUSEUM, MUSEUM);
		expect(verdict).toEqual({ kind: 'missing', missing: [{ name: 'web_museum', granted: true }] });
		const lines = databasesLines('web_ro', ['localhost'], verdict);
		expect(lines[0]).toStartWith('WARNING: the MariaDB database web_museum does not exist yet.');
		expect(lines[0]).toContain('Nothing is wrong with the account web_ro');
		expect(lines).toContain('    CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
		expect(lines.join('\n')).not.toContain('REVOKE');
		expect(lines.join('\n')).not.toContain('GRANT');
		// and the grants themselves are read as read-only: no second warning
		expect(judgeGrants(SELECT_MUSEUM, MUSEUM)).toEqual({ kind: 'read_only' });
	});

	test('not listed and no SELECT covers it → the CREATE DATABASE and the GRANT, at each host part', () => {
		const verdict = judgeDatabases(shown('web_museum'), SELECT_MUSEUM, ['web_museum', 'web_shop']);
		expect(verdict).toEqual({ kind: 'missing', missing: [{ name: 'web_shop', granted: false }] });
		const lines = databasesLines('web_ro', ['localhost', '127.0.0.1'], verdict);
		expect(lines[0]).toStartWith('WARNING: the MariaDB account web_ro cannot read the database web_shop');
		expect(lines).toContain('    CREATE DATABASE IF NOT EXISTS `web_shop` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
		expect(lines).toContain("    GRANT SELECT ON `web\\_shop`.* TO 'web_ro'@'localhost';");
		expect(lines).toContain("    GRANT SELECT ON `web\\_shop`.* TO 'web_ro'@'127.0.0.1';");
	});

	test('a wide grant (*.* or a pattern) covers the name: a missing database is "does not exist yet"', () => {
		for (const grant of ['GRANT SELECT ON *.* TO `web_ro`@`h`', 'GRANT SELECT ON `web%`.* TO `web_ro`@`h`']) {
			expect(judgeDatabases(shown(), answer(grant), MUSEUM), grant).toEqual({
				kind: 'missing',
				missing: [{ name: 'web_museum', granted: true }],
			});
		}
	});

	test('MariaDB did not answer → unknown, and nothing is said (the grants note says why)', () => {
		const verdict = judgeDatabases({ code: 1, stdout: '', stderr: 'ERROR 1045' }, SELECT_MUSEUM, MUSEUM);
		expect(verdict).toEqual({ kind: 'unknown' });
		expect(databasesLines('web_ro', ['localhost'], verdict)).toEqual([]);
	});

	test('parseDatabases keeps names only — never MariaDB\'s own schemas (RCY-261); createDatabaseStatement is the one spelling', () => {
		expect(
			parseDatabases('information_schema\nmysql\nweb_museum\n\nbad`name\nwith space\nsys\n'),
		).toEqual(['web_museum']);
		expect(createDatabaseStatement('web_museum')).toBe(
			'CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
		);
	});
});

/**
 * FOLLOWING THE SCREEN LEAVES THE READ, AND ONLY THE READ (review 2c8d3d9bb9 F4). Measured before:
 * `GRANT ALL PRIVILEGES ON \`web\_museo\`.*` printed `REVOKE ALL PRIVILEGES` alone — run as
 * printed, the public APIs lost their SELECT and stopped answering.
 *
 * The gate does what the operator does: it takes the statements grantsLines PRINTS, in the order
 * printed, and applies them to the account's grant rows the way MariaDB does (one row per object;
 * REVOKE ALL PRIVILEGES empties the row; a REVOKE on an object with no row is ERROR 1141). Then:
 * every needed database that was readable still is, nothing but SELECT is left anywhere, and no
 * other database is readable.
 */
describe('applying the printed statements: SELECT survives on every needed database, and nothing else does', () => {
	const ACCOUNT = "'web_ro'@'localhost'";
	const EVERY = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'INDEX', 'CREATE VIEW', 'TRIGGER'];
	/** Names a grant could reach: the needed ones, the work system's own, MariaDB's, a look-alike. */
	const PROBES = ['web_museo', 'web_archivo', 'webXmuseo', 'dedalo_work', 'mysql'];

	interface Row {
		privileges: Set<string>;
		grantOption: boolean;
	}
	function rowsOf(lines: readonly string[]): Map<string, Row> {
		const rows = new Map<string, Row>();
		for (const grant of parseGrants(lines.join('\n')).grants) {
			const row = rows.get(grant.object) ?? { privileges: new Set<string>(), grantOption: false };
			for (const name of grant.privileges) {
				if (name === 'USAGE') continue;
				for (const each of name === 'ALL PRIVILEGES' ? EVERY : [name]) row.privileges.add(each);
			}
			row.grantOption ||= grant.grantOption;
			rows.set(grant.object, row);
		}
		return rows;
	}
	/** One statement, as MariaDB applies it to this account's rows. */
	function apply(rows: Map<string, Row>, statement: string): void {
		const grant = /^GRANT SELECT ON (\S+) TO (.+)$/.exec(statement);
		const revoke = /^REVOKE ([A-Z ]+?) ON (\S+) FROM (.+)$/.exec(statement);
		if (grant !== null) {
			expect(grant[2]).toBe(ACCOUNT);
			const row = rows.get(grant[1] as string) ?? { privileges: new Set<string>(), grantOption: false };
			row.privileges.add('SELECT');
			rows.set(grant[1] as string, row);
			return;
		}
		if (revoke === null) throw new Error(`not a statement the screen should print: ${statement}`);
		expect(revoke[3]).toBe(ACCOUNT);
		const row = rows.get(revoke[2] as string);
		if (row === undefined) throw new Error(`ERROR 1141: there is no such grant defined on ${revoke[2]} (${statement})`);
		if (revoke[1] === 'ALL PRIVILEGES') row.privileges.clear();
		else if (revoke[1] === 'GRANT OPTION') row.grantOption = false;
		else row.privileges.delete(revoke[1] as string);
		if (row.privileges.size === 0 && !row.grantOption) rows.delete(revoke[2] as string);
	}
	/** Can the account read the whole database `name`? (`*.*`, or a database-level pattern that matches it.) */
	function reads(rows: Map<string, Row>, name: string): boolean {
		return [...rows].some(([object, row]) => {
			if (!row.privileges.has('SELECT')) return false;
			if (object === '*.*') return true;
			const pattern = /^`([^`]+)`\.\*$/.exec(object)?.[1];
			return pattern !== undefined && patternMatches(pattern, name);
		});
	}
	/** The statements of the screen, in the order printed (a line may hold two). */
	function printed(lines: readonly string[], wanted: readonly string[]): string[] {
		const verdict = judgeGrants(answer(...lines), wanted);
		if (verdict.kind !== 'excess') return [];
		return grantsLines('web_ro', verdict)
			.filter((line) => /^ {4}(GRANT|REVOKE) /.test(line))
			.flatMap((line) => line.trim().split(';'))
			.map((statement) => statement.trim())
			.filter((statement) => statement !== '');
	}
	const to = (grant: string) => `GRANT ${grant} TO \`web_ro\`@\`localhost\``;

	const CASES: [string, string[], string[]][] = [
		['ALL PRIVILEGES on the one needed database (the measured case)', ['web_museo'], [to('ALL PRIVILEGES ON `web\\_museo`.*')]],
		['…with the right to grant', ['web_museo'], [`${to('ALL PRIVILEGES ON `web\\_museo`.*')} WITH GRANT OPTION`]],
		['ALL PRIVILEGES on every database', ['web_museo'], [to('ALL PRIVILEGES ON *.*')]],
		['ALL PRIVILEGES on every database, with the right to grant', ['web_museo'], [`${to('ALL PRIVILEGES ON *.*')} WITH GRANT OPTION`]],
		['ALL on *.* beside an exact SELECT', ['web_museo'], [to('ALL PRIVILEGES ON *.*'), to('SELECT ON `web\\_museo`.*')]],
		['SELECT on *.* beside an exact ALL', ['web_museo'], [to('SELECT ON *.*'), to('ALL PRIVILEGES ON `web\\_museo`.*')]],
		['ALL on *.* beside an exact ALL', ['web_museo'], [to('ALL PRIVILEGES ON *.*'), to('ALL PRIVILEGES ON `web\\_museo`.*')]],
		['ALL through an unescaped name (a pattern: _ is a wildcard)', ['web_museo'], [to('ALL PRIVILEGES ON `web_museo`.*')]],
		['ALL through a % pattern', ['web_museo', 'web_archivo'], [to('ALL PRIVILEGES ON `web%`.*')]],
		['a mixed list on the needed database', ['web_museo'], [to('SELECT, INSERT, UPDATE, DELETE ON `web\\_museo`.*')]],
		['a mixed list on every database', ['web_museo'], [to('SELECT, INSERT, CREATE VIEW ON *.*')]],
		['a mixed list through a wildcard', ['web_museo', 'web_archivo'], [to('SELECT, DROP ON `web\\_%`.*')]],
		['two needed databases: ALL on one, SELECT on the other', ['web_museo', 'web_archivo'], [to('ALL PRIVILEGES ON `web\\_museo`.*'), to('SELECT ON `web\\_archivo`.*')]],
		['two needed databases: ALL on both', ['web_museo', 'web_archivo'], [to('ALL PRIVILEGES ON `web\\_museo`.*'), to('ALL PRIVILEGES ON `web\\_archivo`.*')]],
		['ALL on a database the APIs do not read, SELECT on the needed one', ['web_museo'], [to('ALL PRIVILEGES ON `dedalo\\_work`.*'), to('SELECT ON `web\\_museo`.*')]],
		['SELECT on *.*, a mixed list on the needed one', ['web_museo'], [to('SELECT ON *.*'), to('SELECT, INSERT ON `web\\_museo`.*')]],
		['writing only, no read at all (nothing to keep)', ['web_museo'], [to('INSERT, UPDATE ON `web\\_museo`.*')]],
	];

	for (const [label, wanted, lines] of CASES) {
		test(label, () => {
			// Every order MariaDB could list the lines in.
			for (const ordered of lines.length === 1 ? [lines] : [lines, [...lines].reverse()]) {
				const rows = rowsOf(ordered);
				const readBefore = wanted.filter((name) => reads(rows, name));
				const statements = printed(ordered, wanted);
				expect(statements.length).toBeGreaterThan(0);
				for (const statement of statements) apply(rows, statement);
				// The APIs keep every database they read…
				expect(wanted.filter((name) => reads(rows, name))).toEqual(readBefore);
				// …and the account can do nothing else: no other privilege, no right to grant, no other database.
				expect([...rows.values()].flatMap((row) => [...row.privileges]).filter((name) => name !== 'SELECT')).toEqual([]);
				expect([...rows.values()].some((row) => row.grantOption)).toBe(false);
				expect(PROBES.filter((name) => !wanted.includes(name) && reads(rows, name))).toEqual([]);
				// And the screen is then right about it: asked again, MariaDB's answer is read-only.
				const after = [...rows].map(([object, row]) => to(`${[...row.privileges].join(', ')} ON ${object}`).replaceAll('\\', '\\'));
				expect(grantExcess(parseGrants([USAGE, ...after].join('\n')), wanted)).toEqual([]);
			}
		});
	}

	test('a table of a needed database held with ALL: the same line gives its SELECT back', () => {
		const lines = [to('ALL PRIVILEGES ON `web_museo`.`objects`')];
		const rows = rowsOf(lines);
		for (const statement of printed(lines, ['web_museo'])) apply(rows, statement);
		expect([...(rows.get('`web_museo`.`objects`')?.privileges ?? [])]).toEqual(['SELECT']);
	});

	test('the screen says to run the whole line when a REVOKE carries its GRANT; a GRANT before the same-object REVOKE would not survive', () => {
		const verdict = judgeGrants(answer(to('ALL PRIVILEGES ON `web\\_museo`.*')), ['web_museo']);
		const lines = grantsLines('web_ro', verdict);
		expect(lines).toContain("    REVOKE ALL PRIVILEGES ON `web\\_museo`.* FROM 'web_ro'@'localhost'; GRANT SELECT ON `web\\_museo`.* TO 'web_ro'@'localhost';");
		expect(lines.some((line) => line.includes('Run every line whole'))).toBe(true);
		// The simulator's own control: the other order loses the read (one row holds both).
		const rows = rowsOf([to('ALL PRIVILEGES ON `web\\_museo`.*')]);
		apply(rows, "GRANT SELECT ON `web\\_museo`.* TO 'web_ro'@'localhost'");
		apply(rows, "REVOKE ALL PRIVILEGES ON `web\\_museo`.* FROM 'web_ro'@'localhost'");
		expect(reads(rows, 'web_museo')).toBe(false);
	});
});

// Review C9 #3c: what counts as "MariaDB not reached" — a failure that tries again by itself, never a refusal.
describe('mariadbNotReached: the client errors that mean MariaDB never answered', () => {
	test.each([
		["ERROR 2002 (HY000): Can't connect to local server through socket", true],
		["ERROR 2003 (HY000): Can't connect to MySQL server", true],
		['ERROR 2006 (HY000): MySQL server has gone away', true],
		['ERROR 2013 (HY000): Lost connection to server during query', true],
		['MariaDB answered ERROR 2002', true], // the sentence an older run journaled
		["ERROR 1045 (28000): Access denied for user 'x'@'localhost'", false],
		['ERROR 1396 (HY000) at line 3: Operation CREATE USER failed', false],
		['ERROR 1819 (HY000): Your password does not satisfy the current policy', false],
		['ERROR 20021', false],
		['', false],
	] as const)('%s → %p', (text, reached) => {
		expect(mariadbNotReached(text)).toBe(reached);
	});
	test('the set is exactly 2002, 2003, 2006, 2013', () => {
		expect([...MARIADB_NOT_REACHED]).toEqual([2002, 2003, 2006, 2013]);
	});
});
