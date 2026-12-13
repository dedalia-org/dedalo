/**
 * RCX-071 — no doc may teach changing an ACCOUNT by SQL as an ordinary procedure.
 *
 * A "Gap: password hashing on save is not implemented" box told admins to reset a user's
 * password with `UPDATE matrix_users … dd133`. The engine hashes on save by then, and a
 * write through a door to an account-transition component (password, username, active,
 * profile — revocation.ts ACCOUNT_TRANSITION_COMPONENTS) ENDS that user's sessions and
 * media cookie, applies the password policy and writes Time Machine. Raw SQL does none
 * of it: the admin believed access was cut while a stolen session kept working.
 *
 * The box was deleted (2026-11); this is the gate it never had. Measured against the
 * CODE, not a word list: the component set is the engine's own constant, so a fifth
 * account-transition component is covered the day it is added.
 *
 *  1. A fenced SQL block that writes `matrix_users` naming an account-transition tipo is
 *     allowed ONLY under a heading that marks it a fallback for when the engine cannot
 *     run, and only when that same section tells the reader to end the sessions
 *     (`--end-sessions`). Everything else uses the Users section or `root:password`.
 *  2. The same in PROSE: a paragraph that names an account (matrix_users, an
 *     account-transition tipo, a password) and tells the reader to do it in / by / with
 *     SQL — not "never in SQL" — is held to the same fallback rule. The deleted box was
 *     prose ("setting the hash directly in SQL"), not a fenced block.
 *  3. No page may claim the password is stored without save-time hashing.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNT_TRANSITION_COMPONENTS } from '../../src/core/security/revocation.ts';
import { docsPages } from '../helpers/docs_corpus.ts';

const DOCS = join(import.meta.dir, '..', '..', 'docs');

interface SqlWrite {
	file: string;
	line: number;
	heading: string;
	section: string;
}

/** The heading above line `index` and its whole section (to the next heading of its level or higher). */
function sectionAround(lines: readonly string[], file: string, index: number): SqlWrite {
	let heading = { text: '', level: 0, start: 0 };
	for (let i = index; i >= 0; i--) {
		const match = /^(#{1,6})\s+(.*)$/.exec(lines[i] ?? '');
		if (match) {
			heading = { text: match[2] ?? '', level: (match[1] ?? '').length, start: i };
			break;
		}
	}
	let next = index + 1;
	while (next < lines.length) {
		const match = /^(#{1,6})\s/.exec(lines[next] ?? '');
		if (match && (match[1] ?? '').length <= heading.level) break;
		next++;
	}
	return {
		file,
		line: index + 1,
		heading: heading.text,
		section: lines.slice(heading.start, next).join('\n'),
	};
}

/** An account named: the table, an account-transition tipo, or a password. */
function namesAnAccount(text: string): boolean {
	return (
		/\bmatrix_users\b|\bpassword/i.test(text) ||
		[...ACCOUNT_TRANSITION_COMPONENTS].some((tipo) => new RegExp(`\\b${tipo}\\b`).test(text))
	);
}

/**
 * "in SQL", "by SQL", "directly in SQL"… in a CLAUSE that is not itself a warning against it
 * ("never in SQL", "an UPDATE in SQL does none of that"). The negation must share the
 * phrase's clause: a sentence is cut at `;`, `:` and dashes, so "Reset the password in SQL
 * — no restart is needed" stays an instruction (its "no" governs another clause).
 */
function instructsSql(text: string): boolean {
	const phrase = /\b(?:in|by|with|via|through|using)\s+(?:raw\s+|plain\s+|direct\s+)?SQL\b/i;
	const negation = /\b(?:never|not|no|none|nothing|cannot|don't|doesn't|must not)\b/i;
	return text
		.split(/(?<=[.!?])\s+/)
		.flatMap((sentence) => sentence.split(/\s*(?:[;:\u2014\u2013]|\s-\s)\s*/))
		.some((clause) => phrase.test(clause) && !negation.test(clause));
}

/** Every prose paragraph (fenced blocks skipped) that tells the reader to change an account in SQL. */
function accountSqlProse(file: string, text: string): SqlWrite[] {
	const lines = text.split('\n');
	const out: SqlWrite[] = [];
	let start = 0;
	let fenced = false;
	const flush = (end: number) => {
		const para = lines.slice(start, end).join('\n');
		if (namesAnAccount(para) && instructsSql(para)) out.push(sectionAround(lines, file, start));
	};
	for (let i = 0; i <= lines.length; i++) {
		const line = lines[i];
		if (line !== undefined && /^\s*```/.test(line)) {
			if (!fenced) flush(i);
			fenced = !fenced;
			start = i + 1;
			continue;
		}
		if (fenced) continue;
		if (line === undefined || line.trim() === '') {
			flush(i);
			start = i + 1;
		}
	}
	return out;
}

/** Held to the rule: under a heading that says "fallback", in a section that ends the sessions. */
function isSanctionedFallback(w: SqlWrite): boolean {
	return /fallback/i.test(w.heading) && w.section.includes('--end-sessions');
}

/** Every fenced block that writes matrix_users and names an account-transition tipo. */
function accountSqlWrites(file: string, text: string): SqlWrite[] {
	const lines = text.split('\n');
	const out: SqlWrite[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (!/^\s*```/.test(lines[i] ?? '')) continue;
		let end = i + 1;
		while (end < lines.length && !/^\s*```/.test(lines[end] ?? '')) end++;
		const block = lines.slice(i + 1, end).join('\n');
		const writes = /\b(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+"?matrix_users\b/i.test(block);
		const tipos = [...ACCOUNT_TRANSITION_COMPONENTS].filter((tipo) =>
			new RegExp(`\\b${tipo}\\b`).test(block),
		);
		if (writes && tipos.length > 0) out.push(sectionAround(lines, file, i));
		i = end;
	}
	return out;
}

/** The manual's pages (the shared docs lister), docs/-relative; the generated change log aside. */
const PAGES: readonly string[] = docsPages()
	.map((page) => page.slice('docs/'.length))
	.filter((f) => f !== 'change_log.md');

describe('RCX-071 — account changes by SQL are a fallback, never the procedure', () => {
	test('every account-SQL block sits under a fallback heading that ends the sessions', () => {
		expect(PAGES.length).toBeGreaterThan(200); // the walk floor: the whole manual is read
		const writes = PAGES.flatMap((file) =>
			accountSqlWrites(file, readFileSync(join(DOCS, file), 'utf8')),
		);
		// anti-vacuity: the one legitimate block (root, engine cannot start) is seen
		expect(writes.map((w) => w.file)).toContain('administration/users_and_permissions.md');
		const offenders = writes
			.filter((w) => !isSanctionedFallback(w))
			.map((w) => `docs/${w.file}:${w.line} (under "${w.heading}")`);
		expect(
			offenders,
			'An UPDATE of matrix_users on an account component skips the password policy, Time Machine and the revocation of that user\'s sessions. Teach the Users section (or `bun run root:password`); SQL only as a "Fallback" for when the engine cannot run, with `--end-sessions` in the same section.',
		).toEqual([]);
	});

	test('the detector catches a bare reset box (control)', () => {
		const planted = [
			'## Workflow: create a user',
			'!!! warning "Gap: password hashing on save is not implemented"',
			'    ```sql',
			"    UPDATE matrix_users SET string = jsonb_set(string, '{dd133,0,value}', '\"x\"') WHERE section_id = 7;",
			'    ```',
		].join('\n');
		const found = accountSqlWrites('planted.md', planted);
		expect(found.length).toBe(1);
		expect(/fallback/i.test(found[0]?.heading ?? '')).toBe(false);
	});

	test('no prose tells the reader to change an account in SQL outside the fallback', () => {
		const prose = PAGES.flatMap((file) =>
			accountSqlProse(file, readFileSync(join(DOCS, file), 'utf8')),
		);
		const offenders = prose
			.filter((w) => !isSanctionedFallback(w))
			.map((w) => `docs/${w.file}:${w.line} (under "${w.heading}")`);
		expect(
			offenders,
			'Teach the Users section (or `bun run root:password`). Prose that sends the reader to SQL for an account belongs only in a "Fallback" section that also says `--end-sessions`.',
		).toEqual([]);
	});

	test('the prose detector: the deleted box is caught, a negation and a sanctioned fallback are not (control)', () => {
		const gapBox = [
			'## Workflow: create a user',
			'!!! warning "Gap"',
			"    create or reset a user's password by setting the hash directly in SQL, the same `matrix_users` row, the same `dd133` component.",
		].join('\n');
		expect(
			accountSqlProse('planted.md', gapBox).filter((w) => !isSanctionedFallback(w)).length,
		).toBe(1);
		const negated = [
			'## Users',
			'',
			'Set or reset a password in the Users section, never in SQL. An `UPDATE` of `matrix_users` in SQL does none of that.',
		].join('\n');
		expect(accountSqlProse('planted.md', negated)).toEqual([]);
		// a negation in ANOTHER clause does not excuse the instruction (RCY review)
		const strayNo = [
			'## Users',
			'',
			"Reset the user's password directly in SQL on `matrix_users` \u2014 no restart is needed.",
		].join('\n');
		expect(accountSqlProse('planted.md', strayNo).length).toBe(1);
		const fallback = [
			'### Fallback: the engine cannot start',
			'',
			'Only then, the password hash can be written with SQL.',
			'',
			'Then run `bun run root:password --end-sessions`.',
		].join('\n');
		const found = accountSqlProse('planted.md', fallback);
		expect(found.length).toBe(1);
		expect(found.every(isSanctionedFallback)).toBe(true);
	});

	test('no page claims the password is saved without hashing', () => {
		const claim =
			/(?:no save-time hashing|hashing on save is not implemented|plain string column)/i;
		const offenders = PAGES.filter((file) => claim.test(readFileSync(join(DOCS, file), 'utf8')));
		expect(offenders).toEqual([]);
	});
});
