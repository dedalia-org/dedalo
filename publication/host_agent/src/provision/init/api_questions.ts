/**
 * THE QUESTIONS INIT TYPES ON THE TERMINAL FOR THE API CONFIGURATION (spec §5.8) — the MariaDB
 * connection, the read-only account, its password, v1's access code — and what init says before
 * each one. They are not items (no option, no `--decide`), so the item contract never reached
 * them: this file holds them to the same standard (clarity plan §3.2). Every question has a
 * `why`, printed before it is asked; item_rules.ts questionProblems refuses one without.
 *
 * OWNER DECISION 2026-11-28: the work system's draft carries only the database NAMES. The account
 * and its password are NOT the work system's, and the account must be read-only.
 * OWNER DECISION 2026-11-30: where init is the administrator of this server's MariaDB it creates
 * the databases and that account itself, with a password it generates — the account's name and
 * password are then not asked at all (api_ask.ts AccountPlan; the lines said instead are below).
 * Otherwise they are typed here: init says why and prints the exact statements that create it.
 *
 * Measured, C5 baseline runs (Ubuntu 24.04 F8, Debian 13 F5): v1 asked every database answer
 * again right after v2's; `v1 API entity` was asked with no explanation (it is only a name v1
 * prints in its own error message: init now writes the instance name, and asks nothing); the
 * questions came with no word that a MariaDB is needed.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { accountHostPart, PASSWORD_PLACEHOLDER, readOnlyAccountStatements } from './api_config';
import { createDatabaseStatement } from './grants';
import type { SocketState } from './mariadb_prerequisite';
import { socketWhere } from './mariadb_prerequisite';

/** One typed question: the prompt's label, and why it is asked (printed before it). */
export interface ApiQuestion {
	readonly label: string;
	readonly why: string;
}

const question = (label: string, why: string): ApiQuestion => Object.freeze({ label, why });

const SOCKET_WHY =
	'a MariaDB on this server is reached through its socket file, with no network involved. Keep the proposed file. Type none only when MariaDB runs on another machine: init then asks its host and port';
const V1_SOCKET_WHY =
	'API v1 reaches MariaDB through its socket file, as decided above. Keep the proposed file unless this MariaDB keeps its socket somewhere else';
const HOST_WHY =
	'no socket file is used, so MariaDB is reached over the network. For a MariaDB on this server keep 127.0.0.1 (never the word localhost, which MariaDB clients read as "use the socket file")';
const PORT_WHY = 'the TCP port that MariaDB listens on. 3306 unless its administrator changed it';

/** Every question, by API and field (run.ts asks them; the drill and the gates script them by label). */
export const API_QUESTIONS = Object.freeze({
	v2: Object.freeze({
		socket: question(
			'MariaDB socket file for API v2 (type none when MariaDB is on another machine)',
			SOCKET_WHY,
		),
		host: question('MariaDB host for API v2', HOST_WHY),
		port: question('MariaDB port for API v2', PORT_WHY),
		names: question(
			'Databases API v2 reads (names, separated by commas)',
			'the draft names no database, so init cannot know them. A work system that already publishes names them itself: they are its publication targets, which its panel lists when it creates a draft. Type those names. A work system that publishes nowhere yet has none, and the name is a new one: press Enter to take the proposed name, or type the one you want. A database that does not exist yet is created empty, and the work system fills it once it publishes to a database of that name',
		),
		user: question(
			'MariaDB account for the public APIs (read-only)',
			'the name of the account described above. Press Enter to take the proposed name, or type the name of the account you already have, or the one you want: init shows next the statements that create it if it does not exist yet',
		),
		password: question(
			'Password of the MariaDB account for the public APIs',
			'the password of that account, the one you put in the CREATE USER statement above. It is typed twice, never shown, and written only to the API configuration files',
		),
		existingPassword: question(
			'Current password of the MariaDB account for the public APIs',
			'the account already exists in this MariaDB and you chose to keep its password, so only you can give it. It is typed twice, never shown, and written only to the API configuration files. init checks it against MariaDB before it writes anything',
		),
	}),
	v1: Object.freeze({
		socket: question('MariaDB socket file for API v1', V1_SOCKET_WHY),
		host: question('MariaDB host for API v1', HOST_WHY),
		port: question('MariaDB port for API v1', PORT_WHY),
		db: question(
			'Database API v1 reads by default',
			'API v1 reads one database unless a request names another. It is one of the databases API v2 reads: the ones the draft names, or the ones you typed for API v2 a moment ago',
		),
		user: question(
			'MariaDB account for API v1 (read-only)',
			'API v1 reaches another MariaDB than API v2, so init cannot know that the account you just named exists there too: press Enter if it does, or type the name of the account v1 connects as',
		),
		password: question(
			'Password of the MariaDB account for API v1',
			'API v1 connects as a different account than API v2, so its password is asked too. It is typed twice, never shown, and written only to the v1 configuration file',
		),
		webUserCode: question(
			'Access code of API v1 (API_WEB_USER_CODE)',
			"the code a website sends with every request to API v1, which refuses a request without it. It is not a database password. Choose it now (8 to 256 characters) and put the same code in the website's own configuration",
		),
	}),
});

/** The labels alone, as the gates and the drill script them. */
export const SECRET_PROMPTS = Object.freeze({
	v2: Object.freeze({
		socket: API_QUESTIONS.v2.socket.label,
		host: API_QUESTIONS.v2.host.label,
		port: API_QUESTIONS.v2.port.label,
		names: API_QUESTIONS.v2.names.label,
		user: API_QUESTIONS.v2.user.label,
		password: API_QUESTIONS.v2.password.label,
		existingPassword: API_QUESTIONS.v2.existingPassword.label,
	}),
	v1: Object.freeze({
		socket: API_QUESTIONS.v1.socket.label,
		host: API_QUESTIONS.v1.host.label,
		port: API_QUESTIONS.v1.port.label,
		db: API_QUESTIONS.v1.db.label,
		user: API_QUESTIONS.v1.user.label,
		password: API_QUESTIONS.v1.password.label,
		webUserCode: API_QUESTIONS.v1.webUserCode.label,
	}),
});

/** Every question of the table, flat (the census of the gates). */
export function allApiQuestions(): ApiQuestion[] {
	return [...Object.values(API_QUESTIONS.v2), ...Object.values(API_QUESTIONS.v1)];
}

/* ── what init says around the questions (pure lines) ──────────────────────────────── */

/** The first lines, before any question: what the questions are about, and what is already known. */
export function databaseIntroLines(known: {
	readonly v2: readonly string[];
	readonly v1: string | null;
	readonly apis: readonly ('v2' | 'v1')[];
}): string[] {
	const lines = [
		'The public APIs read the published data from MariaDB. The questions that follow are only about how they reach it.',
	];
	if (known.apis.includes('v2') && known.v2.length > 0) {
		lines.push(
			`  ${known.v2.length === 1 ? 'Database' : 'Databases'} API v2 reads, as the work system named ${known.v2.length === 1 ? 'it' : 'them'} in the draft (not asked): ${known.v2.join(', ')}`,
		);
	}
	if (known.apis.includes('v1') && known.v1 !== null) {
		lines.push(
			`  Database API v1 reads by default, as the work system named it in the draft (not asked): ${known.v1}`,
		);
	}
	return lines;
}

/** Why the account is the APIs' own and read-only — said before its name is asked. */
export const ACCOUNT_WHY_LINES: readonly string[] = Object.freeze([
	'The public APIs connect to MariaDB as an account of their own. It is NOT the account the work system uses, and it must be able to READ only:',
	'  - the work system writes the published data with its own account; the public APIs only ever read it;',
	'  - the APIs answer the open internet. If their name and password ever leaked, a read-only account could not change or delete what is published.',
]);

/* ── the account init creates itself (owner decision 2026-11-30) ───────────────────── */

/**
 * Said INSTEAD of asking the account's name and password: init creates it. `reset`: the account
 * exists and the operator typed yes to a new password.
 */
export function createdAccountFact(user: string, mode: 'create' | 'reset'): string {
	const does =
		mode === 'create'
			? `init creates the MariaDB account ${user} itself (not asked)`
			: `init gives the MariaDB account ${user} a new password, as you confirmed (not asked)`;
	return `  ${does}: it may only read (SELECT) the databases named above, and its password is one init generates, sends to MariaDB and writes into the API configuration files. It is never shown: read it there if a website of yours ever needs it`;
}

/** Said before the kept account's password is asked. */
export function keptAccountFact(user: string): string {
	return `  The MariaDB account ${user} already exists and keeps its password, as you chose: init only gives it the right to read (SELECT) the databases named above where it lacks it, and creates a named database that is missing`;
}

/**
 * Said INSTEAD of asking: an API configuration file already on this server holds the account, and
 * MariaDB accepts it. `grants`: init is MariaDB's administrator and gives the account what the
 * file about to be written needs.
 */
export function reusedAccountFact(user: string, from: 'v2' | 'v1', grants = false): string {
	const fact = `  The MariaDB account is ${user}, with the password API ${from}'s configuration file on this server already holds (not asked): MariaDB accepts it`;
	return grants
		? `${fact}. init gives it the right to read (SELECT) the databases named above where it lacks it, and creates a named database that is missing`
		: fact;
}

/** Why init does not create the account itself on this server — said before the by-hand questions. */
export function byHandLines(reason: string): string[] {
	return [
		`init does not create the databases and the account itself here: ${reason}. So it asks for the account, and shows the statements that create it.`,
	];
}

/** Where MariaDB is reached, as a fact (said instead of a question when v1 follows v2's answers). */
export function connectionFact(
	api: 'v2' | 'v1',
	connection: { readonly socket: string | null; readonly host: string; readonly port: string },
): string {
	return connection.socket !== null
		? `  API ${api} reaches MariaDB through the socket file ${connection.socket}`
		: `  API ${api} reaches MariaDB over the network at ${connection.host}, port ${connection.port}`;
}

/**
 * The socket file discovery found, said INSTEAD of asking it (owner 2026-11-29: never ask what the
 * machine knows). Says how to have it asked after all, for a MariaDB on another machine.
 */
export function foundSocketFact(
	api: 'v2' | 'v1',
	socket: string,
	state: SocketState = 'found',
): string {
	const elsewhere =
		api === 'v2'
			? "For a MariaDB on another machine, set DB_HOST and DB_PORT and empty DB_SOCKET in API v2's configuration file after the run"
			: 'For a MariaDB on another machine, choose the network in how v1 reaches MariaDB';
	return `  API ${api} reaches MariaDB through the socket file ${socket}, ${socketWhere(state)} (not asked). ${elsewhere}`;
}

/** v1's default database, said instead of asked: v2 reads exactly one, so there is nothing to choose. */
export function onlyDatabaseFact(name: string): string {
	return `  Database API v1 reads by default (not asked): ${name}, the only database named`;
}

/** v1's account, said instead of asked: both APIs read the same MariaDB. */
export function sameAccountFact(user: string): string {
	return `  API v1 connects as the same account, ${user} (not asked): one read-only account serves both APIs, since they read the same published data from the same MariaDB`;
}

/** Why the account is created at this host part (accountHostPart's three answers). */
function hostPartReason(hostPart: string): string {
	if (hostPart === 'localhost')
		return "'localhost': MariaDB sees a connection through its socket file as coming from localhost";
	if (hostPart === '%')
		return "'%' (any host): MariaDB is on another machine and sees this server under an address init cannot know. Put that address in place of % if you know it";
	return `'${hostPart}': MariaDB sees a network connection from this same server as coming from ${hostPart}, which it keeps apart from localhost`;
}

/** One account as the APIs use it: where each API connects from, and the databases it reads. */
export interface AccountUse {
	readonly user: string;
	/** How each API that uses this account reaches MariaDB. */
	readonly connections: readonly { readonly socket: string | null; readonly host: string }[];
	readonly databases: readonly string[];
}

/** `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
	return names.length <= 1
		? names.join('')
		: `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * What init says about the databases themselves, beside the account's statements (C6 Ubuntu 24.04
 * F1 / Debian 13 F1: a named database that did not exist was accepted in silence, and the first
 * push of API v2 was refused). `existing` is what MariaDB's administrator sees through the local
 * socket (exec door mariadbAdminDatabases), or null when init could not ask.
 */
function databaseLines(
	databases: readonly string[],
	existing: readonly string[] | null,
): { readonly create: readonly string[]; readonly said: readonly string[] } {
	const names = [...new Set(databases)];
	const one = names.length === 1;
	if (existing === null) {
		return {
			create: names,
			said: [
				`  init could not ask this MariaDB whether ${one ? 'the database' : 'the databases'} ${listed(names)} ${one ? 'exists' : 'exist'}. The CREATE DATABASE ${one ? 'line creates it' : 'lines create each one'} only if it is missing, and ${one ? 'changes' : 'change'} nothing otherwise. A public API cannot start without every database it reads.`,
			],
		};
	}
	const missing = names.filter((name) => !existing.includes(name));
	const present = names.filter((name) => existing.includes(name));
	const said: string[] = [];
	if (present.length > 0) {
		said.push(
			`  ${present.length === 1 ? 'The database' : 'The databases'} ${listed(present)} ${present.length === 1 ? 'exists' : 'exist'} in this MariaDB (init asked it, not you).`,
		);
	}
	if (missing.length > 0) {
		said.push(
			`  ${missing.length === 1 ? 'The database' : 'The databases'} ${listed(missing)} ${missing.length === 1 ? 'does' : 'do'} not exist in this MariaDB yet (init asked it). The CREATE DATABASE ${missing.length === 1 ? 'line creates it' : 'lines create them'}, empty. The work system fills ${missing.length === 1 ? 'it' : 'them'} when it publishes. A public API cannot start without every database it reads, so run ${missing.length === 1 ? 'it' : 'them'} too.`,
		);
	}
	return { create: missing, said };
}

/**
 * The exact statements that create what is missing — each named database that does not exist
 * yet, then `use.user` read-only — and why at those host parts; printed after the account is
 * named and before its password is asked. Never a password: the statement carries
 * PASSWORD_PLACEHOLDER. `existing`: the databases MariaDB's administrator sees (null = init
 * could not ask: every named database then gets its `CREATE DATABASE IF NOT EXISTS`).
 *
 * NO LINE HERE ENDS WITH A COLON: a program driving the terminal (the install drill) answers
 * what looks like a prompt, and a line that mentions a password and ends in `:` looks like one.
 */
export function accountStatementLines(
	use: AccountUse,
	existing: readonly string[] | null = null,
): string[] {
	const hostParts = [...new Set(use.connections.map(accountHostPart))];
	const databases = databaseLines(use.databases, existing);
	return [
		`If the account ${use.user} does not exist yet, create it now: in another terminal, as a MariaDB administrator (in a root shell, the command mariadb), run the statements below.`,
		`  Put the password you choose where they say ${PASSWORD_PLACEHOLDER}.`,
		...databases.create.map((name) => `    ${createDatabaseStatement(name)}`),
		...readOnlyAccountStatements(use.user, hostParts, use.databases).map((line) => `    ${line}`),
		...databases.said,
		`  SELECT is the right to read, and it is the only one given. The account is created at ${hostParts.map(hostPartReason).join('; and at ')}.`,
	];
}
