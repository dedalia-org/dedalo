/**
 * client_section_total_census — a section's total is forgotten through ONE door
 * (RCZ-242): section.invalidate_total() also drops the count in course, the section's
 * and its paginator's. A bare `section.total = null` left a count sent before a delete to
 * be shared and cached as the total after it. The outcome is the browser suite's
 * (test_section_total); this census keeps a new site from going round the door.
 *
 * Every `.total = null` of the client is judged, whatever the variable is called (a
 * section is `self` in its own file and `caller_instance` in the search panel's): the
 * ones that are not a section's are named below with the reason, with their count.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { firstPartyClientFiles } from '../helpers/browser_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

const RESET = /[\w\])]\.total\s*=\s*(?:null|undefined)\b/g;

/** The code of a source: no block comment, no line comment. */
const codeOf = (source: string): string =>
	source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');

const resetsIn = (source: string): number => codeOf(source).match(RESET)?.length ?? 0;

/** file → [resets, why they are not a section's total forgotten by hand] */
const ALLOWED: Readonly<Record<string, readonly [number, string]>> = {
	'client/dedalo/core/section/js/section.js': [2, 'the constructor, and invalidate_total itself'],
	'client/dedalo/core/component_portal/js/component_portal.js': [
		2,
		"a portal's own total: the constructor, and the read that brings the new one with it",
	],
	'client/dedalo/core/paginator/js/paginator.js': [1, 'the constructor'],
	'client/dedalo/core/dd_grid/js/view_indexation_dd_grid.js': [
		1,
		'the total inside the sqo (dd_grid keeps no other); its paginator is invalidated beside it',
	],
	'client/dedalo/core/search/js/search.js': [
		1,
		'the caller that has no invalidate_total: an area, which counts nothing',
	],
};

/** The doors that forget a total, with their calls: one that stops calling is red here. */
const CALLERS: Readonly<Record<string, number>> = {
	'client/dedalo/core/dd_grid/js/view_indexation_dd_grid.js': 1, // a section unchecked
	'client/dedalo/core/search/js/render_search.js': 1, // a preset saved
	'client/dedalo/core/search/js/search.js': 1, // a search, "Show all"
	'client/dedalo/core/section/js/render_common_section.js': 2, // the delete dialog
	'client/dedalo/core/section/js/section.js': 4, // pinned record ×2, new record, the paginator's
	'client/dedalo/core/section/js/view_export_user_presets.js': 1,
	'client/dedalo/core/section/js/view_search_user_presets.js': 1,
	'tools/tool_export/js/render_tool_export.js': 1,
};

describe('a section total is forgotten through invalidate_total (RCZ-242)', () => {
	test('every reset by hand is one of the named ones', async () => {
		const found: Record<string, number> = {};
		const callers: Record<string, number> = {};
		const files = firstPartyClientFiles();
		expect(files.length).toBeGreaterThan(300);
		for (const file of files) {
			const source = await Bun.file(join(REPO_ROOT, file)).text();
			const resets = resetsIn(source);
			if (resets > 0) found[file] = resets;
			const calls = codeOf(source).match(/\.invalidate_total\(\)/g)?.length ?? 0;
			if (calls > 0) callers[file] = calls;
		}
		expect(callers).toEqual(CALLERS);
		expect(found).toEqual(
			Object.fromEntries(Object.entries(ALLOWED).map(([file, [resets]]) => [file, resets])),
		);
	});

	test('planted control: a reset is caught whatever the variable is called', () => {
		for (const planted of [
			'section.total = null',
			'self.user_presets_section.total = null',
			'self.total = null',
			'caller_instance.total\t= null',
			'ar[0].total = undefined',
		]) {
			expect(resetsIn(planted)).toBe(1);
		}
		for (const fine of [
			'section.invalidate_total()',
			'// (caller.total = null)',
			'* @param [options.total=null]'.replace(/^/, '/** ').concat(' */'),
			'self.total = 1',
		]) {
			expect(resetsIn(fine)).toBe(0);
		}
	});
});
