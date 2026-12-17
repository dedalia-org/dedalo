/**
 * RCZ-104: the person tag's initials (3+2+2) and its 22-unit label were cut by
 * UTF-16 `.slice`, so a name with an astral character (𠮷 U+20BB7) at the cut
 * left a lone surrogate in the tag — and every later save of that transcription
 * was refused (json_codec: not storable text). Both cuts now count CODE POINTS;
 * the label keeps the grammar's 22-unit cap by dropping a code point that would
 * cross it, never half of one.
 *
 * The clip is ONE leaf shared by client and server
 * (client/dedalo/core/component_text_area/js/tag_label.js — the client's
 * build_data_tag had the same `substring(0, 22)`); leg 4 RUNS the client door:
 * build_data_tag's own source, evaluated with the shared clip in scope (the
 * module itself needs a DOM). Leg 6 resolves a person with an astral name
 * through the real label door (getTagPersonLabel → section_map term → initials)
 * on a scratch test3 record. (review-diff 2026-12-17 #14: legs 4 and 6 judged
 * spellings before.)
 *
 * Mutants: initials back to `.slice` → legs 1, 6 red; safe_tag_label back to
 * `.slice(0, 22)` → legs 2-4 red; build_data_tag clipping with
 * `label.slice(0, 22)` → 4 red; a module-local safe_tag_label → 4 red; getTagPersonLabel's initials by unit slice → 6 red.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { safe_tag_label } from '../../client/dedalo/core/component_text_area/js/tag_label.js';
import {
	buildTagPerson,
	getTagPersonLabel,
	personInitials,
	personTagLabel,
} from '../../src/core/components/component_text_area/tags_persons.ts';
import { isJsonbStorableText } from '../../src/core/db/json_codec.ts';
import { scanMarks } from '../../src/core/resolve/tr_mark_scan.ts';
import { PERSON_SHAPE } from '../../src/core/resolve/tr_marks.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const LOCATOR = { section_tipo: 'test3', section_id: '1', component_tipo: 'test80' };
const ASTRAL = '𠮷'; // U+20BB7: two UTF-16 units

describe('RCZ-104: person tag cuts count code points', () => {
	test('1. initials never split an astral character', () => {
		// first word 'ab𠮷c' → 3 code points 'ab𠮷' (a unit slice gave 'ab' + a lone high surrogate)
		const initials = personInitials(`ab${ASTRAL}c d${ASTRAL} e`);
		expect(initials).toBe(`ab${ASTRAL}d${ASTRAL}e`);
		expect(isJsonbStorableText(initials)).toBe(true);
		expect(personInitials(`${ASTRAL}${ASTRAL}${ASTRAL}${ASTRAL}`)).toBe(ASTRAL.repeat(3));
	});

	test('2. the 22-unit label drops a code point that would cross the cap, never half of it', () => {
		const label = personTagLabel(`${'x'.repeat(21)}${ASTRAL}tail`);
		expect(label).toBe('x'.repeat(21)); // 21 + 2 units would be 23
		expect(isJsonbStorableText(label)).toBe(true);
		const fits = personTagLabel(`${'x'.repeat(20)}${ASTRAL}tail`);
		expect(fits).toBe(`${'x'.repeat(20)}${ASTRAL}`); // exactly 22 units
		expect(personTagLabel('Al-Andalus')).toBe('Al_Andalus'); // the sanitize kept
	});

	test('3. the built tag is storable AND parses in the person grammar', () => {
		for (const name of [`${'x'.repeat(21)}${ASTRAL}`, ASTRAL.repeat(12), `a${ASTRAL}`]) {
			const tag = buildTagPerson('a', 1, name, LOCATOR);
			expect(isJsonbStorableText(tag)).toBe(true);
			const marks = scanMarks(tag, PERSON_SHAPE);
			expect(marks.length).toBe(1); // FLOOR: the grammar still matches
		}
	});

	test('4. the client door RUNS the same clip (build_data_tag, evaluated)', async () => {
		// the binding the evaluation injects IS the module's: imported from the
		// shared leaf, never redeclared (pass 2 #12 — a local clip would shadow it)
		const source = await clientSource();
		expect(source).toMatch(/import\s*\{\s*safe_tag_label\s*\}\s*from\s*'\.\/tag_label\.js'/);
		expect(source).not.toMatch(/\b(?:const|let|var|function)\s+safe_tag_label\b/);
		expect(source).not.toMatch(/\bsafe_tag_label\s*=(?!=)/);
		const buildDataTag = await clientBuildDataTag();
		const label = `${'x'.repeat(21)}${ASTRAL}`;
		const tag = buildDataTag.call({}, 'person', 1, 'a', label, '') as string;
		expect(tag).toBe(`[person-a-1-${personTagLabel(label)}-data::data]`);
		expect(isJsonbStorableText(tag)).toBe(true);
		// an index tag's label rides the same clip
		const index = buildDataTag.call({}, 'indexIn', 2, 'n', `${'y'.repeat(21)}${ASTRAL}z`, '');
		expect(index).toBe(`[index-n-2-${'y'.repeat(21)}-data::data]`);
	});

	test('5. only the server person label trims: a client-rebuilt tag keeps its bytes (review-diff)', () => {
		expect(safe_tag_label('  index label ')).toBe('  index label ');
		expect(personTagLabel('  AB ')).toBe('AB');
	});

	test('6. the label door resolves an astral name into storable code-point initials', async () => {
		await cleanScratchRecord('test3', PERSON_ID);
		await createScratchRecord('test3', PERSON_ID, {
			string: { test52: [{ id: 1, lang: 'lg-nolan', value: `ab${ASTRAL}c d${ASTRAL} e` }] },
		});
		const label = await getTagPersonLabel({
			section_tipo: 'test3',
			section_id: PERSON_ID,
			component_tipo: 'test80',
		});
		expect(label.full_name).toBe(`ab${ASTRAL}c d${ASTRAL} e`); // FLOOR: the name was read
		expect(label.initials).toBe(`ab${ASTRAL}d${ASTRAL}e`);
		expect(isJsonbStorableText(label.initials)).toBe(true);
	});
});

const PERSON_ID = 927711; // scratch test3 record (swept)

afterAll(async () => {
	await cleanScratchRecord('test3', PERSON_ID);
});

/**
 * component_text_area.prototype.build_data_tag, from its own source: the
 * module imports the DOM-bound client, so the method body is evaluated alone
 * with its one free import (`safe_tag_label`) in scope.
 */
/** component_text_area.js, as served. */
function clientSource(): Promise<string> {
	return Bun.file(
		new URL(
			'../../client/dedalo/core/component_text_area/js/component_text_area.js',
			import.meta.url,
		),
	).text();
}

async function clientBuildDataTag(): Promise<(...args: unknown[]) => unknown> {
	const source = await clientSource();
	const head = 'component_text_area.prototype.build_data_tag = function';
	const start = source.indexOf(head);
	expect(start).toBeGreaterThan(-1); // FLOOR: the method exists
	const open = source.indexOf('{', start);
	let depth = 0;
	let end = open;
	for (; end < source.length; end += 1) {
		if (source[end] === '{') depth += 1;
		else if (source[end] === '}' && --depth === 0) break;
	}
	const fn = `function${source.slice(start + head.length, end + 1)}`;
	return new Function('safe_tag_label', 'alert', `return (${fn})`)(safe_tag_label, () => {});
}
