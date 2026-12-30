/**
 * THE ROW HALF OF "MAY THIS USER OPEN THE LINKED RECORD?" — the client rule
 * (client/dedalo/core/component_portal/js/target_open.js;
 * WC-2026-12-30-link-targets-not-project-scoped).
 *
 * A portal shows every row it links, whatever project the record is in; opening
 * the record needs access to the record itself. The server says which rows this
 * user may not open on the row's own locator (`target_openable: false`, edit
 * reads only) and which records it withholds altogether (`existence_only: true`).
 * Every portal view and `edit_record_handler` ask ONE module for the verdict.
 *
 * PINNED (outcomes of the real module — it has no imports, so it loads as is):
 *  - a marked locator is not openable; an unmarked one, a missing one and a row
 *    just picked (no marker yet) are;
 *  - only the literal `false` / `true` mark a row: an absent key, `true`, a
 *    string or null never hide an opener (the server sends the key only when
 *    false);
 *  - by ADDRESS (the open handler holds no locator): the served entries decide,
 *    section_id compared as text, another record's marker never leaks;
 *  - the instance rule reads the row's locator AND the instance's entries.
 *  - THE WIRING (a census of the openers, derived): every portal view that
 *    builds a record opener, and edit_record_handler, asks this module.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PORTAL_JS = join(
	import.meta.dir,
	'..',
	'..',
	'client',
	'dedalo',
	'core',
	'component_portal',
	'js',
);

type Locator = Record<string, unknown> | null | undefined;
const { entry_target_openable, target_row_openable } = (await import(
	join(PORTAL_JS, 'target_open.js')
)) as {
	entry_target_openable: (entries: unknown, sectionTipo: string, sectionId: unknown) => boolean;
	target_row_openable: (
		self: unknown,
		sectionTipo: string,
		sectionId: unknown,
		locator?: Locator,
	) => boolean;
};

/** The row's own locator rule, asked as a view asks it (an instance with no entries). */
const row_target_openable = (locator: Locator): boolean =>
	target_row_openable({}, 'test3', 1, locator);

const row = (sectionId: number | string, extra: Record<string, unknown> = {}) => ({
	section_tipo: 'test3',
	section_id: sectionId,
	...extra,
});

describe('row_target_openable — the row’s own locator', () => {
	test('a locator the server marked is not openable', () => {
		expect(row_target_openable(row(1, { target_openable: false }))).toBe(false);
		expect(row_target_openable(row(1, { existence_only: true }))).toBe(false);
	});

	test('an unmarked locator, no locator, and a just-picked row are openable', () => {
		expect(row_target_openable(row(1))).toBe(true);
		expect(row_target_openable(null)).toBe(true);
		expect(row_target_openable(undefined)).toBe(true);
		expect(row_target_openable({ type: 'dd151', section_tipo: 'test3', section_id: '7' })).toBe(
			true,
		);
	});

	test('only the literal markers count: nothing else hides an opener', () => {
		for (const value of [true, 'false', 0, null, undefined]) {
			expect(row_target_openable(row(1, { target_openable: value }))).toBe(true);
		}
		for (const value of [false, 'true', 1, null, undefined]) {
			expect(row_target_openable(row(1, { existence_only: value }))).toBe(true);
		}
	});
});

describe('entry_target_openable — by address, from the served entries', () => {
	const entries = [
		row(1),
		row(2, { target_openable: false }),
		row(3, { existence_only: true }),
		{ section_tipo: 'test2', section_id: 1, target_openable: false },
	];

	test('the marked records are not openable, the others are', () => {
		expect(entry_target_openable(entries, 'test3', 1)).toBe(true);
		expect(entry_target_openable(entries, 'test3', 2)).toBe(false);
		expect(entry_target_openable(entries, 'test3', 3)).toBe(false);
		expect(entry_target_openable(entries, 'test2', 1)).toBe(false);
	});

	test('section_id compares as text; a record not in the page is openable', () => {
		expect(entry_target_openable(entries, 'test3', '2')).toBe(false);
		expect(entry_target_openable([row('2', { target_openable: false })], 'test3', 2)).toBe(false);
		expect(entry_target_openable(entries, 'test3', 22)).toBe(true);
		expect(entry_target_openable(entries, 'test2', 2)).toBe(true);
	});

	test('no entries (a portal not read yet) and junk entries answer openable', () => {
		expect(entry_target_openable(undefined, 'test3', 1)).toBe(true);
		expect(entry_target_openable(null, 'test3', 1)).toBe(true);
		expect(entry_target_openable([null, 'x', 3], 'test3', 1)).toBe(true);
	});
});

describe('target_row_openable — the rule every view asks', () => {
	const self = { data: { entries: [row(1), row(2, { target_openable: false })] } };

	test('the row locator decides when the view has it', () => {
		expect(target_row_openable(self, 'test3', 1, row(1))).toBe(true);
		expect(target_row_openable(self, 'test3', 1, row(1, { target_openable: false }))).toBe(false);
		expect(target_row_openable(self, 'test3', 1, row(1, { existence_only: true }))).toBe(false);
	});

	test('without a locator the instance entries decide', () => {
		expect(target_row_openable(self, 'test3', 2)).toBe(false);
		expect(target_row_openable(self, 'test3', 1)).toBe(true);
		expect(target_row_openable({}, 'test3', 2)).toBe(true);
	});

	test('an unsaved row (no marker on the locator, not in the entries) keeps its opener', () => {
		expect(target_row_openable(self, 'test3', 9, row(9))).toBe(true);
	});
});

describe('the wiring — component_select’s pen asks the same rule', () => {
	const source = readFileSync(
		join(PORTAL_JS, '..', '..', 'component_select', 'js', 'view_default_edit_select.js'),
		'utf8',
	);

	test('the view imports the ONE rule and asks it by address over its own entries', () => {
		expect(source).toMatch(
			/import \{entry_target_openable\} from '..\/..\/component_portal\/js\/target_open.js'/,
		);
		expect(source).toMatch(/entry_target_openable\(self\.data\?\.entries,/);
	});

	test('every place that shows the pen or opens the record asks first', () => {
		// drawn hidden, re-shown on change, opened on click: three questions
		const asked = source.match(/selected_target_openable\(self,/g) ?? [];
		expect(asked.length).toBe(3);
		// no path un-hides the pen without the question
		expect(source).not.toMatch(/button_edit\.classList\.remove\('hide'\)/);
	});
});

describe('the wiring — every record opener of a portal asks the row rule', () => {
	/** A file builds a record opener when it calls the open handler or builds a record page URL (an id, in edit mode). */
	const RECORD_PAGE_URL = /object_to_url_vars\(\{[^}]*\bid\s*:[^}]*mode\s*:\s*'edit'/s;
	const opensARecord = (source: string): boolean =>
		/\.edit_record_handler\(\{/.test(source) || RECORD_PAGE_URL.test(source);
	const asksTheRule = (source: string): boolean =>
		/\b(target_row_openable|entry_target_openable)\(/.test(source);

	const files = readdirSync(PORTAL_JS).filter((name) => name.endsWith('.js'));
	const openers = files.filter((name) => opensARecord(readFileSync(join(PORTAL_JS, name), 'utf8')));

	test('FLOOR: the census finds the known openers', () => {
		expect(files.length).toBeGreaterThan(10);
		expect(openers).toEqual(
			expect.arrayContaining([
				'component_portal.js',
				'render_edit_component_portal.js',
				'view_line_edit_portal.js',
				'view_indexation_edit_portal.js',
			]),
		);
	});

	test('each of them asks target_open.js', () => {
		const silent = openers.filter(
			(name) => !asksTheRule(readFileSync(join(PORTAL_JS, name), 'utf8')),
		);
		expect(silent).toEqual([]);
	});
});
