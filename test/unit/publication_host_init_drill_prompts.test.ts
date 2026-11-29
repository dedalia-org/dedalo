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
 */
import { describe, expect, test } from 'bun:test';
import {
	API_QUESTIONS,
	allApiQuestions,
} from '../../publication/host_agent/src/provision/init/api_questions.ts';
import { PROMPTS } from '../../scripts/publication_host_init_drill.ts';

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
	test('the secrets: the database password for both accounts, the access code for v1 — never mixed', () => {
		for (const question of [API_QUESTIONS.v2.password, API_QUESTIONS.v1.password]) {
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
		expect(allApiQuestions()).toHaveLength(13);
	});

	test('MUTATION GUARD: a label the drill does not know gets NO answer (the gate can go red)', () => {
		expect(drillAnswer('v2 database user: ')).toBeUndefined();
		expect(drillAnswer('v1 API entity: ')).toBeUndefined();
	});
});
