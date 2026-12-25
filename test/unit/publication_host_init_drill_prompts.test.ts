/**
 * THE INIT DRILL ANSWERS THE PROMPTS INIT REALLY PRINTS — the drill's prompt rules
 * (scripts/publication_host_init_drill.ts PROMPTS: "the only place the drill knows how init
 * asks") against the questions init types for the API configuration
 * (publication/host_agent/src/provision/init/api_questions.ts).
 *
 * WHY (2026-11-29): the questions were reworded (owner decision 2026-11-28: database NAMES in the
 * draft, a read-only account of the APIs' own asked once for both APIs). The drill script matched
 * the old labels by regex; a label it no longer knows makes the drill hang on a real VM, minutes
 * into a run, and nothing on a developer machine says so. This gate renders each question exactly
 * as init/tty.ts prints it and requires the drill to have an answer for it — the right KIND of
 * answer (the password for a password, the access code for the code, a name where no default is
 * offered, the offered default otherwise).
 *
 * AND THE DRILL JUDGES INIT'S LAST SCREEN (clarity plan P4, 2026-11-29): lastScreenProblems reads the
 * screen init/final_screen.ts really prints — rendered here from that module for one drafted host —
 * and passes it only when, before First use, API v2 says it is not installed yet (nothing fetched)
 * and, after it, every fetched address is [ok]. Every other shape is a red drill.
 */
import { describe, expect, test } from 'bun:test';
import type { PublicProbeRequest } from '../../publication/host_agent/src/provision/exec_contract.ts';
import {
	API_QUESTIONS,
	allApiQuestions,
} from '../../publication/host_agent/src/provision/init/api_questions.ts';
import {
	buildFinalScreen,
	finalScreenLines,
} from '../../publication/host_agent/src/provision/init/final_screen.ts';
import { uninstallQuestion } from '../../publication/host_agent/src/provision/uninstall.ts';
import {
	LONG_INSTANCE,
	lastScreenProblems,
	PROMPTS,
} from '../../scripts/publication_host_init_drill.ts';
import { deriveDraft, proposeDraft } from '../../src/core/publication_host/drafts.ts';

const SECRETS = { dbPassword: 'DRILL-DB-PASSWORD', apiWebUserCode: 'DRILL-WEB-CODE' };

/** What the drill types for a terminal buffer ending in `tail` (first matching rule), or undefined. */
function drillAnswer(tail: string): { rule: string; typed: string | null } | undefined {
	for (const rule of PROMPTS) {
		const match = tail.match(rule.pattern);
		if (match !== null) return { rule: rule.name, typed: rule.answer(match, SECRETS) };
	}
	return undefined;
}

/** init/tty.ts: `<label>[ [default]]: ` for a visible value; `<label> (hidden): ` then `<label> again: `. */
const visible = (label: string, defaultValue: string | null): string =>
	`${label}${defaultValue === null ? '' : ` [${defaultValue}]`}: `;

describe('the drill has an answer for every question init types', () => {
	test("provision uninstall's question (init/tty.ts confirm: `<question> [y/N] `)", () => {
		expect(drillAnswer(`${uninstallQuestion(LONG_INSTANCE)} [y/N] `)).toEqual({
			rule: 'uninstall',
			typed: 'y',
		});
	});

	test('the secrets: the database password for both accounts, the access code for v1 — never mixed', () => {
		// existingPassword: the account already exists on the host and keeps its password (2026-11-30).
		for (const question of [
			API_QUESTIONS.v2.password,
			API_QUESTIONS.v1.password,
			API_QUESTIONS.v2.existingPassword,
		]) {
			for (const suffix of [' (hidden): ', ' again: ']) {
				expect(drillAnswer(`${question.label}${suffix}`)?.typed, question.label).toBe(
					SECRETS.dbPassword,
				);
			}
		}
		for (const suffix of [' (hidden): ', ' again: ']) {
			expect(drillAnswer(`${API_QUESTIONS.v1.webUserCode.label}${suffix}`)?.typed).toBe(
				SECRETS.apiWebUserCode,
			);
		}
	});

	test("the questions with no default: a name of the drill's own", () => {
		for (const question of [API_QUESTIONS.v2.user, API_QUESTIONS.v2.names]) {
			const answer = drillAnswer(visible(question.label, null));
			expect(answer?.rule, question.label).toBe('visible value (no default)');
			expect(answer?.typed, question.label).toMatch(/^[a-z_]+$/);
		}
	});

	test('the questions with a default: the default is typed (an empty one is Enter)', () => {
		const defaults: [string, string][] = [
			[API_QUESTIONS.v2.socket.label, '/run/mysqld/mysqld.sock'],
			[API_QUESTIONS.v2.socket.label, ''],
			[API_QUESTIONS.v2.host.label, '127.0.0.1'],
			[API_QUESTIONS.v2.port.label, '3306'],
			[API_QUESTIONS.v1.socket.label, '/run/mysqld/mysqld.sock'],
			[API_QUESTIONS.v1.host.label, '127.0.0.1'],
			[API_QUESTIONS.v1.port.label, '3306'],
			[API_QUESTIONS.v1.db.label, 'drill_web'],
			[API_QUESTIONS.v1.user.label, 'drill_ro'],
		];
		for (const [label, value] of defaults) {
			expect(drillAnswer(visible(label, value)), label).toEqual({
				rule: 'visible value (default)',
				typed: value,
			});
		}
	});

	test('census: every question of the table is covered above (a new one must be added here)', () => {
		expect(
			allApiQuestions()
				.map((row) => row.label)
				.sort(),
		).toEqual(
			[
				...Object.values(API_QUESTIONS.v2).map((row) => row.label),
				...Object.values(API_QUESTIONS.v1).map((row) => row.label),
			].sort(),
		);
		expect(allApiQuestions()).toHaveLength(14);
	});

	test('MUTATION GUARD: a label the drill does not know gets NO answer (the gate can go red)', () => {
		expect(drillAnswer('v2 database user: ')).toBeUndefined();
		expect(drillAnswer('v1 API entity: ')).toBeUndefined();
	});
});

/* ── the last screen ───────────────────────────────────────────────────────────────── */

const DOMAIN = 'example.org';

/** What a working v2 answers for each address (status, content type), by path. */
function working(request: PublicProbeRequest): string {
	const type = /\/(health|json\/tables_info)$/.test(request.path)
		? 'application/json'
		: request.path.endsWith('.css')
			? 'text/css'
			: request.path.endsWith('.js')
				? 'application/javascript'
				: request.path.endsWith('/openapi.yaml')
					? 'application/yaml'
					: 'text/html; charset=utf-8';
	return `200\t${type}\t`;
}

/** init's last screen for a one-machine v1+v2 draft, as the pty shows it (CRLF, a colour code). */
function screen(
	installed: { v2: boolean; v1: boolean },
	answer: (request: PublicProbeRequest) => string = working,
): string {
	const { draft } = proposeDraft(
		{
			domain: DOMAIN,
			machines: 'one',
			listenHost: '',
			apis: 'v1_and_v2',
			engineAccount: 'ded_museo',
			mediaRoot: '/srv/dedalo_media',
			databases: ['web_museum'],
		},
		{ drafts: [], registry: { version: 1, hosts: [] } },
	);
	const derived = deriveDraft(draft);
	if (!('layout' in derived)) throw new Error(derived.issue.message);
	const layout = derived.layout;
	const built = buildFinalScreen(
		{
			layout,
			vhost: null,
			accounts: [],
			pairing: 'not_paired',
			pairName: 'x',
			rerun: 'sh install.sh x',
		},
		{
			probe: (request) => ({ code: 0, stdout: answer(request), stderr: '' }),
			grants: () => ({ code: 1, stdout: '', stderr: '' }),
			databases: () => ({ code: 1, stdout: '', stderr: '' }),
			exists: (path) =>
				path === layout.state.apis.v2.current
					? installed.v2
					: path === layout.v1?.dirs.current
						? installed.v1
						: false,
		},
	);
	return ['provision init: converged', ...finalScreenLines(built)]
		.map((line) => `\x1b[0m${line}\r`)
		.join('\n');
}

describe("the drill judges init's last screen", () => {
	test('before First use: API v2 not installed yet, nothing fetched — passes as not_installed, red as installed', () => {
		const before = screen({ v2: false, v1: false });
		expect(lastScreenProblems(before, DOMAIN, 'not_installed')).toEqual([]);
		expect(lastScreenProblems(before, DOMAIN, 'installed')).toContain(
			'after First use, API v2 is said to be not installed',
		);
	});

	test('after First use: every fetched address [ok] passes (v1 still not installed is fine); as not_installed it is red', () => {
		const after = screen({ v2: true, v1: false });
		expect(lastScreenProblems(after, DOMAIN, 'installed')).toEqual([]);
		expect(lastScreenProblems(after, DOMAIN, 'not_installed').length).toBeGreaterThan(0);
		expect(lastScreenProblems(screen({ v2: true, v1: true }), DOMAIN, 'installed')).toEqual([]);
	});

	test('MUTATION GUARD: one address that does not answer as it should, or no screen at all, is red', () => {
		const blank = screen({ v2: true, v1: false }, (request) =>
			request.path.endsWith('swagger-ui-bundle.js') ? '404\ttext/html\t' : working(request),
		);
		const problems = lastScreenProblems(blank, DOMAIN, 'installed');
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('swagger-ui-bundle.js');
		// A screen that lists the addresses but never says v2 is not installed yet is red too.
		const unsaid = screen({ v2: false, v1: false })
			.split('\n')
			.filter((line) => !line.includes('API v2 is not installed on this host yet'))
			.join('\n');
		expect(lastScreenProblems(unsaid, DOMAIN, 'not_installed')).toEqual([
			'before First use, API v2 is not said to be not installed yet',
		]);
		expect(lastScreenProblems('provision init: converged\n', DOMAIN, 'installed')).toEqual([
			`init printed no last screen for ${DOMAIN}`,
		]);
		expect(
			lastScreenProblems(screen({ v2: false, v1: false }), 'other.org', 'not_installed'),
		).toEqual(['init printed no last screen for other.org']);
	});
});
