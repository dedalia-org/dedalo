/**
 * answers_pending.ts — the answers of a run that did not converge (owner decision 2026-11-30): the
 * file's grammar, the fingerprint, what is kept and what is dropped. The run's own legs (a failed
 * run, then its re-run) are in init_run.test.ts ("a run that did not converge keeps …").
 */
import { describe, expect, test } from 'bun:test';
import type { PendingAnswers } from '../src/provision/init/answers_pending';
import {
	allConfirmed,
	byInstant,
	confirmedAskedCounts,
	confirmedAt,
	confirmedNow,
	forgetPending,
	keptDecision,
	keptPrompter,
	keptValue,
	newCollector,
	parsePending,
	pendingIdentity,
	pendingOf,
	pendingPath,
	pendingRunTimes,
	planFingerprint,
	readPending,
	runsPhrase,
	timeList,
	VALUE_LABELS,
	writePending,
} from '../src/provision/init/answers_pending';
import { API_QUESTIONS } from '../src/provision/init/api_questions';
import { scriptedPrompter } from '../src/provision/init/tty';
import type { InitAction, Item, ItemOption } from '../src/provision/init/types';

const AT = '2026-11-30T10:00:00.000Z';
const LATER = '2026-11-30T11:00:00.000Z';
const ID = pendingIdentity('test', 'example.org');

function decision(overrides: Partial<Item> = {}): Item {
	return {
		id: 'web.vhost.0123abcd',
		list: 'decision',
		area: 'web',
		title: 'add two lines to the vhost',
		facts: ['the vhost is /etc/apache2/sites-enabled/example.org.conf'],
		commands: ['IncludeOptional /etc/x.conf'],
		why: 'the site serves the APIs only then',
		options: [
			{
				id: 'act',
				label: 'Add the two lines',
				resolves: 'act',
				effect: 'init adds them',
				confirm: 'typed',
			},
			{ id: 'manual', label: "I'll do it by hand", resolves: 'manual', effect: 'you add them' },
		],
		defaultOption: 'act',
		after: [],
		blocking: true,
		optional: false,
		operatorFile: true,
		hostWide: false,
		...overrides,
	} as Item;
}

const empty = (): PendingAnswers => ({
	v: 1,
	identity: ID,
	decisions: [],
	values: [],
	confirmed: [],
});

describe('the fingerprint: the planned change, not the words about the host', () => {
	test('another command, another option, another action, another diff: another fingerprint; another fact: the same', () => {
		const base = planFingerprint(decision());
		expect(planFingerprint(decision({ facts: ['said otherwise'] }))).toBe(base);
		expect(planFingerprint(decision({ commands: ['IncludeOptional /etc/y.conf'] }))).not.toBe(base);
		expect(planFingerprint(decision({ title: 'another title' }))).not.toBe(base);
		expect(planFingerprint(decision({ diff: { path: '/x', unified: '+a' } }))).not.toBe(base);
		expect(
			planFingerprint(
				decision({ action: { kind: 'mkdir', path: '/x', uid: 0, gid: 0, mode: 0o755 } }),
			),
		).not.toBe(base);
		const options = decision().options ?? [];
		expect(
			planFingerprint(
				decision({
					options: [
						{ ...(options[0] as ItemOption), effect: 'init adds three' },
						options[1] as ItemOption,
					],
				}),
			),
		).not.toBe(base);
	});

	// review3 S2 #2: what an OPTION does is the planned change too. An existing MariaDB account's
	// keep/reset carries its grant hosts only here (in the facts too, which are left out by design):
	// another host part, the same title, options and commands, must be another fingerprint.
	test("only what an option does changes (its action's hosts, its commands): another fingerprint", () => {
		const account = (hosts: readonly string[]) => ({
			kind: 'mariadb_account' as const,
			socket: '/run/mysqld/mysqld.sock',
			account: 'reset' as const,
			user: 'museo_api',
			hosts,
		});
		const withOptions = (
			optionActions: Record<string, InitAction> | undefined,
			optionCommands: Record<string, readonly string[]> | undefined,
		) => planFingerprint({ ...decision(), optionActions, optionCommands });
		const commands = { act: ['IncludeOptional /etc/x.conf'] };
		const base = withOptions({ act: account(['%']) }, commands);
		expect(withOptions({ act: account(['%']) }, commands)).toBe(base);
		expect(withOptions({ act: account(['%', '10.0.0.%']) }, commands)).not.toBe(base);
		expect(withOptions({ act: account(['%']) }, { act: ['IncludeOptional /etc/y.conf'] })).not.toBe(
			base,
		);
	});

	test('the identity is the instance and the domain', () => {
		expect(pendingIdentity('test', 'example.org')).toBe(ID);
		expect(pendingIdentity('test', 'other.org')).not.toBe(ID);
		expect(pendingIdentity('other', 'example.org')).not.toBe(ID);
		expect(pendingIdentity('test', null)).not.toBe(ID);
	});
});

describe('the file: read back under its grammar, never trusted because root wrote it', () => {
	const good = (): PendingAnswers => ({
		v: 1,
		identity: ID,
		decisions: [{ id: 'web.vhost.0123abcd', option: 'act', sha: 'a'.repeat(64), at: AT }],
		values: [{ label: API_QUESTIONS.v2.names.label, enter: 'web_x', value: 'museo_web', at: AT }],
		confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: AT, asked: 2 }],
	});

	test('what init writes, it reads', () => {
		expect(parsePending(JSON.stringify(good()))).toEqual(good());
	});

	test('a row outside the grammar fails the whole file: a secret label, a control character, a bad sha, a bad time, another version', () => {
		const bad: unknown[] = [
			{
				...good(),
				values: [{ label: API_QUESTIONS.v2.password.label, enter: null, value: 'x', at: AT }],
			},
			{
				...good(),
				values: [{ label: API_QUESTIONS.v1.webUserCode.label, enter: null, value: 'x', at: AT }],
			},
			{
				...good(),
				values: [{ label: API_QUESTIONS.v2.names.label, enter: null, value: 'a\nb', at: AT }],
			},
			{
				...good(),
				values: [{ label: API_QUESTIONS.v2.names.label, enter: 3, value: 'a', at: AT }],
			},
			{ ...good(), decisions: [{ id: 'web.vhost', option: 'act', sha: 'zz', at: AT }] },
			{ ...good(), decisions: [{ id: 'Web Vhost', option: 'act', sha: 'a'.repeat(64), at: AT }] },
			{ ...good(), decisions: ['x'] },
			{
				...good(),
				confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: 'yesterday', asked: 2 }],
			},
			{ ...good(), confirmed: [null] },
			// C11 S4 F3: a confirmation says how many changes its question named — a whole count, one at least
			{ ...good(), confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: AT }] },
			{ ...good(), confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: AT, asked: 0 }] },
			{ ...good(), confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: AT, asked: '20' }] },
			{ ...good(), confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at: AT, asked: 2.5 }] },
			{ ...good(), confirmed: {} },
			{ ...good(), v: 2 },
			{ ...good(), identity: 'x' },
			[],
		];
		for (const value of bad)
			expect(parsePending(JSON.stringify(value)), JSON.stringify(value)).toBeNull();
		expect(parsePending('{not json')).toBeNull();
	});

	// Review4 #6/#8: what `--abort` says it forgot is these times — each run once, oldest first.
	test('pendingRunTimes: each run once, oldest first; none for an empty file; null for one init did not write', () => {
		const EARLY = '2026-11-29T09:00:00.000Z';
		const NOON = '2026-11-30T12:00:00.000Z';
		const two: PendingAnswers = {
			...good(),
			decisions: [
				{ id: 'web.vhost.0123abcd', option: 'act', sha: 'a'.repeat(64), at: LATER },
				{ id: 'web.vhost.4567abcd', option: 'act', sha: 'a'.repeat(64), at: NOON },
			],
			values: [{ label: API_QUESTIONS.v2.names.label, enter: null, value: 'museo_web', at: AT }],
			confirmed: [
				{ id: 'bun.install', sha: 'b'.repeat(64), at: LATER, asked: 2 },
				{ id: 'bun.shared', sha: 'b'.repeat(64), at: EARLY, asked: 2 },
				{ id: 'bun.other', sha: 'b'.repeat(64), at: AT, asked: 2 },
			],
		};
		expect(pendingRunTimes(JSON.stringify(two))).toEqual([EARLY, AT, LATER, NOON]);
		expect(pendingRunTimes(JSON.stringify(good()))).toEqual([AT]);
		expect(
			pendingRunTimes(JSON.stringify({ ...good(), decisions: [], values: [], confirmed: [] })),
		).toEqual([]);
		expect(pendingRunTimes('{not json')).toBeNull();
		expect(pendingRunTimes(JSON.stringify({ ...good(), v: 2 }))).toBeNull();
	});

	// Review5 #1: init writes a time ONE way (toISOString); another spelling of it is not init's file.
	test('a time is read back only as init writes it: milliseconds, three digits', () => {
		const spelled = (at: string) =>
			parsePending(
				JSON.stringify({
					...good(),
					confirmed: [{ id: 'bun.install', sha: 'b'.repeat(64), at, asked: 2 }],
				}),
			);
		expect(spelled('2026-11-30T10:00:00.000Z')).not.toBeNull();
		for (const other of [
			'2026-11-30T10:00:00Z',
			'2026-11-30T10:00:00.5Z',
			'2026-11-30T10:00:00.50Z',
			'2026-11-30T10:00:00.0000Z',
		])
			expect(spelled(other), other).toBeNull();
	});

	// Review5 #1: every reader of the times orders them the same way — by the instant, each once.
	test('byInstant: each instant once (its first spelling), oldest first by the instant, never by the text', () => {
		expect(
			byInstant([
				'2026-11-30T10:00:00.500Z',
				'2026-11-30T10:00:00Z', // earlier, though it sorts AFTER '….500Z' as text
				'2026-11-30T10:00:00.000Z', // the same instant as the line above: not twice
				'2026-11-29T23:00:00.000Z',
			]),
		).toEqual(['2026-11-29T23:00:00.000Z', '2026-11-30T10:00:00Z', '2026-11-30T10:00:00.500Z']);
		expect(byInstant([])).toEqual([]);
	});

	test("read: absent says nothing; not init's, or another site's, is not used and said; ours is used and said", () => {
		const files = new Map<string, string>();
		const io = { readRootFile: (path: string) => files.get(path) ?? null };
		expect(readPending(io, '/state', ID)).toEqual({ answers: null, said: null });
		files.set(pendingPath('/state'), 'garbage');
		expect(readPending(io, '/state', ID).answers).toBeNull();
		expect(readPending(io, '/state', ID).said).toContain('is not as init writes it');
		files.set(pendingPath('/state'), JSON.stringify(good()));
		expect(readPending(io, '/state', pendingIdentity('test', 'other.org'))).toEqual({
			answers: null,
			said: expect.stringContaining('another site'),
		});
		expect(readPending(io, '/state', ID)).toEqual({
			answers: good(),
			said: expect.stringContaining('--abort'),
		});
	});

	test('written whole at the mode it is given; forgotten by the sha just read, only when it is there', () => {
		const calls: string[] = [];
		writePending(
			{
				writeBytesAtomic: (path, bytes, mode, uid, gid) =>
					void calls.push(
						`write ${path} ${mode.toString(8)} ${uid}:${gid} ${new TextDecoder().decode(bytes).trim()}`,
					),
			},
			'/state',
			good(),
			{ uid: 0, gid: 0, mode: 0o600 },
		);
		expect(calls).toEqual([`write /state/answers_pending.json 600 0:0 ${JSON.stringify(good())}`]);
		const removed: string[] = [];
		const door = (sha: string | null) => ({
			readSha: () => sha,
			removeOperatorFile: (path: string, digest: string) => void removed.push(`${path} ${digest}`),
		});
		expect(forgetPending(door(null), '/state')).toBe(false);
		expect(forgetPending(door('c'.repeat(64)), '/state')).toBe(true);
		expect(removed).toEqual([`/state/answers_pending.json ${'c'.repeat(64)}`]);
	});
});

describe('using them', () => {
	test('a decision is answered only when it is exactly the one answered, with an option still offered that makes init act', () => {
		const item = decision();
		const kept = (option: string, sha = planFingerprint(item)): PendingAnswers => ({
			...empty(),
			decisions: [{ id: item.id, option, sha, at: AT }],
		});
		expect(keptDecision(kept('act'), item)?.option).toBe('act');
		expect(keptDecision(kept('act', 'f'.repeat(64)), item)).toBeNull();
		expect(keptDecision(kept('manual'), item)).toBeNull();
		expect(keptDecision(kept('gone'), item)).toBeNull();
		expect(keptDecision(null, item)).toBeNull();
	});

	test('a value only for a visible question, offered with the same default', () => {
		const label = API_QUESTIONS.v2.names.label;
		const answers: PendingAnswers = {
			...empty(),
			values: [{ label, enter: 'web_x', value: 'museo_web', at: AT }],
		};
		expect(keptValue(answers, label, 'web_x')?.value).toBe('museo_web');
		expect(keptValue(answers, label, 'web_y')).toBeNull();
		// Even were a secret's row in memory (the file's grammar never reads one back): never answered from it.
		const forged: PendingAnswers = {
			...empty(),
			values: [{ label: API_QUESTIONS.v2.password.label, enter: null, value: 'pw', at: AT }],
		};
		expect(keptValue(forged, API_QUESTIONS.v2.password.label, null)).toBeNull();
		for (const secret of [
			API_QUESTIONS.v2.password,
			API_QUESTIONS.v2.existingPassword,
			API_QUESTIONS.v1.password,
			API_QUESTIONS.v1.webUserCode,
		])
			expect(VALUE_LABELS.has(secret.label)).toBe(false);
	});

	test('"Apply these N changes?" is taken only when EVERY change was confirmed, unchanged; its time is the latest', () => {
		const a = decision({ id: 'a.one', list: 'change', options: undefined });
		const b = decision({ id: 'b.two', list: 'change', options: undefined });
		const answers: PendingAnswers = {
			...empty(),
			confirmed: [
				{ id: 'a.one', sha: planFingerprint(a), at: AT, asked: 2 },
				{ id: 'b.two', sha: planFingerprint(b), at: LATER, asked: 2 },
			],
		};
		expect(allConfirmed(answers, [a, b])).toBe(true);
		expect(confirmedAt(answers, [a, b])).toBe(LATER);
		expect(confirmedAt(answers, [a])).toBe(AT);
		expect(confirmedAt(null, [a])).toBe('');
		// Review5 #1: the latest by the instant, not by the text ('…:00Z' sorts after '….500Z').
		const spelled: PendingAnswers = {
			...empty(),
			confirmed: [
				{ id: 'a.one', sha: planFingerprint(a), at: '2026-11-30T10:00:00.500Z', asked: 2 },
				{ id: 'b.two', sha: planFingerprint(b), at: '2026-11-30T10:00:00Z', asked: 2 },
			],
		};
		expect(confirmedAt(spelled, [a, b])).toBe('2026-11-30T10:00:00.500Z');
		expect(
			allConfirmed(answers, [a, decision({ id: 'c.new', list: 'change', options: undefined })]),
		).toBe(false);
		expect(allConfirmed(answers, [a, { ...b, commands: ['another'] }])).toBe(false);
		expect(allConfirmed(answers, [])).toBe(false);
		expect(allConfirmed(null, [a])).toBe(false);
	});

	test('the prompter: kept answers said and collected; others asked; a stale one dropped; a secret passes through and is never collected', async () => {
		const item = decision();
		const label = API_QUESTIONS.v2.names.label;
		const answers: PendingAnswers = {
			...empty(),
			decisions: [
				{ id: item.id, option: 'act', sha: planFingerprint(item), at: AT },
				{ id: 'stale.one', option: 'act', sha: 'f'.repeat(64), at: AT },
			],
			values: [
				{ label, enter: 'web_x', value: 'museo_web', at: AT },
				{ label: API_QUESTIONS.v1.db.label, enter: 'old', value: 'x', at: AT },
			],
		};
		const inner = scriptedPrompter({
			confirm: true,
			choices: { 'stale.one': 'manual' },
			visible: { [API_QUESTIONS.v1.db.label]: 'new_db' },
			secrets: { [API_QUESTIONS.v2.password.label]: 'pw-secret' },
		});
		const said: string[] = [];
		const collector = newCollector();
		const prompter = keptPrompter(
			inner,
			answers,
			collector,
			(line) => said.push(line),
			() => LATER,
		);
		expect(await prompter.choose(item)).toBe('act');
		expect(await prompter.choose(decision({ id: 'stale.one' }))).toBe('manual');
		expect(await prompter.visible(label, 'web_x')).toBe('museo_web');
		expect(await prompter.visible(API_QUESTIONS.v1.db.label, 'web_x')).toBe('new_db');
		expect(await prompter.secret(API_QUESTIONS.v2.password.label)).toBe('pw-secret');
		expect(await prompter.confirm('Apply these 1 changes?')).toBe(true);
		prompter.showOnce(['x']);
		expect(prompter.interactive).toBe(true);
		expect(inner.asked).toEqual([
			'choose stale.one',
			`visible ${API_QUESTIONS.v1.db.label}`,
			`secret ${API_QUESTIONS.v2.password.label}`,
			'confirm Apply these 1 changes?',
		]);
		expect(inner.shown).toEqual(['x']);
		expect(said).toEqual([
			`kept from the run of ${AT}: add two lines to the vhost: Add the two lines`,
			`kept from the run of ${AT}: ${label}: museo_web`,
		]);
		expect([...collector.decisions.keys()]).toEqual([item.id]);
		expect([...collector.values.keys()]).toEqual([label, API_QUESTIONS.v1.db.label]);
		expect(collector.dropped).toEqual(new Set(['stale.one', API_QUESTIONS.v1.db.label]));
		const next = pendingOf(ID, answers, collector);
		// The stale decision answered `manual` now is NOT kept (dropped, and manual is never kept); the kept one keeps its time.
		expect(next.decisions).toEqual([
			{ id: item.id, option: 'act', sha: planFingerprint(item), at: AT },
		]);
		expect(next.values).toEqual([
			{ label, enter: 'web_x', value: 'museo_web', at: AT },
			{ label: API_QUESTIONS.v1.db.label, enter: 'web_x', value: 'new_db', at: LATER },
		]);
		expect(JSON.stringify(next)).not.toContain('pw-secret');
	});

	test('confirmedNow keeps the time a change was first confirmed; what this run did not meet is kept', () => {
		const a = decision({ id: 'a.one', list: 'change', options: undefined });
		const b = decision({ id: 'b.two', list: 'change', options: undefined });
		const answers: PendingAnswers = {
			...empty(),
			confirmed: [
				{ id: 'a.one', sha: planFingerprint(a), at: AT, asked: 2 },
				{ id: 'z.done', sha: 'e'.repeat(64), at: AT, asked: 2 },
			],
		};
		const collector = newCollector();
		confirmedNow(collector, answers, [a, b], LATER);
		expect(pendingOf(ID, answers, collector).confirmed).toEqual([
			{ id: 'a.one', sha: planFingerprint(a), at: AT, asked: 2 },
			{ id: 'z.done', sha: 'e'.repeat(64), at: AT, asked: 2 },
			{ id: 'b.two', sha: planFingerprint(b), at: LATER, asked: 2 },
		]);
		// the question asked now named 3: the row asked now says 3, the one taken as confirmed keeps its own
		const three = newCollector();
		confirmedNow(
			three,
			answers,
			[a, b, decision({ id: 'c.three', list: 'change', options: undefined })],
			LATER,
		);
		expect([...three.confirmed.values()].map((row) => [row.id, row.asked])).toEqual([
			['a.one', 2],
			['b.two', 3],
			['c.three', 3],
		]);
		expect(pendingOf(ID, null, newCollector())).toEqual(empty());
	});

	// beta9 review of 8baab869cf #3/#8: the counts the kept "Apply …?" line quotes — one per distinct
	// question that confirmed a change still to do (its sha current), ascending; none without answers.
	test('confirmedAskedCounts: distinct, ascending, only rows of the changes still to do as they are now', () => {
		const [a, b, c] = ['a.one', 'b.two', 'c.three'].map((id) =>
			decision({ id, list: 'change', options: undefined }),
		) as [Item, Item, Item];
		const answers: PendingAnswers = {
			...empty(),
			confirmed: [
				{ id: 'a.one', sha: planFingerprint(a), at: AT, asked: 20 },
				{ id: 'b.two', sha: planFingerprint(b), at: LATER, asked: 7 },
				{ id: 'c.three', sha: planFingerprint(c), at: AT, asked: 20 },
				// stale: its change is not as it was confirmed — never quoted
				{ id: 'c.three', sha: 'e'.repeat(64), at: AT, asked: 5 },
				// not a change still to do
				{ id: 'z.done', sha: 'e'.repeat(64), at: AT, asked: 3 },
			],
		};
		expect(confirmedAskedCounts(answers, [a, b, c])).toEqual([7, 20]);
		expect(confirmedAskedCounts(answers, [c, a])).toEqual([20]);
		expect(confirmedAskedCounts(answers, [b])).toEqual([7]);
		expect(confirmedAskedCounts(null, [a, b])).toEqual([]);
		expect(confirmedAskedCounts(answers, [])).toEqual([]);
		// ascending by value, not text (100 after 20)
		const wide: PendingAnswers = {
			...empty(),
			confirmed: [
				{ id: 'a.one', sha: planFingerprint(a), at: AT, asked: 100 },
				{ id: 'b.two', sha: planFingerprint(b), at: AT, asked: 20 },
			],
		};
		expect(confirmedAskedCounts(wide, [a, b])).toEqual([20, 100]);
	});
});

// C10: the runs said as a list — one run 'the run of X', two 'X and Y', three 'X, Y and Z' (the one
// join; install.sh's awk is held to it through tests/support/kept_answers_words.ts).
describe('runsPhrase / timeList', () => {
	test('one, two and three runs, each instant once, oldest first', () => {
		const [a, b, c] = [
			'2026-11-29T09:00:00.000Z',
			'2026-11-30T12:00:00.000Z',
			'2026-12-01T08:00:00.000Z',
		];
		expect(timeList([])).toBe('');
		expect(runsPhrase([a, a])).toBe(`the run of ${a}`);
		expect(runsPhrase([b, a, b])).toBe(`the runs of ${a} and ${b}`);
		expect(runsPhrase([c, a, b])).toBe(`the runs of ${a}, ${b} and ${c}`);
	});
});
