/**
 * IS THE APIs' MARIADB ACCOUNT REALLY READ-ONLY? (clarity plan P4; owner decision 2026-11-28: the
 * account the public APIs connect as must be able to READ only.) init asked for the account and
 * printed the statements that create it; after it wrote the API configuration it asks MariaDB
 * what that account may do (`SHOW GRANTS`, the exec door mariadbShowGrants: the password in a
 * one-use 0600 option file, nowhere else) and this module reads the answer:
 *
 *   - only SELECT (and USAGE, which is "no privilege") ON THE DATABASES THE API READS → said in one
 *     line;
 *   - SELECT WIDER THAN THOSE DATABASES — on every database (`*.*`), on a database the draft does
 *     not name, or through a name pattern (an unescaped `_` or `%`) that can match others → a
 *     WARNING naming it, with the REVOKE (review 2026-11-29: an account that may read every
 *     database reads the work system's own data too; "read-only" is not enough);
 *   - ANYTHING ELSE — another privilege, ALL PRIVILEGES, the right to grant, a role — → a plain
 *     WARNING naming it, with the exact REVOKE statement. Never a refusal: the install is done,
 *     and the operator may have reasons init cannot know;
 *   - the account does not exist yet, its password differs, MariaDB does not answer, or this
 *     server has no MariaDB client → a NOTE (the account may be created later), never a block.
 *
 * WHAT IS NEVER PRINTED: a line of MariaDB's answer as it came. `SHOW GRANTS` prints the account's
 * password HASH (`IDENTIFIED BY PASSWORD '*…'`); only the privilege words, the object and the
 * account are taken from a line, each under its own narrow grammar, and a line that does not fit
 * is counted, not shown.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { ExecResult } from '../exec_contract';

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

/** `SHOW GRANTS`'s rows (one per line). Nothing of a row survives but what the grammars took. */
export function parseGrants(stdout: string): ParsedGrants {
	const grants: GrantLine[] = [];
	const roles: { role: string; account: string }[] = [];
	let unread = 0;
	for (const raw of stdout.split('\n')) {
		const line = raw.trim();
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

/** One thing the account may do beyond reading, and the statement that takes it away. */
export interface GrantExcess {
	/** What it is, in words (`INSERT on \`web\`.*`). */
	readonly what: string;
	readonly revoke: string;
	/** True when it is READING, but more than the named databases (the rest is more than reading). */
	readonly scope?: true;
}

/** The database part of an object (`` `web\_museum`.* `` → `web\_museum`), null for `*.*`. */
function databaseOf(object: string): string | null {
	const match = /^`([^`\n]{1,80})`\./.exec(object);
	return match === null ? null : (match[1] as string);
}

/** A MariaDB database pattern with an unescaped wildcard (`_` one character, `%` any run). */
const hasWildcard = (pattern: string): boolean => /(?<!\\)[_%]/.test(pattern);

/** The literal name a pattern without wildcards stands for (`web\_museum` → `web_museum`). */
const literalOf = (pattern: string): string => pattern.replace(/\\([_%\\])/g, '$1');

/** Why one SELECT grant reads more than `wanted`, or null when its object is one of them. */
function scopeExcess(object: string, wanted: readonly string[]): string | null {
	const database = databaseOf(object);
	if (database === null) return `SELECT on every database (${object})`;
	if (hasWildcard(database))
		return `SELECT on ${object}: a name pattern that can match databases beyond ${wanted.join(', ') || 'the named ones'} (_ and % are wildcards unless written \\_ and \\%)`;
	if (!wanted.includes(literalOf(database)))
		return `SELECT on ${object}: a database the draft does not name`;
	return null;
}

/** SELECT read wider than the databases the APIs read, each with its REVOKE. */
function scopeExcesses(grant: GrantLine, wanted: readonly string[]): GrantExcess[] {
	if (!grant.privileges.includes('SELECT')) return [];
	const what = scopeExcess(grant.object, wanted);
	return what === null
		? []
		: [{ what, revoke: `REVOKE SELECT ON ${grant.object} FROM ${grant.account};`, scope: true }];
}

/**
 * Everything `parsed` gives the account beyond SELECT on `wanted` (the databases the APIs read,
 * as the run wrote them), each with its REVOKE.
 */
export function grantExcess(parsed: ParsedGrants, wanted: readonly string[]): GrantExcess[] {
	const excess: GrantExcess[] = [];
	for (const grant of parsed.grants) {
		excess.push(...scopeExcesses(grant, wanted));
		for (const privilege of grant.privileges.filter((name) => !READ_ONLY.has(name))) {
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
	/** Not checked: why, in words, and what to do. Never a failure of the install. */
	| { readonly kind: 'note'; readonly reason: string };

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
	if (result.code !== 0) return { kind: 'note', reason: notAnswered(result) };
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
	return [
		header,
		...verdict.excess.map((row) => `    ${row.what}`),
		'  Take it away, as a MariaDB administrator (in a root shell, the command mariadb):',
		...verdict.excess.map((row) => `    ${row.revoke}`),
	];
}
