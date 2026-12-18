/**
 * client_section_total_census — a section's total is forgotten through ONE door
 * (RCZ-242): section.invalidate_total() also drops the count in course, the section's
 * and its paginator's. A bare `section.total = null` left a count sent before a delete to
 * be shared and cached as the total after it. The outcome is the browser suite's
 * (test_section_total); this census keeps a new site from going round the door.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Glob } from 'bun';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** `<something>section<something>.total = null`, the spelling every old site used. */
const BARE_RESET = /\b\w*section\w*\.total\s*=\s*null\b/;

describe('a section total is forgotten through invalidate_total (RCZ-242)', () => {
	test('no client file resets a section total by hand', async () => {
		const offenders: string[] = [];
		let callers = 0;
		for (const pattern of ['client/dedalo/core/**/*.js', 'tools/*/js/**/*.js']) {
			for await (const file of new Glob(pattern).scan({ cwd: REPO_ROOT })) {
				const source = await Bun.file(join(REPO_ROOT, file)).text();
				if (BARE_RESET.test(source)) offenders.push(file);
				callers += source.match(/\.invalidate_total\(\)/g)?.length ?? 0;
			}
		}
		expect(callers).toBeGreaterThanOrEqual(8); // deletes, presets, search, pinned record
		expect(offenders).toEqual([]);
	});

	test('planted control: the old spellings are caught', () => {
		expect(BARE_RESET.test('section.total = null')).toBe(true);
		expect(BARE_RESET.test('self.user_presets_section.total = null')).toBe(true);
		expect(BARE_RESET.test('section.invalidate_total()')).toBe(false);
	});
});
