/**
 * PRODUCTION §9 (residue lifecycle) agrees with the config catalog (RCY-359).
 *
 * §9 told operators the retention scheduler "has nothing to do" at default windows,
 * while the catalog — the one source of every default — ships non-zero windows for the
 * error reports (90 days / 100000 rows), and the catalog entry of the scheduler key
 * said the opposite. An operator on a master collecting error reports read the ops
 * contract and lost reports after 90 days. Two documents restating one fact drift; this
 * gate holds the restatement to the source:
 *
 *  - every `DEDALO_*` key the §9 table names with a "(default `X`)" states the catalog
 *    default exactly;
 *  - every key the table names whose catalog default PRUNES (a non-zero window) states
 *    its default — a pruning window may not be presented as a bare key name;
 *  - the section does not claim the scheduler is idle at defaults while any key it
 *    names prunes at its default.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';

const DOC = join(import.meta.dir, '..', '..', 'engineering', 'PRODUCTION.md');

function section9(text: string): string {
	const start = text.indexOf('\n## 9.');
	expect(start, 'PRODUCTION.md has a §9').toBeGreaterThan(-1);
	const next = text.indexOf('\n## ', start + 1);
	return text.slice(start, next === -1 ? undefined : next);
}

/** Every (key, stated default | null) the §9 TABLE names, from `KEY` (default `X`) spellings. */
function tableKeys(section: string): { key: string; stated: string | null }[] {
	const out: { key: string; stated: string | null }[] = [];
	for (const line of section.split('\n')) {
		if (!line.startsWith('|')) continue;
		for (const match of line.matchAll(/`([A-Z][A-Z0-9_]+)`(?:\s*\(default `([^`]+)`)?/g)) {
			out.push({ key: match[1] as string, stated: match[2] ?? null });
		}
	}
	return out;
}

/** A catalog default that removes rows on a clock (a positive window or ceiling). */
function prunesAtDefault(key: string): boolean {
	const value = CONFIG_CATALOG[key]?.default;
	return typeof value === 'number' && value > 0;
}

/** Refusals for a §9 text (exported shape so the mutant legs drive the same judge). */
function retentionDocViolations(section: string): string[] {
	const out: string[] = [];
	const keys = tableKeys(section).filter((entry) => CONFIG_CATALOG[entry.key] !== undefined);
	for (const { key, stated } of keys) {
		const catalogDefault = String(CONFIG_CATALOG[key]?.default);
		if (stated !== null && stated !== catalogDefault) {
			out.push(`${key}: §9 says default \`${stated}\`, the catalog says \`${catalogDefault}\``);
		}
		if (stated === null && prunesAtDefault(key)) {
			out.push(`${key}: prunes at its default (${catalogDefault}) but §9 does not state it`);
		}
	}
	if (
		/nothing to do|is idle at default/i.test(section) &&
		keys.some((k) => prunesAtDefault(k.key))
	) {
		out.push(
			'§9 claims the retention scheduler is idle at defaults, but a key it names prunes at its default',
		);
	}
	return out;
}

describe('PRODUCTION §9 retention agrees with the catalog (RCY-359)', () => {
	const section = section9(readFileSync(DOC, 'utf8'));

	test('non-vacuity: the table names catalog retention keys, at least one pruning at default', () => {
		const keys = tableKeys(section).filter((entry) => CONFIG_CATALOG[entry.key] !== undefined);
		expect(keys.length).toBeGreaterThanOrEqual(3);
		expect(keys.some((entry) => prunesAtDefault(entry.key))).toBe(true);
	});

	test('every stated default is the catalog default; every pruning window is stated', () => {
		const violations = retentionDocViolations(section);
		expect(violations, violations.join('\n')).toEqual([]);
	});

	test('mutants: the pre-fix sentence and a bare pruning key are refused', () => {
		const prefix = `${section}\nwith every window at its default it has nothing to do.\n`;
		expect(retentionDocViolations(prefix).length).toBeGreaterThan(0);
		const bare = section.replace(
			/`DEDALO_ERROR_REPORT_RETENTION_DAYS` \(default `90`\)/,
			'`DEDALO_ERROR_REPORT_RETENTION_DAYS`',
		);
		expect(bare).not.toBe(section);
		expect(retentionDocViolations(bare).length).toBeGreaterThan(0);
		const wrong = section.replace('(default `90`)', '(default `30`)');
		expect(retentionDocViolations(wrong).length).toBeGreaterThan(0);
	});
});
