/**
 * TAG-LOCATOR DEDUP IS LINEAR (RCX-105, the G2 class).
 *
 * The set_observed_data law (get_locators_of_tags) dedups the locators of a
 * saved text's tags. Both passes used `Array.includes` over everything seen —
 * O(n²): 80k distinct svg tags (7.4 MB, one API save) held the event loop
 * ~14 s, then again at boot replay and on every refresh of that record. And the
 * across-langs walk scanned every item once per lang (O(langs × items)).
 * Measured here as N vs 4N on distinct tags and on distinct langs.
 */

import { describe, expect, test } from 'bun:test';
import { extractTagLocators } from '../../src/core/components/component_text_area/tag_grammar.ts';
import { tagLocatorsAcrossLangs } from '../../src/core/section/record/external_laws/observed_data.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

const svgTag = (id: number): string =>
	`[svg-n-1--data:{'section_tipo':'test3','section_id':'${id}','component_tipo':'test52'}:data]`;

const textOf = (n: number): string =>
	Array.from({ length: n }, (_, at) => svgTag(at + 1)).join(' ');

describe('tag locator dedup', () => {
	test('first occurrence wins, distinct identities only', () => {
		const locators = extractTagLocators(`${svgTag(1)} ${svgTag(2)} ${svgTag(1)}`, ['svg']);
		expect(locators.map((locator) => locator.section_id)).toEqual([1, 2]);
	});

	test('extractTagLocators scales linearly in distinct tags', () => {
		assertLinear(
			'extractTagLocators',
			textOf,
			(text) => extractTagLocators(text, ['svg']),
			500,
			200_000,
		);
	});

	test('tagLocatorsAcrossLangs scales linearly in distinct tags', () => {
		assertLinear(
			'tagLocatorsAcrossLangs (tags)',
			(n) => [{ lang: 'lg-spa', value: textOf(n) }],
			(items) => tagLocatorsAcrossLangs(items, ['svg'], 'lg-spa'),
			500,
			200_000,
		);
	});

	test('tagLocatorsAcrossLangs scales linearly in distinct langs', () => {
		assertLinear(
			'tagLocatorsAcrossLangs (langs)',
			(n) => Array.from({ length: n }, (_, at) => ({ lang: `lg-z${at}`, value: svgTag(at % 7) })),
			(items) => tagLocatorsAcrossLangs(items, ['svg'], 'lg-spa'),
			500,
			400_000,
		);
	});
});
