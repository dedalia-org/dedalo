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
 * build_data_tag had the same `substring(0, 22)`); leg 4 pins the client door.
 *
 * Mutants: initials back to `.slice` → leg 1 red; safe_tag_label back to
 * `.slice(0, 22)` → legs 2-3 red.
 */

import { describe, expect, test } from 'bun:test';
import { safe_tag_label } from '../../client/dedalo/core/component_text_area/js/tag_label.js';
import {
	buildTagPerson,
	personInitials,
	personTagLabel,
} from '../../src/core/components/component_text_area/tags_persons.ts';
import { isJsonbStorableText } from '../../src/core/db/json_codec.ts';
import { scanMarks } from '../../src/core/resolve/tr_mark_scan.ts';
import { PERSON_SHAPE } from '../../src/core/resolve/tr_marks.ts';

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

	test('4. the client door runs the same clip (build_data_tag imports it)', async () => {
		expect(safe_tag_label(`${'x'.repeat(21)}${ASTRAL}`)).toBe(
			personTagLabel(`${'x'.repeat(21)}${ASTRAL}`),
		);
		const client = await Bun.file(
			new URL(
				'../../client/dedalo/core/component_text_area/js/component_text_area.js',
				import.meta.url,
			),
		).text();
		expect(client).toContain("import {safe_tag_label} from './tag_label.js'");
		expect(client).not.toMatch(/label\.substring\(0,\s*22\)/);
	});

	test('5. only the server person label trims: a client-rebuilt tag keeps its bytes (review-diff)', () => {
		expect(safe_tag_label('  index label ')).toBe('  index label ');
		expect(personTagLabel('  AB ')).toBe('AB');
	});
});
