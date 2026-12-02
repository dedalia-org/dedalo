/**
 * THE TYPED QUESTIONS OF THE API CONFIGURATION (init/api_questions.ts, init/api_ask.ts,
 * init/draft_kept.ts) — owner decision 2026-11-28: the work system's draft carries only the
 * database NAMES; the account and its password are the APIs' own, read-only, typed on the host.
 *   - every question explains itself (item_rules.ts questionProblems) and holds no internal word;
 *   - the statements init prints create a READ-ONLY account: SELECT and nothing else, on the
 *     named databases and nothing else, at the host part of how the API reaches MariaDB;
 *   - the conversation asks nothing twice, and nothing the draft already says;
 *   - what init remembers of a draft is read back under the draft's own grammars.
 */
import { describe, expect, test } from 'bun:test';
import type { ApiNeed } from '../src/provision/init/api_ask';
import { askApiValues, NO_SOCKET, proposedAccount } from '../src/provision/init/api_ask';
import {
	ApiConfigRefused,
	accountHostPart,
	PASSWORD_PLACEHOLDER,
	readOnlyAccountStatements,
	v1Literals,
	v2Assignments,
} from '../src/provision/init/api_config';
import {
	ACCOUNT_WHY_LINES,
	API_QUESTIONS,
	accountStatementLines,
	allApiQuestions,
	connectionFact,
	databaseIntroLines,
	foundSocketFact,
	onlyDatabaseFact,
	SECRET_PROMPTS,
	sameAccountFact,
} from '../src/provision/init/api_questions';
import { proposedDatabase } from '../src/provision/init/draft';
import {
	DRAFT_KEPT_ITEM,
	keptDetail,
	keptOf,
	lastKept,
	sameKept,
	withKept,
} from '../src/provision/init/draft_kept';
import { questionProblems } from '../src/provision/init/item_rules';
import { assertDetail } from '../src/provision/init/journal_format';
import { scriptedPrompter } from '../src/provision/init/tty';
import type { JournalRecord } from '../src/provision/init/types';
import { jargonIn } from './fixtures/init_jargon';

const P = SECRET_PROMPTS;
const PASSWORD = 'correct-horse-battery';
const CODE = 'web-user-code-123';

/* ── the contract ──────────────────────────────────────────────────────────────────── */

describe('every typed question explains itself (clarity plan §3.2, held for what is not an item)', () => {
	test('the table: a label, and a why that is an explanation — never blank, never the label again', () => {
		const rows = allApiQuestions();
		expect(rows).toHaveLength(14);
		expect(rows.flatMap(questionProblems)).toEqual([]);
		expect(new Set(rows.map((row) => row.label)).size).toBe(rows.length);
	});

	test('MUTATION: a question without its why, repeating its label, or with two words is refused', () => {
		expect(questionProblems({ label: 'v1 API entity', why: '' })).toEqual([
			"question 'v1 API entity' does not say why it is asked (why)",
		]);
		expect(questionProblems({ label: 'v1 API entity', why: ' V1 api entity ' })).toEqual([
			"question 'v1 API entity': its why only repeats its label",
		]);
		expect(questionProblems({ label: 'v2 database user', why: 'the database user' })).toHaveLength(
			1,
		);
		expect(
			questionProblems({ label: '', why: 'a long enough reason to be an explanation' }),
		).toEqual(['a question has no label']);
	});

	test('no label, why or printed line holds a word of the closed list', () => {
		const lines = [
			...allApiQuestions().flatMap((row) => [row.label, row.why]),
			...ACCOUNT_WHY_LINES,
			...databaseIntroLines({ v2: ['web_a', 'web_b'], v1: 'web_a', apis: ['v2', 'v1'] }),
			...databaseIntroLines({ v2: ['web_a'], v1: null, apis: ['v2'] }),
			connectionFact('v1', { socket: '/run/mysqld/mysqld.sock', host: 'localhost', port: '3306' }),
			connectionFact('v1', { socket: null, host: '127.0.0.1', port: '3306' }),
			foundSocketFact('v2', '/run/mysqld/mysqld.sock'),
			foundSocketFact('v1', '/run/mysqld/mysqld.sock'),
			...['localhost', '127.0.0.1', '10.0.0.9'].flatMap((host) =>
				accountStatementLines({
					user: 'web_ro',
					connections: [{ socket: host === 'localhost' ? '/s' : null, host }],
					databases: ['web_a'],
				}).filter((line) => !/^\s+(CREATE|GRANT) /.test(line)),
			),
			...[null, ['web_a'], [], ['web_b']].flatMap((existing) =>
				accountStatementLines(
					{ user: 'web_ro', connections: [{ socket: '/s', host: 'localhost' }], databases: ['web_a', 'web_b'] },
					existing,
				).filter((line) => !/^\s+(CREATE|GRANT) /.test(line)),
			),
		];
		expect(lines.length).toBeGreaterThan(40);
		expect(lines.flatMap(jargonIn)).toEqual([]);
	});

	test("the words the owner asked for are said: not the work system's account, read-only, and why", () => {
		const text = ACCOUNT_WHY_LINES.join('\n');
		expect(text).toContain('NOT the account the work system uses');
		expect(text).toContain('READ only');
		expect(text).toContain('the public APIs only ever read it');
		expect(text).toContain('could not change or delete what is published');
	});
});

/* ── the statements ────────────────────────────────────────────────────────────────── */

describe('the read-only account: the exact MariaDB statements', () => {
	test('one CREATE USER per host part, one GRANT SELECT per database and host part — and no other privilege', () => {
		expect(readOnlyAccountStatements('web_ro', ['localhost'], ['web_museum', 'webshop'])).toEqual([
			`CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '${PASSWORD_PLACEHOLDER}';`,
			"GRANT SELECT ON `web\\_museum`.* TO 'web_ro'@'localhost';",
			"GRANT SELECT ON `webshop`.* TO 'web_ro'@'localhost';",
		]);
		const both = readOnlyAccountStatements(
			'web_ro',
			['localhost', '127.0.0.1', 'localhost'],
			['a', 'a'],
		);
		expect(both).toEqual([
			`CREATE USER IF NOT EXISTS 'web_ro'@'localhost' IDENTIFIED BY '${PASSWORD_PLACEHOLDER}';`,
			`CREATE USER IF NOT EXISTS 'web_ro'@'127.0.0.1' IDENTIFIED BY '${PASSWORD_PLACEHOLDER}';`,
			"GRANT SELECT ON `a`.* TO 'web_ro'@'localhost';",
			"GRANT SELECT ON `a`.* TO 'web_ro'@'127.0.0.1';",
		]);
		for (const line of both.filter((row) => row.startsWith('GRANT')))
			expect(line).toMatch(/^GRANT SELECT ON `[^`]+`\.\* TO '[^']+'@'[^']+';$/);
		expect(both.join('\n')).not.toMatch(/ALL|INSERT|UPDATE|DELETE|DROP|GRANT OPTION|\*\.\*/);
	});

	test("a `_` in a database name is escaped: unescaped, MariaDB reads it as 'any one character' and grants more", () => {
		expect(readOnlyAccountStatements('u', ['localhost'], ['web_a_b'])[1]).toBe(
			"GRANT SELECT ON `web\\_a\\_b`.* TO 'u'@'localhost';",
		);
	});

	test('the host part follows how the API reaches MariaDB', () => {
		expect(accountHostPart({ socket: '/run/mysqld/mysqld.sock', host: 'localhost' })).toBe(
			'localhost',
		);
		expect(accountHostPart({ socket: '/run/mysqld/mysqld.sock', host: '127.0.0.1' })).toBe(
			'localhost',
		);
		expect(accountHostPart({ socket: null, host: '127.0.0.1' })).toBe('127.0.0.1');
		expect(accountHostPart({ socket: null, host: 'db.internal' })).toBe('%');
		// …and never `localhost` for TCP: MariaDB keeps 'localhost' (the socket) and 127.0.0.1 apart.
		expect(accountHostPart({ socket: null, host: 'localhost' })).toBe('%');
	});

	test('a value that could leave its quotes is refused before any statement is built — the field named, never the value', () => {
		for (const [user, hosts, names] of [
			["web'ro", ['localhost'], ['a']],
			['web_ro', ['localhost'], ['a`; DROP DATABASE x; --']],
			['web_ro', ["x' OR '1"], ['a']],
			['web\\ro', ['localhost'], ['a']],
		] as const) {
			let refused: unknown = null;
			try {
				readOnlyAccountStatements(user, hosts, names);
			} catch (error) {
				refused = error;
			}
			expect(refused).toBeInstanceOf(ApiConfigRefused);
			expect((refused as Error).message).not.toContain(
				user === 'web_ro' ? (names[0] === 'a' ? hosts[0] : names[0]) : user,
			);
		}
	});

	test('the printed lines name the account, never a password, and say why at that host part', () => {
		const lines = accountStatementLines({
			user: 'web_ro',
			connections: [
				{ socket: '/s', host: 'localhost' },
				{ socket: null, host: '127.0.0.1' },
			],
			databases: ['web_a'],
		});
		expect(lines[0]).toContain('If the account web_ro does not exist yet, create it now');
		expect(lines.filter((line) => /^\s+CREATE USER/.test(line))).toHaveLength(2);
		expect(lines.at(-1)).toContain('SELECT is the right to read, and it is the only one given');
		expect(lines.at(-1)).toContain(
			"'localhost': MariaDB sees a connection through its socket file as coming from localhost",
		);
		expect(lines.at(-1)).toContain(
			"'127.0.0.1': MariaDB sees a network connection from this same server as coming from 127.0.0.1",
		);
	});
});

/* ── the conversation ──────────────────────────────────────────────────────────────── */

function converse(
	need: Partial<ApiNeed>,
	visible: Record<string, string> = {},
	secrets: Record<string, string> = {},
) {
	const prompter = scriptedPrompter({
		visible: { [P.v2.user]: 'web_ro', ...visible },
		secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: CODE, ...secrets },
	});
	const said: string[] = [];
	const full: ApiNeed = {
		entity: 'museum_org',
		found: '/run/mysqld/mysqld.sock',
		databases: null,
		v2: true,
		v1: { transport: 'socket' },
		...need,
	};
	return { prompter, said, typed: askApiValues(prompter, (line) => said.push(line), full) };
}
const asked = (prompter: { readonly asked: string[] }) =>
	prompter.asked.map((line) => line.replace(/^(visible|secret) /, ''));

describe('one conversation for both APIs', () => {
	test('names from the draft, a local socket: ONE visible question and 2 secrets — the same account and password in both (C6: v1\'s account is said, not asked)', async () => {
		const run = converse({ databases: { v2: ['web_a', 'web_b'], v1: 'web_b' } });
		const typed = await run.typed;
		expect(asked(run.prompter)).toEqual([P.v2.user, P.v2.password, P.v1.webUserCode]);
		expect(run.said).toContain(sameAccountFact('web_ro'));
		expect(typed?.v2).toEqual({
			socket: '/run/mysqld/mysqld.sock',
			host: 'localhost',
			port: '3306',
			user: 'web_ro',
			password: PASSWORD,
			dbNames: ['web_a', 'web_b'],
		});
		expect(typed?.v1).toEqual({
			host: 'localhost',
			socket: '/run/mysqld/mysqld.sock',
			port: null,
			user: 'web_ro',
			db: 'web_b',
			entity: 'museum_org',
			password: PASSWORD,
			webUserCode: CODE,
		});
		// What is typed passes the files' own grammars.
		v2Assignments({ ...typed!.v2!, deploymentMode: 'apache' });
		v1Literals({ ...typed!.v1!, transport: 'socket' });
		// The names were stated, the statements printed, and no password anywhere in what was said.
		expect(run.said.join('\n')).toContain('(not asked): web_a, web_b');
		expect(run.said.map((line) => line.trim())).toContain(
			"GRANT SELECT ON `web\\_b`.* TO 'web_ro'@'localhost';",
		);
		expect(run.said.join('\n')).not.toContain(PASSWORD);
		expect(run.said.join('\n')).not.toContain(CODE);
	});

	test('the statements are printed AFTER the account is named and BEFORE the password is asked', async () => {
		const order: string[] = [];
		const base = scriptedPrompter({
			visible: { [P.v2.user]: 'web_ro' },
			secrets: { [P.v2.password]: PASSWORD },
		});
		const prompter = {
			...base,
			visible: async (label: string, d: string | null) => (
				order.push(`ask ${label}`), base.visible(label, d)
			),
			secret: async (label: string) => (order.push(`ask ${label}`), base.secret(label)),
		};
		await askApiValues(prompter, (line) => order.push(line.trim()), {
			entity: 'i',
			found: '/s',
			databases: { v2: ['web_a'] },
			v2: true,
			v1: null,
		});
		const grant = order.indexOf("GRANT SELECT ON `web\\_a`.* TO 'web_ro'@'localhost';");
		expect(grant).toBeGreaterThan(order.indexOf(`ask ${P.v2.user}`));
		expect(grant).toBeLessThan(order.indexOf(`ask ${P.v2.password}`));
		expect(order.indexOf(ACCOUNT_WHY_LINES[0] as string)).toBeLessThan(
			order.indexOf(`ask ${P.v2.user}`),
		);
	});

	// C6 (Ubuntu 24.04 F1, Debian 13 F1): a named database that did not exist was accepted in
	// silence; only CREATE USER and GRANT were printed, and the first push of API v2 was refused.
	test('MariaDB is asked which named databases exist (never the operator); a missing one gets its CREATE DATABASE', async () => {
		const sockets: string[] = [];
		const run = converse({
			databases: { v2: ['web_a', 'web_b'], v1: 'web_a' },
			existing: (socket) => {
				sockets.push(socket);
				return ['information_schema', 'web_a'];
			},
		});
		await run.typed;
		expect(sockets).toEqual(['/run/mysqld/mysqld.sock']);
		const said = run.said.map((line) => line.trim());
		expect(said).toContain('CREATE DATABASE IF NOT EXISTS `web_b` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
		expect(said.some((line) => line.startsWith('CREATE DATABASE IF NOT EXISTS `web_a`'))).toBe(false);
		expect(said.some((line) => line.startsWith('The database web_a exists in this MariaDB'))).toBe(true);
		expect(
			said.some((line) => line.startsWith('The database web_b does not exist in this MariaDB yet')),
		).toBe(true);
		// the statement comes before the password is asked, with the account's own
		const create = said.indexOf('CREATE DATABASE IF NOT EXISTS `web_b` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;');
		expect(create).toBeLessThan(said.findIndex((line) => line.startsWith('CREATE USER')));
		// nothing new is ASKED
		expect(asked(run.prompter)).toEqual([P.v2.user, P.v2.password, P.v1.webUserCode]);
	});

	test('MariaDB did not answer init, or is reached over the network: every CREATE DATABASE is printed, IF NOT EXISTS', async () => {
		const silent = converse({ databases: { v2: ['web_a'], v1: 'web_a' }, existing: () => null });
		await silent.typed;
		expect(silent.said.map((line) => line.trim())).toContain(
			'CREATE DATABASE IF NOT EXISTS `web_a` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
		);
		expect(silent.said.some((line) => line.includes('init could not ask this MariaDB whether the database web_a exists'))).toBe(true);

		let calls = 0;
		const network = converse(
			{
				found: null,
				v1: null,
				databases: { v2: ['web_a'] },
				existing: () => {
					calls += 1;
					return [];
				},
			},
			{ [P.v2.socket]: NO_SOCKET },
		);
		await network.typed;
		expect(calls).toBe(0); // no local socket: init cannot be MariaDB's administrator there
		expect(network.said.map((line) => line.trim())).toContain(
			'CREATE DATABASE IF NOT EXISTS `web_a` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
		);
	});

	test('every named database exists: no CREATE DATABASE at all, and it is said as a fact', () => {
		const lines = accountStatementLines(
			{ user: 'web_ro', connections: [{ socket: '/s', host: 'localhost' }], databases: ['web_a', 'web_b'] },
			['web_a', 'web_b', 'mysql'],
		);
		expect(lines.some((line) => line.includes('CREATE DATABASE'))).toBe(false);
		expect(lines).toContain('  The databases web_a and web_b exist in this MariaDB (init asked it, not you).');
		expect(lines.at(-1)).toContain('SELECT is the right to read');
	});

	test("no names in the draft: asked once; v1 proposes v2's first", async () => {
		const run = converse({}, { [P.v2.names]: ' web_a , web_b ,' });
		const typed = await run.typed;
		expect(asked(run.prompter)).toEqual([
			P.v2.names,
			P.v1.db,
			P.v2.user,
			P.v2.password,
			P.v1.webUserCode,
		]);
		expect(typed?.v2?.dbNames).toEqual(['web_a', 'web_b']);
		expect(typed?.v1?.db).toBe('web_a');
	});

	// C6 (Ubuntu 24.04, RHEL 10): "Database API v1 reads by default [museo_web]" had one possible answer.
	test('ONE name typed for v2: v1 reads that one — said, never asked', async () => {
		const run = converse({}, { [P.v2.names]: 'museo_web' });
		const typed = await run.typed;
		expect(asked(run.prompter)).toEqual([P.v2.names, P.v2.user, P.v2.password, P.v1.webUserCode]);
		expect(run.said).toContain(onlyDatabaseFact('museo_web'));
		expect(typed?.v1?.db).toBe('museo_web');
		// The draft naming one for v2 and none for v1 is the same fact.
		const draft = converse({ databases: { v2: ['web_a'] } });
		expect((await draft.typed)?.v1?.db).toBe('web_a');
		expect(asked(draft.prompter)).not.toContain(P.v1.db);
	});

	test('the account has a proposed name, <entity>_ro (Enter takes it); an entity outside the account grammar proposes none', async () => {
		expect(proposedAccount('museo')).toBe('museo_ro');
		expect(proposedAccount('a b')).toBeNull();
		expect(proposedAccount('x'.repeat(80))).toBeNull();
		const prompter = scriptedPrompter({
			visible: {},
			secrets: { [P.v2.password]: PASSWORD },
		});
		const typed = await askApiValues(prompter, () => {}, {
			entity: 'museo',
			found: '/s',
			databases: { v2: ['web_a'] },
			v2: true,
			v1: null,
		});
		expect(typed?.v2?.user).toBe('museo_ro');
	});

	test('C7 S3 F6: no name in the draft — the question proposes a NEW name, web_<entity> (Enter takes it), and its Why is true of a work system that publishes nowhere yet', async () => {
		expect(proposedDatabase('museo')).toBe('web_museo');
		expect(proposedDatabase('a b')).toBeNull();
		expect(proposedDatabase('x'.repeat(80))).toBeNull();
		// Enter (nothing scripted for the question): the proposed name is the database both APIs read.
		const prompter = scriptedPrompter({ visible: {}, secrets: { [P.v2.password]: PASSWORD, [P.v1.webUserCode]: CODE } });
		const typed = await askApiValues(prompter, () => {}, { entity: 'museo', found: '/s', databases: null, v2: true, v1: { transport: 'socket' } });
		expect(prompter.asked).toContain(`visible ${P.v2.names}`);
		expect(typed?.v2?.dbNames).toEqual(['web_museo']);
		expect(typed?.v1?.db).toBe('web_museo');
		// A typed answer wins over the proposal.
		expect((await converse({ entity: 'museo' }, { [P.v2.names]: 'web_a' }).typed)?.v2?.dbNames).toEqual(['web_a']);
		// An entity that gives no name proposes none: nothing is taken on Enter, and nothing is kept.
		const none = scriptedPrompter({ visible: {}, secrets: { [P.v2.password]: PASSWORD } });
		expect(await askApiValues(none, () => {}, { entity: 'a b', found: '/s', databases: null, v2: true, v1: null })).toBeNull();
		expect(none.asked).toEqual([`visible ${P.v2.names}`]);
		// The Why no longer sends the operator to publication targets that may not exist.
		const why = API_QUESTIONS.v2.names.why;
		expect(why).toContain('A work system that publishes nowhere yet has none, and the name is a new one');
		expect(why).toContain('press Enter to take the proposed name');
		expect(why).toContain('created empty');
		expect(why).not.toContain('They are the MariaDB databases the work system publishes to');
	});

	test(`no socket found, or "${NO_SOCKET}" typed: host and port are asked; v1 on its socket is then asked its own`, async () => {
		const run = converse({ found: null, databases: { v2: ['a'], v1: 'a' } });
		const typed = await run.typed;
		expect(asked(run.prompter).slice(0, 4)).toEqual([
			P.v2.socket,
			P.v2.host,
			P.v2.port,
			P.v1.socket,
		]);
		expect(typed?.v2).toMatchObject({ socket: null, host: '127.0.0.1', port: '3306' });
		expect(typed?.v1).toMatchObject({
			socket: '/run/mysqld/mysqld.sock',
			host: 'localhost',
			port: null,
		});
		const none = converse(
			{ found: null, databases: { v2: ['a'] }, v1: null },
			{ [P.v2.socket]: NO_SOCKET, [P.v2.host]: 'db.internal' },
		);
		expect((await none.typed)?.v2).toMatchObject({
			socket: null,
			host: 'db.internal',
			port: '3306',
		});
		// A MariaDB on another machine: the account at any host, and init says why.
		expect(none.said.map((line) => line.trim())).toContain(
			"GRANT SELECT ON `a`.* TO 'web_ro'@'%';",
		);
		expect(none.said.join('\n')).toContain("'%' (any host): MariaDB is on another machine");
	});

	test("v1 over TCP beside v2 on TCP follows v2's host and port without asking", async () => {
		const run = converse(
			{ found: null, v1: { transport: 'tcp' }, databases: { v2: ['a'], v1: 'a' } },
			{ [P.v2.host]: 'db.internal', [P.v2.port]: '3307' },
		);
		const typed = await run.typed;
		expect(asked(run.prompter)).not.toContain(P.v1.host);
		expect(typed?.v1).toMatchObject({ socket: null, host: 'db.internal', port: '3307' });
	});

	test('never ask what the machine knows: a socket found is SAID, not asked — and asked again only when the operator decided v1 over TCP', async () => {
		const known = converse({ databases: { v2: ['a'], v1: 'a' } });
		const typed = await known.typed;
		expect(asked(known.prompter)).not.toContain(P.v2.socket);
		expect(asked(known.prompter)).not.toContain(P.v1.socket);
		expect(known.said).toContain(foundSocketFact('v2', '/run/mysqld/mysqld.sock'));
		expect(typed?.v2).toMatchObject({ socket: '/run/mysqld/mysqld.sock', host: 'localhost' });
		expect(known.said.join('\n')).not.toContain(`Why this is asked: ${API_QUESTIONS.v2.socket.why}`);
		// v2 alone, a socket found: nothing about where MariaDB is is asked.
		const alone = converse({ databases: { v2: ['a'] }, v1: null });
		expect((await alone.typed)?.v2?.socket).toBe('/run/mysqld/mysqld.sock');
		expect(asked(alone.prompter)).toEqual([P.v2.user, P.v2.password]);
		// The operator said v1 goes over the network: the found socket is contradicted, so v2 is asked (proposing it).
		const contradicted = converse(
			{ v1: { transport: 'tcp' }, databases: { v2: ['a'], v1: 'a' } },
			{ [P.v2.socket]: NO_SOCKET, [P.v2.host]: 'db.internal' },
		);
		const typedTcp = await contradicted.typed;
		expect(asked(contradicted.prompter).slice(0, 3)).toEqual([P.v2.socket, P.v2.host, P.v2.port]);
		expect(contradicted.prompter.asked[0]).toBe(`visible ${P.v2.socket}`);
		expect(typedTcp?.v1).toMatchObject({ socket: null, host: 'db.internal' });
	});

	test('v1 on ANOTHER MariaDB than v2: only then is its account asked; a different one gets its own password', async () => {
		const run = converse(
			{ v1: { transport: 'tcp' }, databases: { v2: ['a'], v1: 'b' } },
			{
				[P.v2.socket]: '/run/mysqld/mysqld.sock',
				[P.v1.host]: 'db.internal',
				[P.v1.port]: '3306',
				[P.v1.user]: 'web_v1',
			},
			{ [P.v1.password]: 'another-password-9' },
		);
		const typed = await run.typed;
		expect(asked(run.prompter)).toContain(P.v1.user);
		expect(asked(run.prompter)).toContain(P.v1.password);
		expect(typed?.v1).toMatchObject({ user: 'web_v1', password: 'another-password-9', db: 'b' });
		expect(typed?.v2).toMatchObject({ user: 'web_ro', password: PASSWORD });
	});

	test('v1 alone (v2.env already there): the account is asked in the general words, once', async () => {
		const run = converse({ v2: false, databases: { v1: 'web_a' } });
		const typed = await run.typed;
		expect(asked(run.prompter)).toEqual([P.v2.user, P.v2.password, P.v1.webUserCode]);
		expect(run.said).toContain(foundSocketFact('v1', '/run/mysqld/mysqld.sock'));
		expect(typed?.v2).toBeUndefined();
		expect(typed?.v1).toMatchObject({
			user: 'web_ro',
			password: PASSWORD,
			db: 'web_a',
			socket: '/run/mysqld/mysqld.sock',
		});
	});

	test('an aborted prompt ends it with nothing; a value outside its grammar is refused by field, before any password is asked', async () => {
		expect(
			await converse(
				{ databases: { v2: ['a'], v1: 'a' } },
				{},
				{ [P.v2.password]: undefined as unknown as string },
			).typed,
		).toBeNull();
		const bad = converse({ databases: { v2: ['a'], v1: 'a' } }, { [P.v2.user]: "web'ro" });
		await expect(bad.typed).rejects.toBeInstanceOf(ApiConfigRefused);
		expect(bad.prompter.asked.some((line) => line.startsWith('secret '))).toBe(false);
		const badName = converse({}, { [P.v2.names]: 'web a' });
		await expect(badName.typed).rejects.toThrow('DB_NAMES[0]');
	});

	test("every question asked was explained first, with the table's own why", async () => {
		const run = converse(
			{ found: null },
			{ [P.v2.names]: 'a', [P.v1.user]: 'other' },
			{ [P.v1.password]: PASSWORD },
		);
		await run.typed;
		const table = new Map(allApiQuestions().map((row) => [row.label, row.why]));
		expect(asked(run.prompter).length).toBeGreaterThanOrEqual(9);
		for (const label of asked(run.prompter))
			expect(run.said, label).toContain(`Why this is asked: ${table.get(label)}`);
		expect(API_QUESTIONS.v1.webUserCode.why).toContain('It is not a database password');
	});
});

/* ── what init remembers of a draft ────────────────────────────────────────────────── */

describe('draft_kept: the draft-only blocks, remembered in the journal (root only)', () => {
	const WORK = {
		checkout: '/opt/dedalo/master_dedalo',
		user: 'dedalo',
		bun: '/opt/dedalo/.bun/bin/bun',
		private_dir: '/opt/dedalo/private',
	};
	const DATABASES = { v2: ['web_a', 'web_b'], v1: 'web_a' };
	const record = (
		detail: Record<string, unknown>,
		over: Partial<JournalRecord> = {},
	): JournalRecord => ({
		v: 1,
		seq: 1,
		at: '2026-11-29T00:00:00.000Z',
		run: '0'.repeat(16),
		item: DRAFT_KEPT_ITEM,
		phase: 'done',
		detail,
		...over,
	});

	test('the round trip: what a draft carries is what a later run reads; the detail is journalable', () => {
		const kept = keptOf({ work: WORK, databases: DATABASES });
		const detail = keptDetail(kept);
		assertDetail(DRAFT_KEPT_ITEM, detail);
		expect(lastKept([record(detail)])).toEqual(kept);
		expect(
			lastKept([record(keptDetail(keptOf({ work: { ...WORK, private_dir: undefined } as never })))])
				.work,
		).toEqual({ checkout: WORK.checkout, user: WORK.user, bun: WORK.bun });
		expect(keptOf({})).toEqual({});
		expect(lastKept([])).toEqual({});
	});

	test('the LAST record wins; an empty one forgets; other items and phases are not read', () => {
		const first = record(keptDetail({ work: WORK }));
		expect(lastKept([first, record({}, { seq: 2 })])).toEqual({});
		expect(lastKept([first, record(keptDetail({ databases: DATABASES }), { seq: 2 })])).toEqual({
			databases: DATABASES,
		});
		expect(lastKept([record(keptDetail({ work: WORK }), { item: 'pair.engine' })])).toEqual({});
		expect(lastKept([record(keptDetail({ work: WORK }), { phase: 'failed' })])).toEqual({});
	});

	test("a record is re-judged by the draft's own grammars, never trusted because root wrote it", () => {
		expect(lastKept([record({ ...keptDetail({ work: WORK }), workUser: 'Root User' })])).toEqual(
			{},
		);
		expect(
			lastKept([record({ ...keptDetail({ work: WORK }), workBun: '/opt/../bin/sh' })]),
		).toEqual({});
		expect(lastKept([record({ ...keptDetail({ work: WORK }), workCheckout: 7 })])).toEqual({});
		expect(lastKept([record({ databasesV2: ['web a'] })])).toEqual({});
		expect(lastKept([record({ ...keptDetail({ work: WORK }), databasesV2: ['a', 'a'] })])).toEqual({
			work: WORK,
		});
	});

	test('sameKept: a draft that changes nothing writes no second record', () => {
		expect(
			sameKept(
				{ work: WORK, databases: DATABASES },
				{ databases: { v1: 'web_a', v2: ['web_a', 'web_b'] }, work: { ...WORK } },
			),
		).toBe(true);
		expect(sameKept({ work: WORK }, { work: { ...WORK, bun: '/x/bun' } })).toBe(false);
		expect(
			sameKept({ databases: DATABASES }, { databases: { v2: ['web_b', 'web_a'], v1: 'web_a' } }),
		).toBe(false);
		expect(sameKept({}, {})).toBe(true);
		expect(sameKept({}, { work: WORK })).toBe(false);
	});

	test('withKept: the declaration as a draft gets the blocks — `work` never beside a TLS listener', () => {
		const kept = { work: WORK, databases: DATABASES };
		expect(withKept({ listen: { kind: 'unix' as const } }, kept)).toEqual({
			listen: { kind: 'unix' },
			...kept,
		});
		expect(
			withKept<{ listen: { kind: 'tls'; host: string; port: number } }>(
				{ listen: { kind: 'tls', host: '10.0.0.2', port: 8471 } },
				kept,
			) as unknown,
		).toEqual({ listen: { kind: 'tls', host: '10.0.0.2', port: 8471 }, databases: DATABASES });
		expect(withKept({}, {})).toEqual({});
		const own = { work: { ...WORK, user: 'other' } };
		expect(withKept(own, kept).work).toBe(own.work);
	});
});

/* ── a terminal driven by a program (the install drill) ─────────────────────────────── */

describe('no explanatory line can be taken for a prompt', () => {
	// scripts/publication_host_init_drill.ts answers whatever ends like a prompt: a line holding
	// `password` and then a colon would be answered with the database password before it is asked.
	const DRILL_PASSWORD = /(database )?password[^\n]*:\s*$/i;
	const DRILL_CODE = /API_WEB_USER_CODE[^\n]*:\s*$/;
	test("no why, intro, account or statement line — nor any prefix of one — ends like the drill's password or code prompt", () => {
		const lines = [
			...allApiQuestions().map((row) => `Why this is asked: ${row.why}`),
			...ACCOUNT_WHY_LINES,
			...databaseIntroLines({ v2: ['web_a'], v1: 'web_a', apis: ['v2', 'v1'] }),
			...accountStatementLines({
				user: 'web_ro',
				connections: [
					{ socket: '/s', host: 'localhost' },
					{ socket: null, host: 'db.internal' },
				],
				databases: ['web_a'],
			}),
			...[null, ['web_a'], []].flatMap((existing) =>
				accountStatementLines(
					{ user: 'web_ro', connections: [{ socket: '/s', host: 'localhost' }], databases: ['web_a', 'web_b'] },
					existing,
				),
			),
		];
		for (const line of lines) {
			// every prefix: a terminal may deliver a line in pieces
			for (let end = 1; end <= line.length; end += 1) {
				const piece = line.slice(0, end);
				expect(DRILL_PASSWORD.test(piece), piece).toBe(false);
				expect(DRILL_CODE.test(piece), piece).toBe(false);
			}
		}
		// …while the real prompts still do (tty.ts: `<label> (hidden): `, `<label> again: `).
		expect(DRILL_PASSWORD.test(`${P.v2.password} (hidden): `)).toBe(true);
		expect(DRILL_PASSWORD.test(`${P.v1.password} again: `)).toBe(true);
		expect(DRILL_CODE.test(`${P.v1.webUserCode} (hidden): `)).toBe(true);
		expect(DRILL_PASSWORD.test(`${P.v1.webUserCode} (hidden): `)).toBe(false);
	});
});
