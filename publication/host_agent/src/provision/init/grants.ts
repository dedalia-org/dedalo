/**
 * IS THE APIs' MARIADB ACCOUNT REALLY READ-ONLY? (clarity plan P4; owner decision 2026-11-28: the
 * account the public APIs connect as must be able to READ only.) init asked for the account and
 * printed the statements that create it; after it wrote the API configuration it asks MariaDB
 * what that account may do (`SHOW GRANTS`, the exec door mariadbShowGrants: the password in a
 * one-use 0600 option file, nowhere else) and this module reads the answer:
 *
 *   - only SELECT (and USAGE, which is "no privilege") ON THE DATABASES THE API READS → said in one
 *     line;
 *   - SELECT WIDER THAN THOSE DATABASES — on every database (`*.*`), on a database the APIs do
 *     not read, or through a name pattern (an unescaped `_` or `%`) that can match others → a
 *     WARNING naming it, with the REVOKE (review 2026-11-29: an account that may read every
 *     database reads the work system's own data too; "read-only" is not enough). When that wide
 *     grant is ALSO the one the APIs read through (`*.*`, or `web_a` written without `\_`), the
 *     exact GRANT comes first: following the REVOKE alone would take the APIs' read away;
 *   - ANYTHING ELSE — another privilege, ALL PRIVILEGES, the right to grant, a role — → a plain
 *     WARNING naming it, with the exact REVOKE statement. Never a refusal: the install is done,
 *     and the operator may have reasons init cannot know;
 *   - FOLLOWING THE SCREEN ALWAYS LEAVES THE READ (review 2c8d3d9bb9 F4). ALL PRIVILEGES holds
 *     SELECT: `REVOKE ALL PRIVILEGES ON \`web\_museo\`.*` alone took the APIs' read away with the
 *     rest. On a database the APIs read, the GRANT SELECT that gives it back is printed ON THE
 *     SAME LINE, after the REVOKE (a GRANT before it would be revoked with the rest: one row holds
 *     both); on anything wider (`*.*`, a pattern), the narrow GRANT comes first, as for a wide
 *     SELECT. Gate: tests/init_grants.test.ts applies the printed statements to the grant set;
 *   - the account does not exist yet, its password differs, MariaDB does not answer, or this
 *     server has no MariaDB client → a NOTE (the account may be created later), never a block.
 *
 * HOW MARIADB WRITES A NAME (measured, C6 Ubuntu 24.04 F3 / Debian 13): a database-level grant
 * is on a PATTERN, so `SHOW GRANTS` writes the database `web_museo` as `web\_museo`; and the
 * client's batch mode then escapes every backslash of a row (`web\\_museo` on the wire).
 * Read without undoing the second, the grant init's own statement created was "a database the
 * draft does not name", and the REVOKE printed for it named no grant (ERROR 1141). parseGrants
 * undoes the batch escaping first (unescapeBatch); the object is then exactly what a statement
 * needs.
 *
 * AND WHETHER THE DATABASES EXIST (judgeDatabases): `SHOW DATABASES`, asked as the same account,
 * lists a database only when it exists AND the account may read it. A named database missing
 * from that list is said as what it is — it does not exist yet (the account's grant covers the
 * name), or the account has no SELECT on it — with the statements that fix it. Never a grant
 * WARNING for a database that is merely not created yet.
 *
 * WHAT IS NEVER PRINTED: a line of MariaDB's answer as it came. `SHOW GRANTS` prints the account's
 * password HASH (`IDENTIFIED BY PASSWORD '*…'`); only the privilege words, the object and the
 * account are taken from a line, each under its own narrow grammar, and a line that does not fit
 * is counted, not shown.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { ExecResult } from '../exec_contract';
import {
	DATABASE_CREATE_OPTIONS,
	DATABASE_NAME,
	MARIADB_DOOR_GRAMMARS,
	MARIADB_HOST_PART,
} from '../exec_contract';
import { MARIADB_UNIT } from './constants';
import type { MariadbAccountRow, MariadbAdmin } from './types';

/** One `GRANT … ON … TO …` line, as far as it is read. */
export interface GrantLine {
	/** Upper-case privilege names, column lists dropped (`SELECT (a, b)` → `SELECT`). */
	readonly privileges: readonly string[];
	/** `*.*`, `` `db`.* `` or `` `db`.`table` `` — as MariaDB wrote it. */
	readonly object: string;
	/** `'user'@'host'`, re-quoted with single quotes. */
	readonly account: string;
	readonly grantOption: boolean;
}

export interface ParsedGrants {
	readonly grants: readonly GrantLine[];
	/** Roles granted to the account (`GRANT role TO …`). */
	readonly roles: readonly { readonly role: string; readonly account: string }[];
	/** Lines that fit no grammar (counted, never shown). */
	readonly unread: number;
}

const NAME = '(?:`[^`\\n]{1,80}`|\'[^\'\\n]{1,80}\'|"[^"\\n]{1,80}")';
const ACCOUNT = new RegExp(`^(${NAME})@(${NAME})`);
const OBJECT = /^(?:\*|`[^`\n]{1,80}`)\.(?:\*|`[^`\n]{1,80}`)$/;
const PRIVILEGE = /^[A-Z][A-Z ]{1,40}$/;
const ROLE_NAME = /^[A-Za-z0-9_.@-]{1,80}$/;
/** What the account's own names may hold to be printed inside a statement (api_config.ts user/host grammars, and `%`). */
const PRINTABLE = /^[A-Za-z0-9_.@%:-]{1,253}$/;

const unquote = (name: string): string => name.slice(1, -1);

/** `'user'@'host'` from the text after ` TO `, or null when it is not a plainly printable account. */
function accountOf(text: string): string | null {
	const match = ACCOUNT.exec(text.trim());
	if (match === null) return null;
	const user = unquote(match[1] as string);
	const host = unquote(match[2] as string);
	return PRINTABLE.test(user) && PRINTABLE.test(host) ? `'${user}'@'${host}'` : null;
}

/** `SELECT, INSERT (a, b), UPDATE` → the names; null when one of them is not a privilege name. */
function privilegesOf(text: string): string[] | null {
	const names = text
		.replace(/\([^)]*\)/g, '')
		.split(',')
		.map((name) => name.trim().replace(/\s+/g, ' '));
	return names.length > 0 && names.every((name) => PRIVILEGE.test(name)) ? names : null;
}

function grantLine(line: string): GrantLine | null {
	const on = line.lastIndexOf(' ON ');
	const to = line.indexOf(' TO ', on);
	if (!line.startsWith('GRANT ') || on < 0 || to < 0) return null;
	const privileges = privilegesOf(line.slice('GRANT '.length, on));
	const object = line
		.slice(on + ' ON '.length, to)
		.replace(/^(?:TABLE|FUNCTION|PROCEDURE|PACKAGE) /, '');
	const account = accountOf(line.slice(to + ' TO '.length));
	if (privileges === null || account === null || !OBJECT.test(object)) return null;
	return {
		privileges,
		object,
		account,
		grantOption: / WITH (?:\w+ \d+ )*GRANT OPTION\b/.test(line.slice(to)),
	};
}

function roleLine(line: string): { role: string; account: string } | null {
	const match = /^GRANT (`[^`\n]{1,80}`|'[^'\n]{1,80}'|[A-Za-z0-9_.@-]{1,80}) TO /.exec(line);
	if (match === null) return null;
	const spelled = match[1] as string;
	const role = /^[`']/.test(spelled) ? unquote(spelled) : spelled;
	const account = accountOf(line.slice(match[0].length));
	return account === null || !ROLE_NAME.test(role) ? null : { role, account };
}

const BATCH_ESCAPES: Readonly<Record<string, string>> = { '\\': '\\', n: '\n', t: '\t', '0': '\0' };

/**
 * One row as the MariaDB client's batch mode printed it → the value MariaDB sent: `\\` is a
 * backslash, `\n` `\t` `\0` the characters the client escaped. Any other pair is left as it is
 * (the client writes no other).
 */
export function unescapeBatch(row: string): string {
	return row.replace(/\\([\\nt0])/g, (_pair, escaped: string) => BATCH_ESCAPES[escaped] ?? escaped);
}

/**
 * `SHOW GRANTS`'s rows as the client's batch mode printed them (one per line). Nothing of a row
 * survives but what the grammars took.
 */
export function parseGrants(stdout: string): ParsedGrants {
	const grants: GrantLine[] = [];
	const roles: { role: string; account: string }[] = [];
	let unread = 0;
	for (const raw of stdout.split('\n')) {
		const line = unescapeBatch(raw.trim());
		if (line === '') continue;
		const grant = grantLine(line);
		const role = grant === null ? roleLine(line) : null;
		if (grant !== null) grants.push(grant);
		else if (role !== null) roles.push(role);
		else unread += 1;
	}
	return { grants, roles, unread };
}

/** USAGE is MariaDB's word for "no privilege": it and SELECT are what a read-only account holds. */
const READ_ONLY = new Set(['SELECT', 'USAGE']);

/** MariaDB's words for "every privilege on this object" — SELECT among them. */
const EVERYTHING = new Set(['ALL PRIVILEGES', 'ALL']);
const givesAll = (grant: Pick<GrantLine, 'privileges'>): boolean =>
	grant.privileges.some((name) => EVERYTHING.has(name));
/** Does this grant let the account READ its object? SELECT, or everything. */
const givesRead = (grant: Pick<GrantLine, 'privileges'>): boolean =>
	grant.privileges.includes('SELECT') || givesAll(grant);

/** One thing the account may do beyond reading, and the statement that takes it away. */
export interface GrantExcess {
	/** What it is, in words (`INSERT on \`web\`.*`). */
	readonly what: string;
	/**
	 * The line to run. One REVOKE — or, when that REVOKE takes a needed SELECT away with the rest
	 * (`regrants`), the REVOKE and the GRANT SELECT that gives it back, in that order, on one line.
	 */
	readonly revoke: string;
	/** True when `revoke` ends with the GRANT SELECT that keeps the APIs reading (see `revoke`). */
	readonly regrants?: true;
	/** True when it is READING, but more than the named databases (the rest is more than reading). */
	readonly scope?: true;
	/**
	 * The GRANTs to run BEFORE the revoke: the wide grant is also how the account reads these
	 * named databases, and nothing narrower gives it. Absent when the revoke takes nothing needed.
	 */
	readonly before?: readonly string[];
}

/** The database part of an object (`` `web\_museum`.* `` → `web\_museum`), null for `*.*`. */
function databaseOf(object: string): string | null {
	const match = /^`([^`\n]{1,80})`\./.exec(object);
	return match === null ? null : (match[1] as string);
}

/** A database-level object (`` `db`.* ``): its name is a PATTERN. A table-level one names its database literally. */
const isDatabaseLevel = (object: string): boolean => object.endsWith('.*');

/** A MariaDB database pattern with an unescaped wildcard (`_` one character, `%` any run). */
const hasWildcard = (pattern: string): boolean => /(?<!\\)[_%]/.test(pattern);

/** The literal name a pattern without wildcards stands for (`web\_museum` → `web_museum`). */
const literalOf = (pattern: string): string => pattern.replace(/\\([_%\\])/g, '$1');

/** A literal name as a database-level GRANT must write it (`web_museum` → `web\_museum`). */
const patternOf = (name: string): string => name.replace(/[_%]/g, '\\$&');

/** Does the database-level pattern match `name`? (`_` one character, `%` any run, `\x` the character x.) */
export function patternMatches(pattern: string, name: string): boolean {
	let source = '';
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index] as string;
		if (char === '\\' && index + 1 < pattern.length) {
			index += 1;
			source += (pattern[index] as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		} else if (char === '_') source += '.';
		else if (char === '%') source += '.*';
		else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}
	// MariaDB compares database names in a GRANT pattern without regard to case on most hosts;
	// reading it exactly here only ever errs toward "not covered", which prints a GRANT.
	return new RegExp(`^${source}$`, 's').test(name);
}

/** Which of `wanted` a SELECT on `object` lets the account read (whole databases only). */
function namesRead(object: string, wanted: readonly string[]): string[] {
	const database = databaseOf(object);
	if (database === null) return object === '*.*' ? [...wanted] : [];
	if (!isDatabaseLevel(object)) return [];
	return wanted.filter((name) => patternMatches(database, name));
}

/** Is `object` exactly one of the named databases, and nothing more? */
function isExact(object: string, wanted: readonly string[]): boolean {
	const database = databaseOf(object);
	if (database === null) return false;
	// a table-level grant names its database literally; an escaped spelling is read as its name too
	if (!isDatabaseLevel(object))
		return wanted.includes(database) || wanted.includes(literalOf(database));
	return !hasWildcard(database) && wanted.includes(literalOf(database));
}

/** Why one SELECT grant reads more than `wanted`, or null when its object is one of them. */
function scopeExcess(object: string, wanted: readonly string[]): string | null {
	if (isExact(object, wanted)) return null;
	const database = databaseOf(object);
	if (database === null) return `SELECT on every database (${object})`;
	if (isDatabaseLevel(object) && hasWildcard(database))
		return `SELECT on ${object}: a name pattern that can match databases beyond ${wanted.join(', ') || 'the named ones'} (_ and % are wildcards unless written \\_ and \\%)`;
	return `SELECT on ${object}: a database the public APIs do not read`;
}

/** The narrow grant that keeps `name` readable: SELECT on that one database. */
const narrowGrant = (name: string, account: string): string =>
	`GRANT SELECT ON \`${patternOf(name)}\`.* TO ${account};`;

/** SELECT read wider than the databases the APIs read, each with its REVOKE (and the GRANTs it needs first). */
function scopeExcesses(
	grant: GrantLine,
	wanted: readonly string[],
	keptNarrow: ReadonlySet<string>,
): GrantExcess[] {
	if (!grant.privileges.includes('SELECT')) return [];
	const what = scopeExcess(grant.object, wanted);
	if (what === null) return [];
	const before = namesRead(grant.object, wanted)
		.filter((name) => !keptNarrow.has(`${grant.account} ${name}`))
		.map((name) => narrowGrant(name, grant.account));
	return [
		{
			what,
			revoke: `REVOKE SELECT ON ${grant.object} FROM ${grant.account};`,
			scope: true,
			...(before.length > 0 ? { before } : {}),
		},
	];
}

/**
 * ALL PRIVILEGES on one object: SELECT is among them, so the REVOKE alone would take the APIs'
 * read away. On an object the APIs read (a named database, or a table of one): the GRANT SELECT
 * on that same object follows the REVOKE on the same line. On a wider one: the narrow GRANTs it
 * was the only source of come first, and the whole wide grant goes.
 */
function allExcess(
	grant: GrantLine,
	wanted: readonly string[],
	keptNarrow: ReadonlySet<string>,
): GrantExcess {
	const what = `ALL PRIVILEGES on ${grant.object}`;
	const revoke = `REVOKE ALL PRIVILEGES ON ${grant.object} FROM ${grant.account};`;
	if (isExact(grant.object, wanted)) {
		return {
			what,
			revoke: `${revoke} GRANT SELECT ON ${grant.object} TO ${grant.account};`,
			regrants: true,
		};
	}
	const before = namesRead(grant.object, wanted)
		.filter((name) => !keptNarrow.has(`${grant.account} ${name}`))
		.map((name) => narrowGrant(name, grant.account));
	return { what, revoke, ...(before.length > 0 ? { before } : {}) };
}

/**
 * `<account> <name>` for every named database an account already reads through its own exact
 * grant — one that is still there once every printed line has run (an exact ALL PRIVILEGES
 * counts: its line ends with the GRANT SELECT on the same object).
 */
function narrowlyRead(parsed: ParsedGrants, wanted: readonly string[]): Set<string> {
	const kept = new Set<string>();
	for (const grant of parsed.grants) {
		if (!givesRead(grant) || !isDatabaseLevel(grant.object)) continue;
		if (!isExact(grant.object, wanted)) continue;
		kept.add(`${grant.account} ${literalOf(databaseOf(grant.object) as string)}`);
	}
	return kept;
}

/**
 * Everything `parsed` gives the account beyond SELECT on `wanted` (the databases the APIs read,
 * as the run wrote them), each with its REVOKE.
 */
export function grantExcess(parsed: ParsedGrants, wanted: readonly string[]): GrantExcess[] {
	const excess: GrantExcess[] = [];
	const keptNarrow = narrowlyRead(parsed, wanted);
	for (const grant of parsed.grants) {
		excess.push(...scopeExcesses(grant, wanted, keptNarrow));
		if (givesAll(grant)) excess.push(allExcess(grant, wanted, keptNarrow));
		for (const privilege of grant.privileges.filter(
			(name) => !READ_ONLY.has(name) && !EVERYTHING.has(name),
		)) {
			excess.push({
				what: `${privilege} on ${grant.object}`,
				revoke: `REVOKE ${privilege} ON ${grant.object} FROM ${grant.account};`,
			});
		}
		if (grant.grantOption) {
			excess.push({
				what: `the right to give its privileges on ${grant.object} to other accounts`,
				revoke: `REVOKE GRANT OPTION ON ${grant.object} FROM ${grant.account};`,
			});
		}
	}
	for (const { role, account } of parsed.roles) {
		excess.push({
			what: `the role ${role} (whatever that role may do)`,
			revoke: `REVOKE '${role}' FROM ${account};`,
		});
	}
	return excess;
}

/** How the check went, for one account. */
export type GrantsVerdict =
	| { readonly kind: 'read_only' }
	| { readonly kind: 'excess'; readonly excess: readonly GrantExcess[] }
	/**
	 * Not checked: why, in words, and what to do. `notReached`: MariaDB itself was not reached
	 * (MARIADB_NOT_REACHED) — nothing was asked of the account, so nothing is said of it (C11 S3#1:
	 * "once the account exists" of an account that exists, on a stopped MariaDB); `here`: the
	 * account connects to this machine (its socket file, or localhost), so the start command is this
	 * server's.
	 */
	| {
			readonly kind: 'note';
			readonly reason: string;
			readonly notReached?: true;
			readonly here?: boolean;
			readonly unit?: string;
	  };

/**
 * The client's errors that say MariaDB was NOT REACHED — nothing was sent to it, nothing refused
 * (C9 campaign 2026-11-30, S2 F2 on every VM): 2002 no socket answer (the service is stopped),
 * 2003 nothing listens on the port, 2006 / 2013 the server went away mid-connection. A refusal is
 * an answer from MariaDB itself (1045, 1819, 1290…); these are not.
 */
export const MARIADB_NOT_REACHED = Object.freeze([2002, 2003, 2006, 2013] as const);

/** True when a client's stderr (or a sentence quoting it, `MariaDB answered ERROR 2002`) says MariaDB was not reached. */
export function mariadbNotReached(text: string): boolean {
	const error = clientError(text);
	return error !== null && (MARIADB_NOT_REACHED as readonly number[]).includes(error);
}

/** MariaDB's client error number (`ERROR 1045 (28000): …`), or null. */
function clientError(stderr: string): number | null {
	const match = /\bERROR (\d{4})\b/.exec(stderr);
	return match === null ? null : Number(match[1]);
}

/** Why the door's command did not answer with grants — never quoting what it printed. */
function notAnswered(result: ExecResult): string {
	if (result.code === 127)
		return 'this server has no MariaDB command-line client (mariadb), so the check did not run';
	if (result.code === 124) return 'MariaDB did not answer in time';
	const error = clientError(result.stderr);
	if (error === 1045 || error === 1698)
		return 'MariaDB refused the account: it does not exist yet, or its password is not the one typed here';
	if (error === 2002 || error === 2003 || error === 2013)
		return 'MariaDB does not answer where the API configuration says it is';
	if (error === 1130)
		return 'MariaDB does not let this server connect as that account (its host part does not match)';
	return `the MariaDB client ended with ${error === null ? `exit ${result.code}` : `error ${error}`}`;
}

/** The verdict of one `SHOW GRANTS` answer, for an account meant to read `wanted` only. */
export function judgeGrants(result: ExecResult, wanted: readonly string[]): GrantsVerdict {
	if (result.code !== 0) {
		const error = clientError(result.stderr);
		const notReached = error !== null && (MARIADB_NOT_REACHED as readonly number[]).includes(error);
		return notReached
			? { kind: 'note', reason: notAnswered(result), notReached: true }
			: { kind: 'note', reason: notAnswered(result) };
	}
	const parsed = parseGrants(result.stdout);
	const excess = grantExcess(parsed, wanted);
	if (excess.length > 0) return { kind: 'excess', excess };
	if (parsed.unread > 0 || parsed.grants.length === 0) {
		return {
			kind: 'note',
			reason: `MariaDB answered, but ${parsed.unread === 0 ? 'with no grant' : `${parsed.unread} of its lines could not be read`}`,
		};
	}
	return { kind: 'read_only' };
}

/** The statement the operator runs to see the grants himself (printed with a note). */
export const SHOW_GRANTS_BY_HAND = 'SHOW GRANTS FOR CURRENT_USER;';

/** What the last screen says about one account. A warning's lines start with `WARNING`. */
export function grantsLines(user: string, verdict: GrantsVerdict): string[] {
	if (verdict.kind === 'read_only')
		return [`the MariaDB account ${user} can only read (SELECT): as it should be`];
	if (verdict.kind === 'note' && verdict.notReached === true) {
		// The unit systemd has on this server (C11 review #6: `mysql`/`mysqld` hosts), MARIADB_UNIT when unknown.
		const start =
			verdict.here === true
				? `Start it — systemctl start ${verdict.unit ?? MARIADB_UNIT} — then run init again`
				: 'Once it answers there, run init again';
		return [
			`the MariaDB account ${user} was not checked: ${verdict.reason}, so nothing was asked of the account — MariaDB is not running there, or cannot be reached. ${start}: it checks the account then.`,
		];
	}
	if (verdict.kind === 'note') {
		return [
			`the MariaDB account ${user} was not checked: ${verdict.reason}. Nothing is wrong with the install; once the account exists, see what it may do by connecting as it and running`,
			`    ${SHOW_GRANTS_BY_HAND}`,
			'  It must show SELECT and nothing else.',
		];
	}
	const header = verdict.excess.every((row) => row.scope === true)
		? `WARNING: the MariaDB account ${user} can read more than the databases the public APIs publish. The APIs answer the open internet: if their password leaked, this account could read that too. It holds`
		: `WARNING: the MariaDB account ${user} can do more than read. The public APIs answer the open internet: if their password leaked, this account could change what is published. It holds`;
	const before = [...new Set(verdict.excess.flatMap((row) => row.before ?? []))];
	const regrants = verdict.excess.some((row) => row.regrants === true);
	return [
		header,
		...verdict.excess.map((row) => `    ${row.what}`),
		before.length === 0
			? '  Take it away, as a MariaDB administrator (in a root shell, the command mariadb):'
			: '  Replace it, as a MariaDB administrator (in a root shell, the command mariadb). Run the statements in this order: the GRANT first, so that the public APIs keep reading what they publish:',
		...(regrants
			? [
					'  REVOKE ALL PRIVILEGES takes SELECT away with the rest: the GRANT SELECT after it, on the same line, gives the read back. Run every line whole:',
				]
			: []),
		...before.map((statement) => `    ${statement}`),
		...verdict.excess.map((row) => `    ${row.revoke}`),
	];
}

/* ── do the named databases exist? ─────────────────────────────────────────────────── */

/** The statement that creates one database as the work system's publication needs it. */
export function createDatabaseStatement(name: string): string {
	return `CREATE DATABASE IF NOT EXISTS \`${name}\` ${DATABASE_CREATE_OPTIONS};`;
}

/** `SHOW DATABASES`'s rows, as the client's batch mode printed them: the names (exec_contract.ts DATABASE_NAME), nothing else. */
export function parseDatabases(stdout: string): string[] {
	return stdout
		.split('\n')
		.map((row) => unescapeBatch(row.trim()))
		.filter((name) => DATABASE_NAME.test(name));
}

/** One named database the account cannot see, and why as far as its grants tell. */
export interface MissingDatabase {
	readonly name: string;
	/** True when a SELECT grant of the account covers the name: the database itself is what is missing. */
	readonly granted: boolean;
}

export type DatabasesVerdict =
	| { readonly kind: 'present' }
	| { readonly kind: 'missing'; readonly missing: readonly MissingDatabase[] }
	/** MariaDB did not answer the question: nothing is said (the grants note already says why). */
	| { readonly kind: 'unknown' };

/**
 * Which of `wanted` the account cannot see. `shown` is `SHOW DATABASES` asked AS that account;
 * `grants` its `SHOW GRANTS` (to tell "not created yet" from "no SELECT on it").
 */
export function judgeDatabases(
	shown: ExecResult,
	grants: ExecResult,
	wanted: readonly string[],
): DatabasesVerdict {
	if (shown.code !== 0) return { kind: 'unknown' };
	const present = new Set(parseDatabases(shown.stdout));
	const selects = grants.code === 0 ? parseGrants(grants.stdout).grants.filter(givesRead) : [];
	const missing = wanted
		.filter((name) => !present.has(name))
		.map((name) => ({
			name,
			granted: selects.some((grant) => namesRead(grant.object, [name]).length > 0),
		}));
	return missing.length === 0 ? { kind: 'present' } : { kind: 'missing', missing };
}

/** What the last screen says about the databases one account must read. Nothing when all are there. */
export function databasesLines(
	user: string,
	hostParts: readonly string[],
	verdict: DatabasesVerdict,
): string[] {
	if (verdict.kind !== 'missing') return [];
	const absent = verdict.missing.filter((row) => row.granted).map((row) => row.name);
	const unread = verdict.missing.filter((row) => !row.granted).map((row) => row.name);
	const lines: string[] = [];
	if (absent.length > 0) {
		lines.push(
			`WARNING: ${absent.length === 1 ? 'the MariaDB database' : 'the MariaDB databases'} ${absent.join(', ')} ${absent.length === 1 ? 'does' : 'do'} not exist yet. A public API cannot start without every database it reads: First use would be refused until ${absent.length === 1 ? 'it exists' : 'they exist'}. Nothing is wrong with the account ${user}.`,
			'  Create it, as a MariaDB administrator (in a root shell, the command mariadb). It starts empty: the work system fills it when it publishes.',
			...absent.map((name) => `    ${createDatabaseStatement(name)}`),
		);
	}
	if (unread.length > 0) {
		lines.push(
			`WARNING: the MariaDB account ${user} cannot read ${unread.length === 1 ? 'the database' : 'the databases'} ${unread.join(', ')}: it has no SELECT on ${unread.length === 1 ? 'it' : 'them'}, or ${unread.length === 1 ? 'it does' : 'they do'} not exist yet. A public API cannot start without every database it reads.`,
			'  Run, as a MariaDB administrator (in a root shell, the command mariadb):',
			...unread.map((name) => `    ${createDatabaseStatement(name)}`),
			...hostParts.flatMap((host) =>
				unread.map((name) => `    ${narrowGrant(name, `'${user}'@'${host}'`)}`),
			),
		);
	}
	return lines;
}

/* ── may init create the databases and the account itself? ─────────────────────────── */

/** Why the administrator's first question got no answer. */
function adminRefusal(result: ExecResult): MariadbAdmin {
	if (result.code === 127) return { reachable: false, reason: 'no_client' };
	const error = clientError(result.stderr);
	if (error === 1045 || error === 1698) return { reachable: false, reason: 'refused' };
	return { reachable: false, reason: 'no_answer' };
}

/** What init's own statements need on every database when they are listed one by one (an un-upgraded MariaDB does). */
const ADMIN_NEEDS = Object.freeze(['SELECT', 'CREATE', 'CREATE USER'] as const);

/** Every privilege on every database, or the ones init's statements need — with the right to grant. */
function administers(grant: GrantLine): boolean {
	if (grant.object !== '*.*' || !grant.grantOption) return false;
	return givesAll(grant) || ADMIN_NEEDS.every((name) => grant.privileges.includes(name));
}

/** The account may create databases and accounts and grant SELECT: MariaDB's administrator, for what init does. */
function isAdministrator(grants: ExecResult): boolean {
	return grants.code === 0 && parseGrants(grants.stdout).grants.some(administers);
}

/** `SELECT User, Host`'s rows (tab-separated, as the client's batch mode prints them): each account init can name. */
function accountRows(stdout: string): MariadbAccountRow[] {
	const rows: MariadbAccountRow[] = [];
	for (const line of stdout.split('\n')) {
		const [user, host] = line.split('\t').map((cell) => unescapeBatch(cell.trim()));
		if (user === undefined || !MARIADB_DOOR_GRAMMARS.user.test(user)) continue;
		rows.push({ user, host: host !== undefined && MARIADB_HOST_PART.test(host) ? host : null });
	}
	return rows;
}

/**
 * What the three read-only answers of MariaDB's local socket say (types.ts MariadbAdmin): `ask`
 * runs one of them, and the later ones are asked only when the earlier answered. Reachable only
 * when all three answered and the account is the administrator: init creates nothing as an account
 * that may not, and learns that before its first statement, not from a failed one.
 */
export function judgeAdmin(ask: {
	readonly databases: () => ExecResult;
	readonly grants: () => ExecResult;
	readonly accounts: () => ExecResult;
}): MariadbAdmin {
	const databases = ask.databases();
	if (databases.code !== 0) return adminRefusal(databases);
	if (!isAdministrator(ask.grants())) return { reachable: false, reason: 'not_administrator' };
	const accounts = ask.accounts();
	if (accounts.code !== 0) return { reachable: false, reason: 'not_administrator' };
	return {
		reachable: true,
		databases: parseDatabases(databases.stdout),
		accounts: accountRows(accounts.stdout),
	};
}
