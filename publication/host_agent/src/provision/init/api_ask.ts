/**
 * ASKING THE API CONFIGURATION'S VALUES (spec §5.8; the questions and their words are
 * api_questions.ts) — one conversation for both APIs, so nothing is asked twice:
 *
 *   1. what the questions are about, and the databases the draft already names (facts, not asked);
 *   2. where MariaDB is: NOT asked when discovery found the local socket file and nothing
 *      contradicts it (v1 was not decided over TCP) — said as a fact (owner 2026-11-29: never ask
 *      what the machine knows); else ONE question (host and port only without a socket);
 *      v1 follows v2's answer when both are configured in this run and reach MariaDB the same way;
 *   3. the database names, ONLY when the draft names none; v1's default database is not asked
 *      when v2 reads exactly one (it is that one);
 *   4. why the account is the APIs' own and read-only, then its name (Enter takes the proposed
 *      `<entity>_ro`); v1 uses that same account, not asked, whenever it reads the same MariaDB
 *      as v2 (asked only when v1 reaches another MariaDB);
 *   5. whether each named database exists (asked of MariaDB through its local socket, never of
 *      the operator), then the exact CREATE DATABASE (only for a missing one) / CREATE USER /
 *      GRANT SELECT statements for what was just answered;
 *   6. the password, once per account, then v1's access code.
 *
 * `v1 API entity` is not asked: the work system knows its own entity name and carries it in the
 * draft (draft.ts `entity`); init writes that as API_ENTITY. A draft without it (hand-written, or
 * from a work system whose entity is outside the grammar) gets the instance name.
 *
 * Every question prints its `why` first (item_rules.ts questionProblems holds the table to it).
 * An aborted prompt (Ctrl-C, no terminal) ends the conversation: null, nothing kept. A value
 * outside its grammar throws ApiConfigRefused naming the field, never the value.
 *
 * PURE but for the injected prompter and `say` (run.ts passes its output sink: every line goes
 * through the output law).
 */
import type { V1Values, V2Values } from './api_config';
import { ApiConfigRefused, checkValue } from './api_config';
import type { AccountUse, ApiQuestion } from './api_questions';
import {
	ACCOUNT_WHY_LINES,
	API_QUESTIONS,
	accountStatementLines,
	connectionFact,
	databaseIntroLines,
	foundSocketFact,
	onlyDatabaseFact,
	sameAccountFact,
} from './api_questions';
import { MARIADB_SOCKET_CANDIDATES, MARIADB_TCP_HOST, MARIADB_TCP_PORT } from './constants';
import type { DraftDatabases } from './draft';
import type { Prompter } from './types';

/** What is to be configured, and what is already known. */
export interface ApiNeed {
	/** Written as v1's API_ENTITY: the work system's entity name from the draft, else the instance. */
	readonly entity: string;
	/** The local MariaDB socket discovery found (facts.mariadb.socket), or null. */
	readonly found: string | null;
	/** The draft's `databases` block: its names are facts, never asked. */
	readonly databases: DraftDatabases | null;
	/** v2.env is to be written in this run. */
	readonly v2: boolean;
	/** v1's configuration is to be written in this run, with the transport its decision settled. */
	readonly v1: { readonly transport: 'socket' | 'tcp' } | null;
	/**
	 * The databases MariaDB's administrator sees through that local socket file (exec door
	 * mariadbAdminDatabases), or null when MariaDB did not answer init. Absent in a census of the
	 * questions: nothing is asked of MariaDB then.
	 */
	readonly existing?: (socket: string) => readonly string[] | null;
}

export interface ApiTyped {
	readonly v2?: Omit<V2Values, 'deploymentMode'>;
	readonly v1?: Omit<V1Values, 'transport'>;
}

/** What is typed in place of a socket file to say "none". */
export const NO_SOCKET = 'none';

interface Connection {
	readonly socket: string | null;
	readonly host: string;
	readonly port: string;
}

class Aborted extends Error {}

interface Asker {
	visible(question: ApiQuestion, defaultValue: string | null): Promise<string>;
	secret(question: ApiQuestion): Promise<string>;
	say(lines: readonly string[]): void;
}

function asker(prompter: Prompter, say: (line: string) => void): Asker {
	const answered = (value: string | null): string => {
		if (value === null) throw new Aborted();
		return value;
	};
	return {
		say: (lines) => lines.forEach(say),
		visible: async (question, defaultValue) => {
			say(`Why this is asked: ${question.why}`);
			return answered(await prompter.visible(question.label, defaultValue));
		},
		secret: async (question) => {
			say(`Why this is asked: ${question.why}`);
			return answered(await prompter.secret(question.label));
		},
	};
}

const DEFAULT_PORT = String(MARIADB_TCP_PORT);

/** Host and port, asked only when no socket file is used. */
async function overNetwork(ask: Asker, api: 'v2' | 'v1'): Promise<Connection> {
	const host = await ask.visible(API_QUESTIONS[api].host, MARIADB_TCP_HOST);
	const port = await ask.visible(API_QUESTIONS[api].port, DEFAULT_PORT);
	return { socket: null, host, port };
}

/** The socket discovery found, when nothing contradicts it: v1 was not decided over TCP. */
function knownSocket(need: ApiNeed): string | null {
	return need.v1?.transport === 'tcp' ? null : need.found;
}

/**
 * v2: the socket file discovery found is a FACT, said and not asked, unless the operator decided v1
 * over TCP (MariaDB may then be elsewhere): the question comes back, proposing that file. `none`
 * (or nothing found and Enter) asks host and port.
 */
async function v2Connection(ask: Asker, need: ApiNeed): Promise<Connection> {
	const known = knownSocket(need);
	if (known !== null) {
		ask.say([foundSocketFact('v2', known)]);
		return { socket: known, host: 'localhost', port: DEFAULT_PORT };
	}
	const socket = await ask.visible(API_QUESTIONS.v2.socket, need.found ?? '');
	if (socket === '' || socket === NO_SOCKET) return overNetwork(ask, 'v2');
	return { socket, host: 'localhost', port: DEFAULT_PORT };
}

/**
 * v1: its transport is already decided. It follows v2's answer when both reach MariaDB the same
 * way; on its socket, the file discovery found is a fact; asked only when none was found.
 */
async function v1Connection(
	ask: Asker,
	transport: 'socket' | 'tcp',
	found: string | null,
	v2: Connection | null,
): Promise<Connection> {
	if (v2 !== null && (v2.socket !== null) === (transport === 'socket')) {
		ask.say([connectionFact('v1', v2)]);
		return v2;
	}
	if (transport === 'tcp') return overNetwork(ask, 'v1');
	return v1Socket(ask, found);
}

/** v1 on its socket: the file discovery found is a fact; asked (proposing the first candidate) only without one. */
async function v1Socket(ask: Asker, found: string | null): Promise<Connection> {
	if (found !== null) {
		ask.say([foundSocketFact('v1', found)]);
		return { socket: found, host: 'localhost', port: DEFAULT_PORT };
	}
	const socket = await ask.visible(API_QUESTIONS.v1.socket, MARIADB_SOCKET_CANDIDATES[0] ?? null);
	return { socket, host: 'localhost', port: DEFAULT_PORT };
}

/** The comma list as typed, each name checked (a refusal names its position, never the value). */
function namesOf(typed: string): string[] {
	const names = typed
		.split(',')
		.map((name) => name.trim())
		.filter((name) => name !== '');
	for (const [index, name] of names.entries()) checkValue(`DB_NAMES[${index}]`, 'db', name);
	return names;
}

async function v2Names(ask: Asker, databases: DraftDatabases | null): Promise<string[]> {
	if (databases?.v2 !== undefined) return [...databases.v2];
	return namesOf(await ask.visible(API_QUESTIONS.v2.names, null));
}

async function v1Database(
	ask: Asker,
	databases: DraftDatabases | null,
	v2: readonly string[] | null,
): Promise<string> {
	if (databases?.v1 !== undefined) return databases.v1;
	// One database named for v2 (typed a moment ago, or the draft's): v1 can only read that one.
	const only = v2 !== null && v2.length === 1 ? (v2[0] as string) : null;
	if (only !== null) {
		ask.say([onlyDatabaseFact(only)]);
		return only;
	}
	return checkValue('$DEFAULT_DDBB', 'db', await ask.visible(API_QUESTIONS.v1.db, v2?.[0] ?? null));
}

/** Both APIs reach the SAME MariaDB the same way: one account serves both, and none is asked for v1. */
function sameServer(a: Connection, b: Connection): boolean {
	return a.socket === b.socket && (a.socket !== null || (a.host === b.host && a.port === b.port));
}

/**
 * The name proposed for the APIs' account (Enter takes it): `<entity>_ro`, never the work system's
 * own account. Null when the entity gives no name inside the account grammar.
 */
export function proposedAccount(entity: string): string | null {
	const name = `${entity}_ro`;
	try {
		return checkValue('the account', 'user', name);
	} catch (error) {
		if (error instanceof ApiConfigRefused) return null;
		throw error;
	}
}

/** The accounts to create: one when both APIs share it, else one per API. */
function accountUses(
	v2: { user: string; connection: Connection; names: readonly string[] } | null,
	v1: { user: string; connection: Connection; db: string } | null,
): AccountUse[] {
	const uses = new Map<string, { connections: Connection[]; databases: string[] }>();
	const add = (user: string, connection: Connection, databases: readonly string[]): void => {
		const use = uses.get(user) ?? { connections: [], databases: [] };
		use.connections.push(connection);
		for (const name of databases) if (!use.databases.includes(name)) use.databases.push(name);
		uses.set(user, use);
	};
	if (v2 !== null) add(v2.user, v2.connection, v2.names);
	if (v1 !== null) add(v1.user, v1.connection, [v1.db]);
	return [...uses].map(([user, use]) => ({ user, ...use }));
}

/**
 * The databases that exist where this account's APIs reach MariaDB — asked of MariaDB itself,
 * never of the operator — or null when it is not on this server's socket, or did not answer.
 */
function existingFor(use: AccountUse, need: ApiNeed): readonly string[] | null {
	const socket = use.connections.find((connection) => connection.socket !== null)?.socket;
	if (need.existing === undefined || socket === undefined || socket === null) return null;
	return need.existing(socket);
}

/**
 * v1's account: the one just named whenever v1 reads the same MariaDB as v2 (said, not asked —
 * C6: asked on every install, answered Enter on every one). Asked only when v1 reaches another
 * MariaDB than v2, where the same name may not exist.
 */
async function v1Account(
	ask: Asker,
	first: string,
	v1: Connection,
	v2: Connection | null,
): Promise<string> {
	if (v2 === null) return first;
	if (sameServer(v1, v2)) {
		ask.say([sameAccountFact(first)]);
		return first;
	}
	return checkValue('the v1 account', 'user', await ask.visible(API_QUESTIONS.v1.user, first));
}

async function converse(ask: Asker, need: ApiNeed): Promise<ApiTyped> {
	const apis = [
		...(need.v2 ? (['v2'] as const) : []),
		...(need.v1 !== null ? (['v1'] as const) : []),
	];
	ask.say(
		databaseIntroLines({ v2: need.databases?.v2 ?? [], v1: need.databases?.v1 ?? null, apis }),
	);

	// Where MariaDB is, and which databases.
	const v2Conn = need.v2 ? await v2Connection(ask, need) : null;
	const names = need.v2 ? await v2Names(ask, need.databases) : null;
	const v1Conn =
		need.v1 !== null ? await v1Connection(ask, need.v1.transport, need.found, v2Conn) : null;
	const v1Db = need.v1 !== null ? await v1Database(ask, need.databases, names) : null;

	// The account: why, its name, and — for v1 after v2 — Enter keeps the same one.
	ask.say(ACCOUNT_WHY_LINES);
	const first = checkValue(
		'the account',
		'user',
		await ask.visible(API_QUESTIONS.v2.user, proposedAccount(need.entity)),
	);
	const v1User = v1Conn === null ? null : await v1Account(ask, first, v1Conn, v2Conn);

	// The statements for exactly what was answered, before any password.
	const uses = accountUses(
		v2Conn === null || names === null ? null : { user: first, connection: v2Conn, names },
		v1Conn === null || v1User === null || v1Db === null
			? null
			: { user: v1User, connection: v1Conn, db: v1Db },
	);
	for (const use of uses) ask.say(accountStatementLines(use, existingFor(use, need)));

	// The secrets: one password per account, then v1's access code.
	const password = await ask.secret(API_QUESTIONS.v2.password);
	const v1Password =
		v1User === null || v1User === first ? password : await ask.secret(API_QUESTIONS.v1.password);
	const typed: { v2?: ApiTyped['v2']; v1?: ApiTyped['v1'] } = {};
	if (v2Conn !== null && names !== null)
		typed.v2 = { ...v2Conn, user: first, password, dbNames: names };
	if (v1Conn !== null && v1User !== null && v1Db !== null) {
		const webUserCode = await ask.secret(API_QUESTIONS.v1.webUserCode);
		typed.v1 = {
			host: v1Conn.host,
			socket: v1Conn.socket,
			port: v1Conn.socket === null ? v1Conn.port : null,
			user: v1User,
			db: v1Db,
			entity: need.entity,
			password: v1Password,
			webUserCode,
		};
	}
	return typed;
}

/** The whole conversation; null when the operator aborted a prompt (nothing is kept). */
export async function askApiValues(
	prompter: Prompter,
	say: (line: string) => void,
	need: ApiNeed,
): Promise<ApiTyped | null> {
	try {
		return await converse(asker(prompter, say), need);
	} catch (error) {
		if (error instanceof Aborted) return null;
		throw error;
	}
}
