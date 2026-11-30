/**
 * GATE — THE TAG RENDERER NEVER READS ITS OWN OUTPUT (RCX-041;
 * component_text_area/tag_html.ts addTagImgOnTheFly, WC-2026-11-30-tag-html-one-pass).
 *
 * The renderer ran one replace pass per tag family over the previous pass's
 * OUTPUT. A later family's head hidden in an earlier family's payload then
 * matched INSIDE the `data-data` attribute the earlier pass had built, and its
 * replacement cut across that attribute's quotes: the stored text
 * `[draw-n-1-x-data:[lang-a-2-a onload=alert(1) b-data::data] … :data]` — no
 * `< > " '`, so the save sanitizer keeps it — rendered an <img> carrying a real
 * `onload` attribute (lists, TM cells, and the PUBLISHED html).
 *
 * For EVERY ordered pair of families (outer carrying a payload, inner any family
 * with a label), the payload hides the inner head with an `onload=…` label. The
 * rendered HTML, parsed with Bun's HTML5 tokenizer, must hold no attribute but a
 * badge's own, and no element carries `onload`. The finding's literal payload is
 * the floor case. Pure: no database.
 */

import { describe, expect, test } from 'bun:test';
import { addTagImgOnTheFly } from '../../src/core/components/component_text_area/tag_html.ts';

const ALLOWED = new Set([
	'id',
	'src',
	'class',
	'data-type',
	'data-tag_id',
	'data-state',
	'data-label',
	'data-data',
]);

/** Families whose mark carries a payload (an outer can hide a head in it). */
const OUTER = ['index', '/index', 'reference', 'draw', 'geo', 'page', 'person', 'note', 'lang'];
/** Families whose head carries a label (where `onload=…` rides). */
const INNER = [
	'index',
	'/index',
	'reference',
	'svg',
	'draw',
	'geo',
	'page',
	'person',
	'note',
	'lang',
];
const HOSTILE_LABEL = 'a onload=alert(1) b';

const svgUrl = () => 'u.svg';

/** Every attribute name of every element of `html`, as a browser tokenizes it. */
function attributeNames(html: string): string[] {
	const names: string[] = [];
	new HTMLRewriter()
		.on('*', {
			element(element) {
				for (const [name] of element.attributes) names.push(name);
			},
		})
		.transform(html);
	return names;
}

function render(text: string): string {
	return addTagImgOnTheFly(text, { svgUrl });
}

describe('the tag renderer never re-scans its own output (RCX-041)', () => {
	test('FLOOR: the finding’s literal payload renders no foreign attribute', () => {
		const html = render(
			'[draw-n-1-x-data:[lang-a-2-a onload=alert(1) b-data::data] text [lang-a-4-q-data:w:data]',
		);
		expect(html).toContain('<img'); // the marks DID render
		expect(attributeNames(html).filter((name) => !ALLOWED.has(name))).toEqual([]);
	});

	test('CONTROL: an ordinary text renders one badge per mark, every attribute a badge’s own', () => {
		const html = render(
			'[index-n-1-a-data:x:data] word [/index-n-1-a-data:x:data] [geo-n-2-b-data:y:data]',
		);
		expect(html.match(/<img /g)?.length).toBe(3);
		expect(attributeNames(html).filter((name) => !ALLOWED.has(name))).toEqual([]);
	});

	for (const outer of OUTER) {
		for (const inner of INNER) {
			test(`${outer} payload hiding a ${inner} head`, () => {
				const text = `[${outer}-n-1-x-data:[${inner}-a-2-${HOSTILE_LABEL}-data::data] text [${inner}-a-4-q-data:w:data]`;
				const names = attributeNames(render(text));
				expect(
					names.filter((name) => !ALLOWED.has(name)),
					text,
				).toEqual([]);
				expect(names).not.toContain('onload');
			});
		}
	}
});
