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
 *   4. THE ACCOUNT (AccountPlan, owner decision 2026-11-30): where init is the administrator of
 *      this server's MariaDB (root through the socket file), it creates the databases and the
 *      read-only account `<entity>_ro` itself, with a password it generates — nothing of 4 to 6
 *      is asked but v1's access code (an account that already exists and keeps its password is
 *      asked that password alone). Otherwise, BY HAND, as before:
 *      why the account is the APIs' own and read-only, then its name (Enter takes the proposed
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
import type { AdminProvisionRequest } from '../exec_contract';
import type { V1Values, V2Values } from './api_config';
import { ApiConfigRefused, checkValue } from './api_config';
import type { AccountUse, ApiQuestion } from './api_questions';
import {
	ACCOUNT_WHY_LINES,
	API_QUESTIONS,
	accountStatementLines,
	byHandLines,
	connectionFact,
	createdAccountFact,
	databaseIntroLines,
	foundSocketFact,
	keptAccountFact,
	onlyDatabaseFact,
	reusedAccountFact,
	sameAccountFact,
} from './api_questions';
import { MARIADB_SOCKET_CANDIDATES, MARIADB_TCP_HOST, MARIADB_TCP_PORT } from './constants';
import type { DraftDatabases } from './draft';
import type { SocketState } from './mariadb_prerequisite';
import type { Prompter } from './types';

/** What is to be configured, and what is already known. */
export interface ApiNeed {
	/** Written as v1's API_ENTITY: the work system's entity name from the draft, else the instance. */
	readonly entity: string;
	/** The local MariaDB socket discovery found (facts.mariadb.socket), or null. */
	readonly found: string | null;
	/** `found` is where MariaDB puts its socket once it runs, not a file found now (facts.mariadb.socketExpected). */
	readonly foundState?: SocketState;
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
	/** How the APIs' account is settled in this run (AccountPlan). Absent = asked, as `ask` with no reason. */
	readonly account?: AccountPlan;
	/** A new password for the account init creates (api_config.ts generatedPassword). Absent in a census: nothing is generated. */
	readonly generate?: () => string;
}

/**
 * HOW THE APIs' ACCOUNT IS SETTLED (owner decision 2026-11-30: init creates it itself when it can):
 *   - `create` / `reset` — init creates `user` (or gives the existing one a new password, typed
 *     yes): neither its name nor a password is asked;
 *   - `keep` — `user` exists and keeps its password: only that password is asked;
 *   - `reuse` — an API configuration file already on this server holds `user` and a password
 *     MariaDB accepts: nothing is asked. `hosts` (not null): init is MariaDB's administrator, and
 *     gives that account what the file about to be written needs (a database, its SELECT);
 *   - `ask` — the by-hand path (init cannot be MariaDB's administrator here, or MariaDB is
 *     reached over the network): the name and the password are asked, the statements shown;
 *     `reason` says why, when there is one to give.
 * `hosts`: the host parts the statements name (exec_contract.ts AdminProvisionRequest).
 * Every mode but `ask` is only ever planned for a MariaDB reached through the local socket file.
 */
export type AccountPlan =
	| { readonly mode: 'ask'; readonly reason: string | null }
	| {
			readonly mode: 'create' | 'reset' | 'keep';
			readonly user: string;
			readonly hosts: readonly string[];
	  }
	| {
			readonly mode: 'reuse';
			readonly user: string;
			readonly password: string;
			readonly from: 'v2' | 'v1';
			readonly hosts: readonly string[] | null;
	  };

export interface ApiTyped {
	readonly v2?: Omit<V2Values, 'deploymentMode'>;
	readonly v1?: Omit<V1Values, 'transport'>;
	/** What init creates in MariaDB itself before it writes the files (the exec door's request); absent on the by-hand and `reuse` paths. */
	readonly provision?: AdminProvisionRequest;
}

/** What stands for a generated password where none is generated (a census of the questions): never written anywhere. */
const UNGENERATED_PASSWORD = 'not-generated-in-a-census';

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
			if (prompter.keeps?.(question.label, defaultValue) !== true)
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
		ask.say([foundSocketFact('v2', known, need.foundState)]);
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
	state: SocketState = 'found',
): Promise<Connection> {
	if (v2 !== null && (v2.socket !== null) === (transport === 'socket')) {
		ask.say([connectionFact('v1', v2)]);
		return v2;
	}
	if (transport === 'tcp') return overNetwork(ask, 'v1');
	return v1Socket(ask, found, state);
}

/** v1 on its socket: the file discovery found is a fact; asked (proposing the first candidate) only without one. */
async function v1Socket(ask: Asker, found: string | null, state: SocketState): Promise<Connection> {
	if (found !== null) {
		ask.say([foundSocketFact('v1', found, state)]);
		return { socket: found, host: 'localhost', port: DEFAULT_PORT };
	}
	const socket = await ask.visible(API_QUESTIONS.v1.socket, MARIADB_SOCKET_CANDIDATES[0] ?? null);
	return { socket, host: 'localhost', port: DEFAULT_PORT };
}

/**
 * The comma list as typed, each name checked (a refusal names its position, never the value) and
 * none twice — the draft's own rule (api_config.ts databaseNamesProblem): a repeated name reached
 * the door, which threw, and the run journaled a failure for a slip of the keyboard.
 */
function namesOf(typed: string): string[] {
	const names = typed
		.split(',')
		.map((name) => name.trim())
		.filter((name) => name !== '');
	for (const [index, name] of names.entries()) checkValue(`DB_NAMES[${index}]`, 'db', name);
	if (new Set(names).size !== names.length)
		throw new ApiConfigRefused('DB_NAMES', 'names a database twice');
	return names;
}

async function v2Names(ask: Asker, need: ApiNeed): Promise<string[]> {
	if (need.databases?.v2 !== undefined) return [...need.databases.v2];
	return namesOf(await ask.visible(API_QUESTIONS.v2.names, proposedDatabase(need.entity)));
}

/**
 * The name proposed when the draft names no database (Enter takes it): `web_<entity>` — a work
 * system that publishes nowhere yet has no name to give, so this one is new (C7 S3 F6: the
 * question pointed at publication targets that did not exist). Null when the entity gives no name
 * inside the database grammar.
 */
export function proposedDatabase(entity: string): string | null {
	try {
		return checkValue('the database', 'db', `web_${entity}`);
	} catch (error) {
		if (error instanceof ApiConfigRefused) return null;
		throw error;
	}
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

/** Where each API reaches MariaDB and what it reads, as the conversation settled them before the account. */
interface Reached {
	readonly v2Conn: Connection | null;
	readonly names: readonly string[] | null;
	readonly v1Conn: Connection | null;
	readonly v1Db: string | null;
}

interface SettledAccount {
	readonly first: string;
	readonly v1User: string | null;
	readonly password: string;
	readonly v1Password: string;
	readonly provision?: AdminProvisionRequest;
}

/** The accounts as the two APIs use them, from what was answered (an API not configured in this run uses none). */
function answeredUses(reached: Reached, first: string, v1User: string | null): AccountUse[] {
	const { v2Conn, names, v1Conn, v1Db } = reached;
	const v2 = v2Conn === null || names === null ? null : { user: first, connection: v2Conn, names };
	const v1 =
		v1Conn === null || v1User === null || v1Db === null
			? null
			: { user: v1User, connection: v1Conn, db: v1Db };
	return accountUses(v2, v1);
}

/**
 * THE BY-HAND PATH: why the account is the APIs' own, its name (and v1's when v1 reaches another
 * MariaDB), the statements for exactly what was answered, then one password per account.
 */
async function askedAccount(
	ask: Asker,
	need: ApiNeed,
	reason: string | null,
	reached: Reached,
): Promise<SettledAccount> {
	if (reason !== null) ask.say(byHandLines(reason));
	ask.say(ACCOUNT_WHY_LINES);
	const first = checkValue(
		'the account',
		'user',
		await ask.visible(API_QUESTIONS.v2.user, proposedAccount(need.entity)),
	);
	const v1User =
		reached.v1Conn === null ? null : await v1Account(ask, first, reached.v1Conn, reached.v2Conn);

	// The statements for exactly what was answered, before any password.
	for (const use of answeredUses(reached, first, v1User))
		ask.say(accountStatementLines(use, existingFor(use, need)));

	// The secrets: one password per account.
	const password = await ask.secret(API_QUESTIONS.v2.password);
	const sameAccount = v1User === null || v1User === first;
	const v1Password = sameAccount ? password : await ask.secret(API_QUESTIONS.v1.password);
	return { first, v1User, password, v1Password };
}

/** Every database the planned account must read: v2's, and v1's default when it is another. */
function databasesRead(reached: Reached): string[] {
	const all = [...(reached.names ?? [])];
	if (reached.v1Db !== null && !all.includes(reached.v1Db)) all.push(reached.v1Db);
	return all;
}

/**
 * The ONE local socket file every API configured in this run reaches MariaDB through. A planned
 * account exists only for that: an API that reaches MariaDB any other way here is a contradiction
 * of the plan, refused rather than created at a host part nobody checked.
 */
function plannedSocket(reached: Reached): string {
	const sockets = [reached.v2Conn, reached.v1Conn].flatMap((conn) =>
		conn === null ? [] : [conn.socket],
	);
	const socket = sockets[0] ?? null;
	if (socket === null || sockets.some((other) => other !== socket)) {
		throw new ApiConfigRefused(
			'the account',
			'init settles it itself only for a MariaDB both APIs reach through the same local socket file',
		);
	}
	return socket;
}

/**
 * The password typed for an account that keeps its own. It is about to be written into the API
 * configuration files, so it must be one they can carry: said ONCE, here, with the way out —
 * not twice, once per file, as "the typed value was refused".
 */
async function keptPassword(ask: Asker, user: string): Promise<string> {
	const typed = await ask.secret(API_QUESTIONS.v2.existingPassword);
	try {
		return checkValue('the password', 'secret', typed);
	} catch (error) {
		if (!(error instanceof ApiConfigRefused)) throw error;
		throw new ApiConfigRefused(
			`the password of ${user}`,
			`the API configuration files cannot carry it (${error.message.replace(/^api config: the password: /, '')}). Run init again and give the account a new password instead: init generates one the files can carry`,
		);
	}
}

/** The password of a planned account, and what init is to send MariaDB for it (nothing for a `reuse` that grants nothing). */
async function plannedPassword(
	ask: Asker,
	need: ApiNeed,
	plan: Exclude<AccountPlan, { mode: 'ask' }>,
	request: Pick<AdminProvisionRequest, 'socket' | 'databases' | 'user'>,
): Promise<{ readonly password: string; readonly provision?: AdminProvisionRequest }> {
	if (plan.mode === 'reuse') {
		ask.say([reusedAccountFact(plan.user, plan.from, plan.hosts !== null)]);
		if (plan.hosts === null) return { password: plan.password };
		const provision = { ...request, hosts: plan.hosts, account: 'keep' as const, password: null };
		return { password: plan.password, provision };
	}
	const named = { ...request, hosts: plan.hosts };
	if (plan.mode === 'keep') {
		ask.say([keptAccountFact(plan.user)]);
		const password = await keptPassword(ask, plan.user);
		return { password, provision: { ...named, account: 'keep', password: null } };
	}
	ask.say([createdAccountFact(plan.user, plan.mode)]);
	const password = need.generate === undefined ? UNGENERATED_PASSWORD : need.generate();
	return { password, provision: { ...named, account: plan.mode, password } };
}

/**
 * THE ACCOUNT INIT SETTLES ITSELF (AccountPlan, every mode but `ask`): one account for both APIs,
 * its name never asked. A password is asked only of an account that exists and keeps its own.
 */
async function plannedAccount(
	ask: Asker,
	need: ApiNeed,
	plan: Exclude<AccountPlan, { mode: 'ask' }>,
	reached: Reached,
): Promise<SettledAccount> {
	const user = checkValue('the account', 'user', plan.user);
	const socket = plannedSocket(reached);
	ask.say(ACCOUNT_WHY_LINES);
	const both = reached.v1Conn !== null && reached.v2Conn !== null;
	if (both) ask.say([sameAccountFact(user)]);
	const settled = await plannedPassword(ask, need, plan, {
		socket,
		databases: databasesRead(reached),
		user,
	});
	return {
		first: user,
		v1User: reached.v1Conn === null ? null : user,
		password: settled.password,
		v1Password: settled.password,
		...(settled.provision === undefined ? {} : { provision: settled.provision }),
	};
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
	const names = need.v2 ? await v2Names(ask, need) : null;
	const v1Conn =
		need.v1 !== null
			? await v1Connection(ask, need.v1.transport, need.found, v2Conn, need.foundState)
			: null;
	const v1Db = need.v1 !== null ? await v1Database(ask, need.databases, names) : null;

	const plan: AccountPlan = need.account ?? { mode: 'ask', reason: null };
	const settled =
		plan.mode === 'ask'
			? await askedAccount(ask, need, plan.reason, { v2Conn, names, v1Conn, v1Db })
			: await plannedAccount(ask, need, plan, { v2Conn, names, v1Conn, v1Db });
	const { first, v1User, password, v1Password } = settled;
	const typed: { v2?: ApiTyped['v2']; v1?: ApiTyped['v1']; provision?: AdminProvisionRequest } = {};
	if (settled.provision !== undefined) typed.provision = settled.provision;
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
